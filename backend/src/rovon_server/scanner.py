"""LeRobot v3.0+ dataset scanner and PostgreSQL indexer.

Reads ``meta/info.json``, optional ``meta/tasks.parquet``, and ``meta/episodes/*/*.parquet``
using only standard Python + PyArrow/Pandas (no ``lerobot`` or ``torch`` dependency).
"""

from __future__ import annotations

import json
import logging
import os
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, Episode, Team, get_datasets_dir, get_session, init_db
from .models import ScanResult
from .order_key import generate_initial_keys, key_after
from .scanner_metadata import (
    DEFAULT_CHUNK_SIZE,
    DEFAULT_DATA_PATH,
    DEFAULT_VIDEO_PATH,
    EPISODE_UPSERT_BATCH_SIZE,
    EPISODES_REL_DIR,
    INFO_REL_PATH,
    TASKS_REL_PATH,
    build_video_segments,
    extract_axis_group,
    extract_cameras,
    format_camera_label,
    load_episode_rows,
    load_subtasks_lookup,
    load_task_lookup,
    make_episode_id,
    normalize_tasks,
    resolve_data_rel_path,
    resolve_video_rel_path,
)
from .storage_backend import normalize_dataset_root_key
from .storage_stats import compute_directory_stats
from .teams import ensure_default_team

logger = logging.getLogger(__name__)


def _sync_curated_episodes_on_scan(
    session: Session,
    dataset_id: str,
    episode_values: list[dict[str, Any]],
    newly_inserted_ids: set[str],
    existing_deleted_by_source: dict[str, bool],
    subtasks_by_episode: dict[int, list[dict[str, Any]]] | None = None,
) -> None:
    """Create initial ``curated_episodes`` or append only newly discovered source episodes.

    Why: rescans must only refresh physical Layer-1 ``episodes`` shards and never overwrite
    existing Trim, Split, Merge, Task, Subtask, or Delete curations in Layer-2 ``curated_episodes``.
    """
    max_sort_key = session.scalar(
        select(CuratedEpisode.sort_key)
        .where(CuratedEpisode.dataset_id == dataset_id)
        .order_by(CuratedEpisode.sort_key.desc())
        .limit(1)
    )
    now_dt = datetime.now(UTC)

    def _valid_subtasks_for(ep_val: dict[str, Any]) -> list[dict[str, Any]]:
        if not subtasks_by_episode:
            return []
        ep_len = int(ep_val["length"])
        raw_items = subtasks_by_episode.get(int(ep_val["episode_index"])) or []
        return [
            {
                "id": str(item.get("id") or uuid.uuid4()),
                "start_frame": int(item["start_frame"]),
                "end_frame": int(item["end_frame"]),
                "label": str(item.get("label", "")),
            }
            for item in raw_items
            if 0 <= int(item["start_frame"]) < int(item["end_frame"]) <= ep_len
        ]

    if max_sort_key is None:
        initial_keys = generate_initial_keys(len(episode_values))
        created_values: list[dict[str, Any]] = []
        for idx, ep_val in enumerate(episode_values):
            src_id = str(ep_val["id"])
            ep_len = int(ep_val["length"])
            created_values.append(
                {
                    "id": uuid.uuid4(),
                    "dataset_id": dataset_id,
                    "sort_key": initial_keys[idx],
                    "version": 1,
                    "frame_count": ep_len,
                    "task_text": str(ep_val["task_summary"]),
                    "clips": [
                        {
                            "source_episode_id": src_id,
                            "start_frame": 0,
                            "end_frame": max(0, ep_len - 1),
                        }
                    ],
                    "subtasks": _valid_subtasks_for(ep_val),
                    "is_deleted": bool(existing_deleted_by_source.get(src_id, False)),
                    "updated_at": now_dt,
                }
            )
        for start in range(0, len(created_values), EPISODE_UPSERT_BATCH_SIZE):
            batch = created_values[start : start + EPISODE_UPSERT_BATCH_SIZE]
            session.execute(pg_insert(CuratedEpisode).values(batch))
        session.flush()
        return

    if not newly_inserted_ids:
        return

    cursor_key: str = str(max_sort_key)
    new_values: list[dict[str, Any]] = []
    for ep_val in episode_values:
        src_id = str(ep_val["id"])
        if src_id not in newly_inserted_ids:
            continue
        ep_len = int(ep_val["length"])
        cursor_key = key_after(cursor_key)
        new_values.append(
            {
                "id": uuid.uuid4(),
                "dataset_id": dataset_id,
                "sort_key": cursor_key,
                "version": 1,
                "frame_count": ep_len,
                "task_text": str(ep_val["task_summary"]),
                "clips": [
                    {
                        "source_episode_id": src_id,
                        "start_frame": 0,
                        "end_frame": max(0, ep_len - 1),
                    }
                ],
                "subtasks": _valid_subtasks_for(ep_val),
                "is_deleted": False,
                "updated_at": now_dt,
            }
        )
    for start in range(0, len(new_values), EPISODE_UPSERT_BATCH_SIZE):
        batch = new_values[start : start + EPISODE_UPSERT_BATCH_SIZE]
        session.execute(pg_insert(CuratedEpisode).values(batch))
    session.flush()


