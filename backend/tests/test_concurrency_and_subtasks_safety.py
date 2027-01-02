"""Regression tests for subtasks/clips invariants, 3-way conflicts, undo sync, and presence/team safety."""

from __future__ import annotations

import unittest
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from rovon_server.authorization import authorize_dataset_access
from rovon_server.database import CuratedEpisode, Dataset, Episode, EpisodePresence, User
from rovon_server.editor import (
    EditConflictError,
    merge_episodes,
    redo_edit,
    reorder_episode_clips,
    reset_episode_trim,
    trim_episode,
    undo_edit,
    unmerge_clip,
    update_episode_subtasks,
    update_episode_task,
)
from rovon_server.editor_reset import ResetOptions, reset_episodes
from rovon_server.order_key import generate_initial_keys
from rovon_server.presence import leave_dataset_presence, upsert_dataset_presence
from rovon_server.subtasks import (
    merge_episode_subtasks,
    normalize_subtasks,
    reorder_episode_subtasks,
    unmerge_episode_subtasks,
)
from rovon_server.team_datasets import move_dataset_to_team
from rovon_server.teams import create_team

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase


class SubtaskTransformUnitTests(unittest.TestCase):
    """Pure unit tests for subtask merge, unmerge, and reorder transforms."""

    def test_merge_unmerge_reorder_preserve_contiguous_coverage(self) -> None:
        ep1 = [{"id": "a", "start_frame": 0, "end_frame": 5, "label": "reach"}, {"id": "b", "start_frame": 5, "end_frame": 10, "label": "grasp"}]
        ep2 = [{"id": "a", "start_frame": 0, "end_frame": 6, "label": "place"}]

        merged = merge_episode_subtasks([(10, ep1), (8, []), (6, ep2)])
        normalized = normalize_subtasks(merged, 24)
        self.assertEqual(normalized[0]["label"], "reach")
        self.assertEqual(normalized[1]["label"], "grasp")
        self.assertEqual(normalized[2]["start_frame"], 10)
        self.assertEqual(normalized[2]["end_frame"], 18)
        self.assertEqual(normalized[2]["label"], "")
        self.assertEqual(normalized[3]["start_frame"], 18)
        self.assertEqual(normalized[3]["end_frame"], 24)
        self.assertEqual(normalized[3]["label"], "place")
        # Duplicate source ID "a" must be deduplicated.
        self.assertEqual(len({s["id"] for s in normalized}), 4)

        reordered = reorder_episode_subtasks(normalized, [10, 8, 6], [2, 0, 1])
        reordered_norm = normalize_subtasks(reordered, 24)
        self.assertEqual(reordered_norm[0]["label"], "place")
        self.assertEqual(reordered_norm[0]["end_frame"], 6)
        self.assertEqual(reordered_norm[1]["label"], "reach")
        self.assertEqual(reordered_norm[-1]["label"], "")

        remaining, extracted = unmerge_episode_subtasks(normalized, [10, 8, 6], 2)
        self.assertEqual(len(normalize_subtasks(remaining, 18)), 3)
        self.assertEqual(normalize_subtasks(extracted, 6)[0]["label"], "place")


