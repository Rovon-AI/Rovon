"""Lazy disk-cached binary telemetry block generator for 60fps episode scrub graphs."""

from __future__ import annotations

import hashlib
import json
import os
import struct
import tempfile
import threading
from collections import defaultdict
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from .database import get_cache_dir

TELEMETRY_BLOCK_SIZE = 100
TELEMETRY_BLOCK_SAMPLES = 64
TELEMETRY_BLOCK_MAGIC = b"TLB1"
TELEMETRY_BLOCK_HEADER_FORMAT = "<4sIIIIIII"
TELEMETRY_BLOCK_HEADER_BYTES = 32
TELEMETRY_BLOCK_FORMAT_VERSION = "v1"
EPISODE_INDEX_COLUMN = "episode_index"
STATE_FEATURE_KEY = "observation.state"
ACTION_FEATURE_KEY = "action"

_inflight_registry_lock = threading.Lock()
_inflight_block_locks: dict[tuple[str, int], threading.Lock] = {}


class TelemetryBlockError(ValueError):
    """Raised when a telemetry block cannot be extracted from dataset Parquet shards."""


@dataclass(frozen=True, slots=True)
class TelemetrySlotSpec:
    """One Layer-1 source episode slot inside a 100-episode telemetry block."""

    slot: int
    episode_index: int
    parquet_path: Path
    length: int


@dataclass(frozen=True, slots=True)
class TelemetryBlockResult:
    """Serialized TLB1 payload and summary dimensions for response headers."""

    content: bytes
    slot_count: int
    samples_per_slot: int
    state_dim: int
    action_dim: int


def _get_block_lock(dataset_id: str, block_index: int) -> threading.Lock:
    key = (dataset_id, block_index)
    with _inflight_registry_lock:
        lock = _inflight_block_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _inflight_block_locks[key] = lock
        return lock


def compute_telemetry_block_fingerprint(
    slot_specs: Sequence[TelemetrySlotSpec],
    state_names: Sequence[str],
    action_names: Sequence[str],
    fps: int,
) -> str:
    """Compute a deterministic SHA-256 fingerprint across all slot Parquet shards and axis schemas."""
    digest = hashlib.sha256()
    digest.update(
        f"{TELEMETRY_BLOCK_FORMAT_VERSION}|{int(fps)}|{list(state_names)}|{list(action_names)}\n".encode()
    )
    for spec in sorted(slot_specs, key=lambda item: item.slot):
        try:
            st = spec.parquet_path.stat()
            mtime_ns = st.st_mtime_ns
            size = st.st_size
        except OSError:
            mtime_ns = -1
            size = -1
        digest.update(
            f"{spec.slot}|{spec.episode_index}|{spec.parquet_path}|{mtime_ns}|{size}|{spec.length}\n".encode()
        )
    return digest.hexdigest()[:16]


def _normalize_float_scalar(value: object) -> float:
    if value is None or isinstance(value, bool):
        return float("nan")
    if isinstance(value, (int, float, np.integer, np.floating)):
        as_float = float(value)
        return as_float if np.isfinite(as_float) else float("nan")
    return float("nan")