def _upsert_dataset_and_episodes(
    session: Session,
    dataset_root: Path,
    datasets_dir: Path,
    *,
    preloaded_info: dict[str, Any] | None = None,
    preloaded_episode_rows: list[dict[str, Any]] | None = None,
    preloaded_task_lookup: dict[int, str] | None = None,
    preloaded_subtasks_by_episode: dict[int, list[dict[str, Any]]] | None = None,
    default_team_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
    dataset_id: str | None = None,
    dataset_name: str | None = None,
    hf_repo_id: str | None = None,
    hf_revision: str | None = None,
    storage_bytes: int | None = None,
) -> tuple[str, int]:
    """Parse one dataset directory and upsert its source + initial curated records."""
    resolved_id = dataset_id or dataset_root.name
    resolved_name = dataset_name or dataset_root.name
    resolved_team_id = default_team_id or ensure_default_team(session).id
    # Preserve lexical path under datasets_dir so top-level or team-scoped symlink imports resolve cleanly.
    lexical_root = Path(os.path.abspath(dataset_root))
    relative_root = normalize_dataset_root_key(
        lexical_root.relative_to(Path(os.path.abspath(datasets_dir))).as_posix(),
        datasets_dir=datasets_dir,
    )
    if storage_bytes is not None:
        resolved_storage_bytes: int | None = max(0, int(storage_bytes))
    elif lexical_root.is_symlink():
        # Linked datasets live outside managed storage; keep storage_bytes NULL (unmeasured).
        resolved_storage_bytes = None
    else:
        resolved_storage_bytes, _ = compute_directory_stats(dataset_root)
    info_raw = (
        preloaded_info
        if preloaded_info is not None
        else json.loads((dataset_root / INFO_REL_PATH).read_text(encoding="utf-8"))
    )

    fps = int(info_raw.get("fps", 30))
    features = info_raw.get("features") or {}
    cameras = extract_cameras(features, default_fps=fps)
    state_info = extract_axis_group(features, "observation.state")
    action_info = extract_axis_group(features, "action")
    data_path_template = str(info_raw.get("data_path") or DEFAULT_DATA_PATH)
    video_path_template = info_raw.get("video_path")

    task_lookup = (
        preloaded_task_lookup
        if preloaded_task_lookup is not None
        else load_task_lookup(dataset_root)
    )
    episode_rows = (
        sorted(preloaded_episode_rows, key=lambda r: int(r["episode_index"]))
        if preloaded_episode_rows is not None
        else load_episode_rows(dataset_root)
    )
    now_iso = datetime.now(UTC).isoformat()

    dataset_values: dict[str, Any] = {
        "id": resolved_id,
        "name": resolved_name,
        "team_id": resolved_team_id,
        "created_by": created_by,
        "root_path": relative_root,
        "codebase_version": str(info_raw.get("codebase_version", "v3.0")),
        "robot_type": info_raw.get("robot_type"),
        "fps": fps,
        "total_episodes": int(info_raw.get("total_episodes", len(episode_rows))),
        "total_frames": int(info_raw.get("total_frames", 0)),
        "total_tasks": int(info_raw.get("total_tasks", len(task_lookup))),
        "chunks_size": int(info_raw.get("chunks_size", DEFAULT_CHUNK_SIZE)),
        "data_path_template": data_path_template,
        "video_path_template": str(video_path_template) if video_path_template else None,
        "cameras_json": json.dumps([cam.model_dump() for cam in cameras]),
        "state_info_json": state_info.model_dump_json() if state_info else None,
        "action_info_json": action_info.model_dump_json() if action_info else None,
        "hf_repo_id": hf_repo_id,
        "hf_revision": hf_revision,
        "storage_bytes": resolved_storage_bytes,
        "updated_at": now_iso,
    }
    ds_stmt = pg_insert(Dataset).values(**dataset_values)
    # Why exclude team_id, created_by, name & HF lineage on conflict: rescans must preserve them.
    ds_stmt = ds_stmt.on_conflict_do_update(
        index_elements=[Dataset.id],
        set_={
            key: getattr(ds_stmt.excluded, key)
            for key in dataset_values
            if key not in ("id", "team_id", "created_by", "name", "hf_repo_id", "hf_revision")
        },
    )
    session.execute(ds_stmt)

    existing_source_rows = session.execute(
        select(Episode.id, Episode.is_deleted).where(Episode.dataset_id == resolved_id)
    ).all()
    existing_source_ids = {str(r[0]) for r in existing_source_rows}
    existing_deleted_by_source = {str(r[0]): bool(r[1]) for r in existing_source_rows}
    episode_values: list[dict[str, Any]] = []
    for row in episode_rows:
        ep_idx = int(row["episode_index"])
        ep_length = int(row["length"])
        data_chunk_idx = int(row["data/chunk_index"])
        data_file_idx = int(row["data/file_index"])
        tasks = normalize_tasks(row.get("tasks"), task_lookup, row)
        segments = build_video_segments(row, cameras, video_path_template, fps, ep_length)

        episode_values.append(
            {
                "id": make_episode_id(resolved_id, ep_idx),
                "dataset_id": resolved_id,
                "episode_index": ep_idx,
                "length": ep_length,
                "duration_s": ep_length / float(fps),
                "tasks_json": json.dumps(tasks),
                "task_summary": " / ".join(tasks),
                "data_chunk_index": data_chunk_idx,
                "data_file_index": data_file_idx,
                "data_relative_path": resolve_data_rel_path(data_path_template, data_chunk_idx, data_file_idx),
                "dataset_from_index": int(row["dataset_from_index"]),
                "dataset_to_index": int(row["dataset_to_index"]),
                "video_segments_json": json.dumps(segments),
                "is_deleted": False,
            }
        )

    scanned_ids = {item["id"] for item in episode_values}
    newly_inserted_ids = scanned_ids - existing_source_ids
    stale_ids = list(existing_source_ids - scanned_ids)
    for start in range(0, len(stale_ids), EPISODE_UPSERT_BATCH_SIZE):
        batch_ids = stale_ids[start : start + EPISODE_UPSERT_BATCH_SIZE]
        session.execute(delete(Episode).where(Episode.id.in_(batch_ids)))

    for start in range(0, len(episode_values), EPISODE_UPSERT_BATCH_SIZE):
        batch = episode_values[start : start + EPISODE_UPSERT_BATCH_SIZE]
        ep_stmt = pg_insert(Episode).values(batch)
        ep_stmt = ep_stmt.on_conflict_do_update(
            index_elements=[Episode.id],
            set_={
                key: getattr(ep_stmt.excluded, key)
                for key in batch[0]
                if key not in ("id", "is_deleted")
            },
        )
        session.execute(ep_stmt)

    session.flush()
    subtasks_lookup = (
        preloaded_subtasks_by_episode
        if preloaded_subtasks_by_episode is not None
        else load_subtasks_lookup(dataset_root)
    )
    _sync_curated_episodes_on_scan(
        session=session,
        dataset_id=resolved_id,
        episode_values=episode_values,
        newly_inserted_ids=newly_inserted_ids,
        existing_deleted_by_source=existing_deleted_by_source,
        subtasks_by_episode=subtasks_lookup,
    )

    return resolved_id, len(episode_rows)