class ConcurrencyAndSubtasksIntegrationTests(PostgreSQLTransactionTestCase):
    """Real PostgreSQL SAVEPOINT tests for concurrency invariants and multi-server safety."""

    def _seed_dataset_with_two_episodes(self) -> tuple[User, uuid.UUID, str, CuratedEpisode, CuratedEpisode]:
        self.authenticate_test_user(username=f"ConcUser{uuid.uuid4().hex[:6]}")
        user = self.db.get(User, uuid.UUID(self.authenticated_user_id))
        assert user is not None
        team_id = uuid.UUID(create_team(self.db, user, "Conc Team").id)
        dataset_id = f"conc-{uuid.uuid4().hex[:8]}"
        keys = generate_initial_keys(2)
        now = datetime.now(UTC)

        ds = Dataset(
            id=dataset_id,
            name=dataset_id,
            team_id=team_id,
            created_by=user.id,
            root_path=f"{team_id}/{dataset_id}",
            codebase_version="v3.0",
            robot_type="so100",
            fps=30,
            total_episodes=2,
            total_frames=20,
            total_tasks=1,
            chunks_size=1000,
            data_path_template="data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
            video_path_template="videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
            cameras_json="[]",
            updated_at=now.isoformat(),
        )
        ep0 = Episode(
            id=f"{dataset_id}:0",
            dataset_id=dataset_id,
            episode_index=0,
            length=10,
            duration_s=10 / 30,
            tasks_json='["task0"]',
            task_summary="task0",
            data_chunk_index=0,
            data_file_index=0,
            data_relative_path="data/chunk-000/file-000.parquet",
            dataset_from_index=0,
            dataset_to_index=10,
            video_segments_json="[]",
            is_deleted=False,
        )
        ep1 = Episode(
            id=f"{dataset_id}:1",
            dataset_id=dataset_id,
            episode_index=1,
            length=10,
            duration_s=10 / 30,
            tasks_json='["task1"]',
            task_summary="task1",
            data_chunk_index=0,
            data_file_index=0,
            data_relative_path="data/chunk-000/file-000.parquet",
            dataset_from_index=10,
            dataset_to_index=20,
            video_segments_json="[]",
            is_deleted=False,
        )
        ce0 = CuratedEpisode(
            id=uuid.uuid4(),
            dataset_id=dataset_id,
            sort_key=keys[0],
            version=1,
            frame_count=10,
            task_text="task0",
            clips=[{"source_episode_id": ep0.id, "start_frame": 0, "end_frame": 9}],
            subtasks=[],
            is_deleted=False,
        )
        ce1 = CuratedEpisode(
            id=uuid.uuid4(),
            dataset_id=dataset_id,
            sort_key=keys[1],
            version=1,
            frame_count=10,
            task_text="task1",
            clips=[{"source_episode_id": ep1.id, "start_frame": 0, "end_frame": 9}],
            subtasks=[],
            is_deleted=False,
        )
        self.db.add_all([ds, ep0, ep1, ce0, ce1])
        self.db.flush()
        return user, team_id, dataset_id, ce0, ce1

    def test_clips_and_subtasks_merge_reorder_unmerge_and_conflict_guard(self) -> None:
        user, _team_id, dataset_id, ce0, ce1 = self._seed_dataset_with_two_episodes()
        actor_a = f"{user.id}:tabA"
        actor_b = f"{user.id}:tabB"

        # 1. User A trims ce0 (v1 -> v2), User B saves subtasks on ce0 (v2 -> v3).
        trim_episode(str(ce0.id), 1, 8, expected_version=1, actor_id=actor_a, editor_user_id=user.id, session=self.db)
        update_episode_subtasks(
            str(ce0.id),
            [{"id": "s1", "start_frame": 0, "end_frame": 4, "label": "a"}, {"id": "s2", "start_frame": 4, "end_frame": 8, "label": "b"}],
            expected_version=2,
            actor_id=actor_b,
            editor_user_id=user.id,
            session=self.db,
        )

        # Stale reset_trim with expected_version=2 MUST conflict (409) instead of wiping User B's subtasks!
        with self.assertRaises(EditConflictError):
            reset_episode_trim(str(ce0.id), expected_version=2, actor_id=actor_a, editor_user_id=user.id, session=self.db)

        # Task edit remains independent of clips/subtasks and safely 3-way auto-merges from v1!
        task_res = update_episode_task(
            str(ce0.id), "updated task", expected_version=1, actor_id=actor_a, editor_user_id=user.id, session=self.db
        )
        self.assertTrue(task_res.auto_merged)
        self.assertEqual(len(self.db.get(CuratedEpisode, ce0.id).subtasks), 2)

        # 2. Subtasks on ce1, then merge ce0 + ce1 -> contiguous [0, 18) subtasks!
        update_episode_subtasks(
            str(ce1.id),
            [{"id": "t1", "start_frame": 0, "end_frame": 10, "label": "finish"}],
            expected_version=1,
            actor_id=actor_b,
            editor_user_id=user.id,
            session=self.db,
        )
        ce0_v = int(self.db.get(CuratedEpisode, ce0.id).version)
        ce1_v = int(self.db.get(CuratedEpisode, ce1.id).version)
        merge_episodes(
            dataset_id,
            [str(ce0.id), str(ce1.id)],
            {str(ce0.id): ce0_v, str(ce1.id): ce1_v},
            actor_id=actor_a,
            editor_user_id=user.id,
            session=self.db,
        )
        merged = self.db.get(CuratedEpisode, ce0.id)
        assert merged is not None
        self.assertEqual(merged.frame_count, 18)
        self.assertEqual(
            [s["label"] for s in normalize_subtasks(merged.subtasks, 18)],
            ["a", "b", "finish"],
        )

        # 3. Reorder clips [1, 0] remaps subtasks to ["finish", "a", "b"].
        reorder_episode_clips(
            str(ce0.id), [1, 0], expected_version=int(merged.version), actor_id=actor_a, editor_user_id=user.id, session=self.db
        )
        reordered = self.db.get(CuratedEpisode, ce0.id)
        assert reordered is not None
        self.assertEqual(
            [s["label"] for s in normalize_subtasks(reordered.subtasks, 18)],
            ["finish", "a", "b"],
        )

        # 4. Unmerge clip 0 extracts ["finish"] onto the new episode and leaves ["a", "b"] on ce0.
        unmerge_res = unmerge_clip(
            str(ce0.id), 0, expected_version=int(reordered.version), actor_id=actor_a, editor_user_id=user.id, session=self.db
        )
        extracted_id = uuid.UUID([eid for eid in unmerge_res.affected_episode_ids if eid != str(ce0.id)][0])
        ce0_after = self.db.get(CuratedEpisode, ce0.id)
        extracted_ep = self.db.get(CuratedEpisode, extracted_id)
        assert ce0_after is not None and extracted_ep is not None
        self.assertEqual([s["label"] for s in normalize_subtasks(ce0_after.subtasks, 8)], ["a", "b"])
        self.assertEqual([s["label"] for s in normalize_subtasks(extracted_ep.subtasks, 10)], ["finish"])

    def test_undo_redo_reset_episodes_emits_window_sync_and_presence_grace(self) -> None:
        user, team_id, dataset_id, ce0, ce1 = self._seed_dataset_with_two_episodes()
        actor = f"{user.id}:tab1"
        merge_episodes(
            dataset_id,
            [str(ce0.id), str(ce1.id)],
            {str(ce0.id): 1, str(ce1.id): 1},
            actor_id=actor,
            editor_user_id=user.id,
            session=self.db,
        )
        merged = self.db.get(CuratedEpisode, ce0.id)
        assert merged is not None
        reset_episodes(
            dataset_id,
            [str(ce0.id)],
            ResetOptions(reset_structure=True),
            {str(ce0.id): int(merged.version)},
            actor_id=actor,
            editor_user_id=user.id,
            session=self.db,
        )

        emitted: list[dict[str, object]] = []
        with patch("rovon_server.history_manager.emit_dataset_event_in_tx", side_effect=lambda _db, **kw: emitted.append(kw)):
            undo_edit(dataset_id, actor_id=actor, editor_user_id=user.id, session=self.db)
            redo_edit(dataset_id, actor_id=actor, editor_user_id=user.id, session=self.db)
        self.assertEqual(len(emitted), 2)
        self.assertTrue(emitted[0]["requires_window_sync"])
        self.assertTrue(emitted[1]["requires_window_sync"])

        # Presence UPSERT + grace window on leave (simulates App Server A disconnect after B renewed).
        from rovon_server.database import Team

        team = self.db.get(Team, team_id)
        assert team is not None
        upsert_dataset_presence(self.db, dataset_id=dataset_id, team=team, user=user, actor_id=actor, can_edit=True, episode_id=None)
        upsert_dataset_presence(self.db, dataset_id=dataset_id, team=team, user=user, actor_id=actor, can_edit=True, episode_id=None)
        self.assertFalse(leave_dataset_presence(self.db, dataset_id=dataset_id, actor_id=actor, min_idle_seconds=5.0))
        row = self.db.query(EpisodePresence).filter_by(dataset_id=dataset_id, actor_id=actor).one()
        row.last_heartbeat_at = datetime.now(UTC) - timedelta(seconds=10)
        self.db.flush()
        self.assertTrue(leave_dataset_presence(self.db, dataset_id=dataset_id, actor_id=actor, min_idle_seconds=5.0))

    def test_move_dataset_prunes_non_member_presence(self) -> None:
        owner, team1_id, dataset_id, _ce0, _ce1 = self._seed_dataset_with_two_episodes()
        other_uid, _ = self.register_extra_user(username=f"OtherMem{uuid.uuid4().hex[:6]}")
        other_user = self.db.get(User, uuid.UUID(other_uid))
        assert other_user is not None

        from rovon_server.database import Team

        team1 = self.db.get(Team, team1_id)
        assert team1 is not None
        team2_id = uuid.UUID(create_team(self.db, owner, "Move Target Team").id)
        owner_ctx1 = authorize_dataset_access(self.db, owner, dataset_id, "can_move_dataset")

        # Directly add presence for other_user (not in team2) and owner (in team2).
        now = datetime.now(UTC)
        self.db.add_all(
            [
                EpisodePresence(
                    dataset_id=dataset_id,
                    actor_id=f"{other_user.id}:t1",
                    user_id=other_user.id,
                    episode_id=None,
                    can_edit=False,
                    mode="viewing",
                    has_lock=False,
                    acquired_at=now,
                    last_heartbeat_at=now,
                    expires_at=now + timedelta(seconds=45),
                ),
                EpisodePresence(
                    dataset_id=dataset_id,
                    actor_id=f"{owner.id}:t1",
                    user_id=owner.id,
                    episode_id=None,
                    can_edit=True,
                    mode="viewing",
                    has_lock=False,
                    acquired_at=now,
                    last_heartbeat_at=now,
                    expires_at=now + timedelta(seconds=45),
                ),
            ]
        )
        self.db.flush()

        with patch("rovon_server.team_datasets.get_storage_backend") as mock_be:
            mock_be.return_value.backend_name = "s3"
            move_dataset_to_team(self.db, owner_ctx1, str(team2_id))

        remaining_user_ids = {
            row.user_id
            for row in self.db.query(EpisodePresence).filter_by(dataset_id=dataset_id).all()
        }
        self.assertEqual(remaining_user_ids, {owner.id})