def _extract_arrow_matrix(col: pa.ChunkedArray, expected_rows: int) -> np.ndarray:
    """Convert an Arrow state/action column into a ``(expected_rows, dim)`` float32 array."""
    if expected_rows <= 0:
        return np.empty((0, 0), dtype=np.float32)

    if (
        pa.types.is_fixed_size_list(col.type)
        and col.null_count == 0
        and (pa.types.is_integer(col.type.value_type) or pa.types.is_floating(col.type.value_type))
    ):
        dim = int(col.type.list_size)
        if dim > 0:
            combined = col.combine_chunks()
            if combined.values.null_count == 0:
                arr = (
                    combined.values.to_numpy(zero_copy_only=False)
                    .astype(np.float32, copy=False)
                    .reshape(expected_rows, dim)
                )
                return np.where(np.isfinite(arr), arr, np.float32(np.nan))

    if (
        (pa.types.is_integer(col.type) or pa.types.is_floating(col.type))
        and col.null_count == 0
    ):
        arr = (
            col.combine_chunks()
            .to_numpy(zero_copy_only=False)
            .astype(np.float32, copy=False)
            .reshape(expected_rows, 1)
        )
        return np.where(np.isfinite(arr), arr, np.float32(np.nan))

    py_rows = col.to_pylist()
    normalized_rows: list[list[float]] = []
    max_dim = 0
    for raw in py_rows:
        if raw is None:
            row_vals: list[float] = []
        elif isinstance(raw, np.ndarray):
            row_vals = [_normalize_float_scalar(v) for v in raw.tolist()]
        elif isinstance(raw, (list, tuple)):
            row_vals = [_normalize_float_scalar(v) for v in raw]
        else:
            row_vals = [_normalize_float_scalar(raw)]
        max_dim = max(max_dim, len(row_vals))
        normalized_rows.append(row_vals)

    if max_dim <= 0:
        return np.empty((expected_rows, 0), dtype=np.float32)

    out = np.full((expected_rows, max_dim), np.nan, dtype=np.float32)
    for row_idx, row_vals in enumerate(normalized_rows[:expected_rows]):
        if row_vals:
            out[row_idx, : len(row_vals)] = row_vals
    return out


def _read_parquet_telemetry_table(
    parquet_path: Path,
    read_cols: list[str],
    target_episode_indices: list[int],
) -> pa.Table:
    """Read required telemetry columns filtered to ``target_episode_indices`` with safe fallback."""
    try:
        return pq.read_table(
            parquet_path,
            columns=read_cols,
            filters=[(EPISODE_INDEX_COLUMN, "in", target_episode_indices)],
        )
    except Exception:
        return pq.read_table(parquet_path, columns=read_cols)


def _normalize_axis_names(names: Sequence[str], dimension: int, prefix: str) -> list[str]:
    clipped = list(names[:dimension])
    if len(clipped) >= dimension:
        return clipped
    return clipped + [f"{prefix}_{idx}" for idx in range(len(clipped), dimension)]