def _try_parse_uuid(raw: str) -> uuid.UUID | None:
    try:
        return uuid.UUID(raw)
    except (ValueError, AttributeError):
        return None


def _sync_datasets_in_session(
    session: Session,
    target_dir: Path,
    *,
    default_team_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
) -> tuple[list[str], int, list[str]]:
    """Scan ``target_dir`` (both ``<team_id>/<dataset_id>`` and legacy flat layout) inside a transaction."""
    valid_team_ids = set(session.scalars(select(Team.id)).all())
    candidates: list[tuple[Path, uuid.UUID | None]] = []

    for entry in sorted(target_dir.iterdir()):
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        if (entry / INFO_REL_PATH).is_file():
            # Legacy flat layout: data/datasets/<dataset_id>
            candidates.append((entry, default_team_id))
            continue

        parsed_team_id = _try_parse_uuid(entry.name)
        if parsed_team_id is None or parsed_team_id not in valid_team_ids:
            continue
        # Team-scoped layout: data/datasets/<team_id>/<dataset_id>
        for child in sorted(entry.iterdir()):
            if child.is_dir() and not child.name.startswith(".") and (child / INFO_REL_PATH).is_file():
                candidates.append((child, parsed_team_id))

    indexed_ids: list[str] = []
    total_episodes = 0
    errors: list[str] = []

    for ds_dir, candidate_team_id in candidates:
        try:
            # Isolate per-dataset failures via SAVEPOINT so PostgreSQL does not abort the outer transaction.
            with session.begin_nested():
                ds_id, ep_count = _upsert_dataset_and_episodes(
                    session,
                    ds_dir,
                    target_dir,
                    default_team_id=candidate_team_id,
                    created_by=created_by,
                )
            indexed_ids.append(ds_id)
            total_episodes += ep_count
        except Exception as exc:
            logger.exception("Failed to scan dataset at %s", ds_dir)
            errors.append(f"{ds_dir.name}: {exc}")

    if indexed_ids:
        session.execute(delete(Dataset).where(Dataset.id.not_in(indexed_ids)))
    else:
        session.execute(delete(Dataset))

    return indexed_ids, total_episodes, errors


