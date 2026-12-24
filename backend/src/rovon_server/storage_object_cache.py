"""Size-bounded LRU local disk cache for S3-backed dataset objects with pinning and ETag checks."""

from __future__ import annotations

import hashlib
import os
import re
import tempfile
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path

from .database import get_cache_dir

OBJECTS_CACHE_SUBDIR = "objects"
TEMP_PREFIX = ".tmp_"
_SAFE_EXT_PATTERN = re.compile(r"^\.[A-Za-z0-9]{1,12}$")

DownloadFn = Callable[[Path], int]
StatEtagFn = Callable[[], tuple[int | None, str | None]]


def _extract_safe_extension(key: str) -> str:
    """Return a sanitized lowercase extension (e.g. ``.mp4``, ``.parquet``) for PyAV/PyArrow."""
    base_name = key.rsplit("/", 1)[-1]
    dot_idx = base_name.rfind(".")
    if dot_idx <= 0:
        return ""
    ext = base_name[dot_idx:].lower()
    return ext if _SAFE_EXT_PATTERN.match(ext) else ""


def is_mutable_metadata_key(key: str) -> bool:
    """Return True for small metadata files under ``meta/`` that may change across servers."""
    normalized = key.strip("/").lower()
    if normalized.startswith("meta/") or "/meta/" in normalized:
        return normalized.endswith((".json", ".jsonl", ".parquet"))
    return False


def object_cache_filename(key: str) -> str:
    """Build deterministic cache filename ``<sha256(key)><ext>`` preserving file extension."""
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()
    return f"{digest}{_extract_safe_extension(key)}"