def _render_telemetry_block_bytes(
    slot_specs: Sequence[TelemetrySlotSpec],
    state_names: Sequence[str],
    action_names: Sequence[str],
    fps: int,
) -> tuple[bytes, int, int, int]:
    """Read Parquet shards once per shard and encode a 4-byte-aligned TLB1 telemetry block."""
    valid_specs = [spec for spec in slot_specs if 0 <= spec.slot < TELEMETRY_BLOCK_SIZE]
    if not valid_specs:
        raise TelemetryBlockError("No valid telemetry slots found in block.")

    slot_count = max(spec.slot for spec in valid_specs) + 1
    specs_by_parquet: dict[Path, list[TelemetrySlotSpec]] = defaultdict(list)
    for spec in valid_specs:
        specs_by_parquet[spec.parquet_path].append(spec)

    extracted_slots: list[tuple[int, int, int, np.ndarray | None, np.ndarray | None]] = []
    observed_state_dim = len(state_names)
    observed_action_dim = len(action_names)

    for parquet_path, shard_specs in specs_by_parquet.items():
        if not parquet_path.is_file():
            continue
        try:
            schema_names = set(pq.ParquetFile(parquet_path).schema_arrow.names)
        except Exception:
            continue

        if EPISODE_INDEX_COLUMN not in schema_names:
            continue
        has_state = STATE_FEATURE_KEY in schema_names
        has_action = ACTION_FEATURE_KEY in schema_names
        if not has_state and not has_action:
            continue

        read_cols = [EPISODE_INDEX_COLUMN]
        if has_state:
            read_cols.append(STATE_FEATURE_KEY)
        if has_action:
            read_cols.append(ACTION_FEATURE_KEY)

        target_ep_indices = sorted({spec.episode_index for spec in shard_specs})
        try:
            table = _read_parquet_telemetry_table(parquet_path, read_cols, target_ep_indices)
        except Exception:
            continue

        if table.num_rows <= 0:
            continue

        ep_indices = (
            table.column(EPISODE_INDEX_COLUMN)
            .combine_chunks()
            .to_numpy(zero_copy_only=False)
            .astype(np.int64, copy=False)
        )
        state_matrix = (
            _extract_arrow_matrix(table.column(STATE_FEATURE_KEY), table.num_rows)
            if has_state
            else None
        )
        action_matrix = (
            _extract_arrow_matrix(table.column(ACTION_FEATURE_KEY), table.num_rows)
            if has_action
            else None
        )

        is_sorted = bool(ep_indices.size <= 1 or np.all(ep_indices[:-1] <= ep_indices[1:]))
        if is_sorted:
            sorted_eps = ep_indices
            order: np.ndarray | None = None
        else:
            order = np.argsort(ep_indices, kind="stable")
            sorted_eps = ep_indices[order]

        for spec in shard_specs:
            left = int(np.searchsorted(sorted_eps, spec.episode_index, side="left"))
            right = int(np.searchsorted(sorted_eps, spec.episode_index, side="right"))
            if right <= left:
                continue

            ep_rows = (
                np.arange(left, right, dtype=np.int64)
                if order is None
                else order[left:right]
            )
            total_frames = int(ep_rows.size)
            if total_frames <= 0:
                continue

            if total_frames <= TELEMETRY_BLOCK_SAMPLES:
                sample_rows = ep_rows
            else:
                picks = np.linspace(0, total_frames - 1, TELEMETRY_BLOCK_SAMPLES, dtype=np.int64)
                sample_rows = ep_rows[picks]
            sample_count = int(sample_rows.size)

            s_slice = (
                np.ascontiguousarray(state_matrix[sample_rows].T, dtype=np.float32)
                if state_matrix is not None and state_matrix.shape[1] > 0
                else None
            )
            a_slice = (
                np.ascontiguousarray(action_matrix[sample_rows].T, dtype=np.float32)
                if action_matrix is not None and action_matrix.shape[1] > 0
                else None
            )
            if s_slice is not None:
                observed_state_dim = max(observed_state_dim, int(s_slice.shape[0]))
            if a_slice is not None:
                observed_action_dim = max(observed_action_dim, int(a_slice.shape[0]))

            extracted_slots.append((spec.slot, total_frames, sample_count, s_slice, a_slice))

    state_dim = observed_state_dim
    action_dim = observed_action_dim
    final_state_names = _normalize_axis_names(state_names, state_dim, "state")
    final_action_names = _normalize_axis_names(action_names, action_dim, "action")

    slot_total_frames = np.zeros((slot_count,), dtype=np.dtype("<u4"))
    slot_sample_counts = np.zeros((slot_count,), dtype=np.dtype("<u4"))
    state_data = np.full(
        (slot_count, state_dim, TELEMETRY_BLOCK_SAMPLES),
        np.nan,
        dtype=np.dtype("<f4"),
    )
    action_data = np.full(
        (slot_count, action_dim, TELEMETRY_BLOCK_SAMPLES),
        np.nan,
        dtype=np.dtype("<f4"),
    )

    for slot, total_frames, sample_count, s_slice, a_slice in extracted_slots:
        slot_total_frames[slot] = total_frames
        slot_sample_counts[slot] = sample_count
        if s_slice is not None and s_slice.shape[0] > 0:
            dims = min(state_dim, int(s_slice.shape[0]))
            state_data[slot, :dims, :sample_count] = s_slice[:dims, :sample_count]
        if a_slice is not None and a_slice.shape[0] > 0:
            dims = min(action_dim, int(a_slice.shape[0]))
            action_data[slot, :dims, :sample_count] = a_slice[:dims, :sample_count]

    meta_payload: dict[str, Any] = {
        "fps": int(fps),
        "state_names": final_state_names,
        "action_names": final_action_names,
    }
    meta_bytes = json.dumps(meta_payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    # Pad metadata to a 4-byte boundary so Float32Array / Uint32Array views align without copying.
    unaligned_end = TELEMETRY_BLOCK_HEADER_BYTES + len(meta_bytes)
    payload_offset = (unaligned_end + 3) & ~3
    padding_bytes = b"\x00" * (payload_offset - unaligned_end)

    header = struct.pack(
        TELEMETRY_BLOCK_HEADER_FORMAT,
        TELEMETRY_BLOCK_MAGIC,
        slot_count,
        TELEMETRY_BLOCK_SAMPLES,
        state_dim,
        action_dim,
        len(meta_bytes),
        payload_offset,
        0,
    )

    chunks = [
        header,
        meta_bytes,
        padding_bytes,
        slot_total_frames.tobytes(),
        slot_sample_counts.tobytes(),
    ]
    if state_dim > 0:
        chunks.append(state_data.tobytes())
    if action_dim > 0:
        chunks.append(action_data.tobytes())

    return b"".join(chunks), slot_count, state_dim, action_dim


def _parse_block_header(payload: bytes) -> tuple[int, int, int, int] | None:
    if len(payload) < TELEMETRY_BLOCK_HEADER_BYTES:
        return None
    magic, slot_count, samples_per_slot, state_dim, action_dim, _, _, _ = struct.unpack_from(
        TELEMETRY_BLOCK_HEADER_FORMAT, payload, 0
    )
    if magic != TELEMETRY_BLOCK_MAGIC or samples_per_slot <= 0 or slot_count <= 0:
        return None
    return int(slot_count), int(samples_per_slot), int(state_dim), int(action_dim)


def _write_block_atomically(
    block_dir: Path,
    block_index: int,
    target_path: Path,
    payload: bytes,
) -> None:
    """Persist binary block via atomic rename and prune superseded fingerprints for the block."""
    block_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(block_dir),
        prefix=f".tmp_block_{block_index:05d}_",
        suffix=".tlb",
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
        os.replace(tmp_path, target_path)
    except BaseException:
        with suppress(OSError):
            tmp_path.unlink()
        raise

    for stale in block_dir.glob(f"block_{block_index:05d}_*"):
        if stale != target_path:
            with suppress(OSError):
                stale.unlink()


def get_telemetry_cache_namespace(dataset_id: str) -> str:
    """Return the deterministic disk cache namespace directory name for a dataset's TLB1 blocks."""
    return hashlib.sha256(dataset_id.encode("utf-8")).hexdigest()[:24]


def get_or_build_telemetry_block(
    dataset_id: str,
    block_index: int,
    slot_specs: Sequence[TelemetrySlotSpec],
    state_names: Sequence[str],
    action_names: Sequence[str],
    fps: int,
    fingerprint: str,
    cache_dir: Path | None = None,
) -> TelemetryBlockResult:
    """Return cached binary TLB1 block for ``(dataset_id, block_index)`` or build it once."""
    if not slot_specs:
        raise TelemetryBlockError(
            f"No episodes found for telemetry block {block_index} of '{dataset_id}'."
        )

    namespace = get_telemetry_cache_namespace(dataset_id)
    root_cache_dir = cache_dir if cache_dir is not None else get_cache_dir()
    block_dir = root_cache_dir / "telemetry" / namespace
    target_path = block_dir / f"block_{block_index:05d}_{fingerprint}.tlb"

    if target_path.is_file():
        cached_bytes = target_path.read_bytes()
        parsed = _parse_block_header(cached_bytes)
        if parsed is not None:
            slot_count, samples_per_slot, state_dim, action_dim = parsed
            return TelemetryBlockResult(
                content=cached_bytes,
                slot_count=slot_count,
                samples_per_slot=samples_per_slot,
                state_dim=state_dim,
                action_dim=action_dim,
            )

    block_lock = _get_block_lock(dataset_id, block_index)
    with block_lock:
        if target_path.is_file():
            cached_bytes = target_path.read_bytes()
            parsed = _parse_block_header(cached_bytes)
            if parsed is not None:
                slot_count, samples_per_slot, state_dim, action_dim = parsed
                return TelemetryBlockResult(
                    content=cached_bytes,
                    slot_count=slot_count,
                    samples_per_slot=samples_per_slot,
                    state_dim=state_dim,
                    action_dim=action_dim,
                )

        payload, slot_count, state_dim, action_dim = _render_telemetry_block_bytes(
            slot_specs,
            state_names,
            action_names,
            fps,
        )
        _write_block_atomically(block_dir, block_index, target_path, payload)
        return TelemetryBlockResult(
            content=payload,
            slot_count=slot_count,
            samples_per_slot=TELEMETRY_BLOCK_SAMPLES,
            state_dim=state_dim,
            action_dim=action_dim,
        )