def scan_datasets(
    datasets_dir: Path | None = None,
    session: Session | None = None,
    *,
    default_team_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
) -> ScanResult:
    """Scan ``datasets_dir`` for LeRobot v3.0+ datasets and synchronize PostgreSQL."""
    target_dir = datasets_dir or get_datasets_dir()
    if session is None:
        init_db()

    if not target_dir.exists():
        target_dir.mkdir(parents=True, exist_ok=True)
        return ScanResult(datasets_scanned=0, episodes_indexed=0, dataset_ids=[], errors=[])

    if session is not None:
        indexed_ids, total_episodes, errors = _sync_datasets_in_session(
            session,
            target_dir,
            default_team_id=default_team_id,
            created_by=created_by,
        )
        session.flush()
    else:
        with get_session() as db:
            indexed_ids, total_episodes, errors = _sync_datasets_in_session(
                db,
                target_dir,
                default_team_id=default_team_id,
                created_by=created_by,
            )

    return ScanResult(
        datasets_scanned=len(indexed_ids),
        episodes_indexed=total_episodes,
        dataset_ids=indexed_ids,
        errors=errors,
    )


def index_single_dataset(
    dataset_root: Path,
    datasets_dir: Path | None = None,
    session: Session | None = None,
    *,
    preloaded_info: dict[str, Any] | None = None,
    preloaded_episode_rows: list[dict[str, Any]] | None = None,
    preloaded_task_lookup: dict[int, str] | None = None,
    preloaded_subtasks_by_episode: dict[int, list[dict[str, Any]]] | None = None,
    team_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
    dataset_id: str | None = None,
    dataset_name: str | None = None,
    hf_repo_id: str | None = None,
    hf_revision: str | None = None,
    storage_bytes: int | None = None,
) -> tuple[str, int]:
    """Index only a single validated dataset directory without rescanning sibling datasets."""
    target_dir = (datasets_dir or get_datasets_dir()).resolve()
    if session is None:
        init_db()
        with get_session() as db:
            return _upsert_dataset_and_episodes(
                db,
                dataset_root,
                target_dir,
                preloaded_info=preloaded_info,
                preloaded_episode_rows=preloaded_episode_rows,
                preloaded_task_lookup=preloaded_task_lookup,
                preloaded_subtasks_by_episode=preloaded_subtasks_by_episode,
                default_team_id=team_id,
                created_by=created_by,
                dataset_id=dataset_id,
                dataset_name=dataset_name,
                hf_repo_id=hf_repo_id,
                hf_revision=hf_revision,
                storage_bytes=storage_bytes,
            )

    with session.begin_nested():
        ds_id, ep_count = _upsert_dataset_and_episodes(
            session,
            dataset_root,
            target_dir,
            preloaded_info=preloaded_info,
            preloaded_episode_rows=preloaded_episode_rows,
            preloaded_task_lookup=preloaded_task_lookup,
            preloaded_subtasks_by_episode=preloaded_subtasks_by_episode,
            default_team_id=team_id,
            created_by=created_by,
            dataset_id=dataset_id,
            dataset_name=dataset_name,
            hf_repo_id=hf_repo_id,
            hf_revision=hf_revision,
            storage_bytes=storage_bytes,
        )
    session.flush()
    return ds_id, ep_count


__all__ = [
    "DEFAULT_CHUNK_SIZE",
    "DEFAULT_DATA_PATH",
    "DEFAULT_VIDEO_PATH",
    "EPISODES_REL_DIR",
    "EPISODE_UPSERT_BATCH_SIZE",
    "INFO_REL_PATH",
    "TASKS_REL_PATH",
    "format_camera_label",
    "index_single_dataset",
    "make_episode_id",
    "resolve_video_rel_path",
    "scan_datasets",
]