class LocalObjectCache:
    """Thread-safe LRU disk cache storing downloaded objects under ``<cache_dir>/objects/``."""

    def __init__(
        self,
        *,
        max_bytes: int,
        cache_dir: Path | None = None,
    ) -> None:
        self._max_bytes = max(0, int(max_bytes))
        self._explicit_cache_dir = cache_dir
        self._state_lock = threading.Lock()
        self._key_locks: dict[str, threading.Lock] = {}
        self._pinned_counts: dict[Path, int] = {}

    @property
    def max_bytes(self) -> int:
        return self._max_bytes

    def get_root_dir(self) -> Path:
        base = (self._explicit_cache_dir or get_cache_dir()).resolve()
        return base / OBJECTS_CACHE_SUBDIR

    def _get_key_lock(self, key: str) -> threading.Lock:
        with self._state_lock:
            lock = self._key_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._key_locks[key] = lock
            return lock

    def _pin(self, path: Path) -> None:
        resolved = path.resolve()
        with self._state_lock:
            self._pinned_counts[resolved] = self._pinned_counts.get(resolved, 0) + 1

    def _unpin(self, path: Path) -> None:
        resolved = path.resolve()
        with self._state_lock:
            current = self._pinned_counts.get(resolved, 0)
            if current <= 1:
                self._pinned_counts.pop(resolved, None)
            else:
                self._pinned_counts[resolved] = current - 1

    def _is_pinned(self, path: Path) -> bool:
        with self._state_lock:
            return self._pinned_counts.get(path.resolve(), 0) > 0

    def _touch(self, path: Path) -> None:
        now = time.time()
        with suppress(OSError):
            os.utime(path, (now, now))

    def _etag_sidecar_path(self, cache_path: Path) -> Path:
        return cache_path.with_name(f"{cache_path.name}.etag")

    def _read_etag_sidecar(self, cache_path: Path) -> str | None:
        sidecar = self._etag_sidecar_path(cache_path)
        if not sidecar.is_file():
            return None
        try:
            return sidecar.read_text(encoding="utf-8").strip() or None
        except OSError:
            return None

    def _write_etag_sidecar(self, cache_path: Path, etag: str | None) -> None:
        sidecar = self._etag_sidecar_path(cache_path)
        if not etag:
            sidecar.unlink(missing_ok=True)
            return
        with suppress(OSError):
            sidecar.write_text(etag, encoding="utf-8")

    def _evict_if_needed(self, root_dir: Path) -> None:
        if self._max_bytes <= 0 or not root_dir.is_dir():
            return
        entries: list[tuple[int, int, Path]] = []
        total_bytes = 0
        try:
            with os.scandir(root_dir) as it:
                for entry in it:
                    if entry.name.startswith(TEMP_PREFIX) or entry.name.endswith(".etag"):
                        continue
                    try:
                        if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                            continue
                        st = entry.stat(follow_symlinks=False)
                        size = int(st.st_size)
                        total_bytes += size
                        entries.append((int(st.st_mtime_ns), size, Path(entry.path)))
                    except OSError:
                        continue
        except OSError:
            return

        if total_bytes <= self._max_bytes:
            return

        # Evict oldest access/mtime first, skipping any currently pinned path.
        entries.sort(key=lambda item: item[0])
        for _mtime_ns, size, path in entries:
            if total_bytes <= self._max_bytes:
                break
            if self._is_pinned(path):
                continue
            try:
                path.unlink(missing_ok=True)
                self._etag_sidecar_path(path).unlink(missing_ok=True)
                total_bytes = max(0, total_bytes - size)
            except OSError:
                continue

    @contextmanager
    def _download_temp_and_yield(
        self,
        root_dir: Path,
        ext: str,
        download_fn: DownloadFn,
    ) -> Iterator[Path]:
        root_dir.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(dir=root_dir, prefix=f"{TEMP_PREFIX}bypass_", suffix=ext)
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            download_fn(tmp_path)
            yield tmp_path
        finally:
            tmp_path.unlink(missing_ok=True)

    @contextmanager
    def materialize(
        self,
        key: str,
        *,
        download_fn: DownloadFn,
        stat_fn: StatEtagFn | None = None,
        use_cache: bool = True,
    ) -> Iterator[Path]:
        """Yield a readable local ``Path`` for ``key``, pinned against eviction while in use."""
        root_dir = self.get_root_dir()
        ext = _extract_safe_extension(key)

        if not use_cache or self._max_bytes <= 0:
            with self._download_temp_and_yield(root_dir, ext, download_fn) as tmp_path:
                yield tmp_path
            return

        known_size: int | None = None
        remote_etag: str | None = None
        mutable = is_mutable_metadata_key(key)
        if stat_fn is not None and mutable:
            known_size, remote_etag = stat_fn()
            if known_size is not None and known_size > self._max_bytes:
                with self._download_temp_and_yield(root_dir, ext, download_fn) as tmp_path:
                    yield tmp_path
                return

        cache_path = root_dir / object_cache_filename(key)
        key_lock = self._get_key_lock(key)
        ephemeral_path: Path | None = None
        pinned_path: Path | None = None

        with key_lock:
            cache_hit = False
            if cache_path.is_file():
                if not mutable:
                    cache_hit = True
                elif remote_etag is not None and self._read_etag_sidecar(cache_path) == remote_etag:
                    cache_hit = True

            if cache_hit:
                self._touch(cache_path)
                self._pin(cache_path)
                pinned_path = cache_path
            else:
                if stat_fn is not None and not mutable:
                    known_size, remote_etag = stat_fn()
                    if known_size is not None and known_size > self._max_bytes:
                        ephemeral_path = self._create_temp_download(root_dir, ext, download_fn)
                if ephemeral_path is None:
                    root_dir.mkdir(parents=True, exist_ok=True)
                    tmp_path = root_dir / f"{TEMP_PREFIX}obj_{uuid.uuid4().hex}{ext}"
                    try:
                        downloaded_size = int(download_fn(tmp_path))
                        if downloaded_size <= 0 and tmp_path.is_file():
                            downloaded_size = int(tmp_path.stat().st_size)
                        if downloaded_size > self._max_bytes:
                            # Single object exceeds cache cap: yield temp file and delete on exit.
                            ephemeral_path = tmp_path
                        else:
                            os.replace(tmp_path, cache_path)
                            if mutable:
                                self._write_etag_sidecar(cache_path, remote_etag)
                            self._touch(cache_path)
                            self._pin(cache_path)
                            pinned_path = cache_path
                            self._evict_if_needed(root_dir)
                    except BaseException:
                        tmp_path.unlink(missing_ok=True)
                        raise

        try:
            if ephemeral_path is not None:
                yield ephemeral_path
            else:
                assert pinned_path is not None
                yield pinned_path
        finally:
            if ephemeral_path is not None:
                ephemeral_path.unlink(missing_ok=True)
            if pinned_path is not None:
                self._unpin(pinned_path)

    def _create_temp_download(
        self,
        root_dir: Path,
        ext: str,
        download_fn: DownloadFn,
    ) -> Path:
        root_dir.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(dir=root_dir, prefix=f"{TEMP_PREFIX}bypass_", suffix=ext)
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            download_fn(tmp_path)
            return tmp_path
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise

    def clear(self) -> tuple[int, int]:
        """Remove unpinned cached objects under ``<cache_dir>/objects/`` and return freed totals."""
        root_dir = self.get_root_dir()
        if not root_dir.is_dir() or root_dir.is_symlink():
            return 0, 0
        deleted_bytes = 0
        deleted_files = 0
        try:
            with os.scandir(root_dir) as it:
                for entry in it:
                    if entry.name.startswith(TEMP_PREFIX):
                        continue
                    try:
                        if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                            continue
                        path = Path(entry.path)
                        if entry.name.endswith(".etag"):
                            parent_obj = path.with_name(entry.name[:-5])
                            if parent_obj.exists() and self._is_pinned(parent_obj):
                                continue
                            path.unlink(missing_ok=True)
                            continue
                        if self._is_pinned(path):
                            continue
                        size = int(entry.stat(follow_symlinks=False).st_size)
                        path.unlink(missing_ok=True)
                        self._etag_sidecar_path(path).unlink(missing_ok=True)
                        deleted_bytes += size
                        deleted_files += 1
                    except OSError:
                        continue
        except OSError:
            return deleted_bytes, deleted_files
        return deleted_bytes, deleted_files


def clear_object_cache(cache_dir: Path | None = None) -> tuple[int, int]:
    """Best-effort cleanup of ``<cache_dir>/objects/`` regular files."""
    cache = LocalObjectCache(max_bytes=0, cache_dir=cache_dir)
    return cache.clear()
