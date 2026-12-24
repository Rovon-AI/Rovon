"""Local filesystem implementation of ``StorageBackend`` preserving symlink semantics."""

from __future__ import annotations

import errno
import mimetypes
import os
import shutil
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from .database import get_datasets_dir
from .database import resolve_dataset_root as _db_resolve_dataset_root
from .storage_backend import (
    MediaAccessTarget,
    ObjectStat,
    StorageBackendName,
    StorageKeyError,
    normalize_dataset_root_key,
    normalize_prefix,
    normalize_relative_key,
    validate_deletable_prefix,
)


def _count_regular_file_bytes(root_dir: Path) -> int:
    """Sum regular file sizes strictly inside ``root_dir`` without following symlinks."""
    if root_dir.is_symlink() or not root_dir.is_dir():
        return 0
    total = 0
    stack: list[Path] = [root_dir]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            total += int(entry.stat(follow_symlinks=False).st_size)
                    except OSError:
                        continue
        except OSError:
            continue
    return total


class LocalStorageBackend:
    """``StorageBackend`` backed by ``ROVON_DATASETS_DIR`` on the local filesystem."""

    def __init__(self, datasets_dir: Path | None = None) -> None:
        self._explicit_datasets_dir = datasets_dir

    @property
    def backend_name(self) -> StorageBackendName:
        return "local"

    @property
    def supports_local_scan(self) -> bool:
        return True

    @property
    def supports_local_link(self) -> bool:
        return True

    def get_base_dir(self) -> Path:
        """Resolve the active local datasets root directory."""
        return (self._explicit_datasets_dir or get_datasets_dir()).resolve()

    def normalize_dataset_root_key(self, stored_root_path: str) -> str:
        return normalize_dataset_root_key(stored_root_path, datasets_dir=self._explicit_datasets_dir)

    def resolve_dataset_root(self, stored_root_path: str) -> Path:
        """Resolve a dataset's physical root directory, preserving ``mode="link"`` symlinks."""
        return _db_resolve_dataset_root(stored_root_path, datasets_dir=self._explicit_datasets_dir)

    def _lexical_path_for_key(self, normalized_key: str) -> Path:
        base_dir = self.get_base_dir()
        candidate = Path(os.path.normpath(base_dir / normalized_key))
        if not candidate.is_relative_to(base_dir) or candidate == base_dir:
            raise StorageKeyError(f"Storage key escapes datasets directory: {normalized_key}")
        return candidate

    def _resolve_read_path(self, key: str) -> Path:
        """Resolve a key for reading, supporting symlinked dataset roots from ``mode="link"``.

        Why check ancestor symlinks carefully: for linked datasets, the dataset root entry
        (either ``<dataset_id>`` or ``<team_id>/<dataset_id>``) is a symlink pointing outside
        ``datasets_dir``. We verify the symlink entry and its parent stay inside ``datasets_dir``,
        then verify any sub-path stays inside the symlink's resolved target directory.
        """
        normalized = normalize_relative_key(key)
        base_dir = self.get_base_dir()
        parts = normalized.split("/")

        current = base_dir
        for idx, segment in enumerate(parts):
            nxt = Path(os.path.normpath(current / segment))
            if not nxt.is_relative_to(base_dir) or nxt == base_dir:
                raise StorageKeyError(f"Storage key escapes datasets directory: {key}")
            if nxt.is_symlink():
                if not nxt.parent.resolve().is_relative_to(base_dir):
                    raise StorageKeyError(f"Storage key parent escapes datasets directory: {key}")
                link_root = nxt.resolve()
                remainder = parts[idx + 1 :]
                if not remainder:
                    return link_root
                resolved_target = (link_root.joinpath(*remainder)).resolve()
                if not resolved_target.is_relative_to(link_root):
                    raise StorageKeyError(f"Storage key escapes linked dataset root: {key}")
                return resolved_target
            current = nxt

        resolved = current.resolve()
        if not resolved.is_relative_to(base_dir) or resolved == base_dir:
            raise StorageKeyError(f"Storage key escapes datasets directory: {key}")
        return resolved

    def exists(self, key: str) -> bool:
        try:
            resolved = self._resolve_read_path(key)
        except StorageKeyError:
            return False
        return resolved.exists()

    def stat(self, key: str) -> ObjectStat | None:
        resolved = self._resolve_read_path(key)
        if not resolved.is_file():
            return None
        try:
            st = resolved.stat()
        except OSError:
            return None
        guessed_ct, _ = mimetypes.guess_type(resolved.name)
        return ObjectStat(
            size=int(st.st_size),
            mtime_ns=int(st.st_mtime_ns),
            etag=f'"{st.st_mtime_ns:x}-{st.st_size:x}"',
            content_type=guessed_ct,
        )

    def read_bytes(self, key: str) -> bytes:
        resolved = self._resolve_read_path(key)
        if not resolved.is_file():
            raise FileNotFoundError(f"Storage object not found: {key}")
        return resolved.read_bytes()

    def write_bytes(self, key: str, data: bytes, *, content_type: str | None = None) -> None:
        del content_type
        normalized = normalize_relative_key(key)
        target = self._lexical_path_for_key(normalized)
        base_dir = self.get_base_dir()
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.parent.resolve().is_relative_to(base_dir):
            raise StorageKeyError(f"Storage key parent escapes datasets directory: {key}")

        fd, tmp_name = tempfile.mkstemp(dir=target.parent, prefix=".tmp_obj_")
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
            os.replace(tmp_path, target)
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise

    def list_keys(self, prefix: str) -> list[str]:
        normalized = normalize_prefix(prefix)
        base_dir = self.get_base_dir()
        if not normalized:
            root = base_dir
        else:
            root = self._resolve_read_path(normalized)
        if not root.is_dir():
            return []

        keys: list[str] = []
        stack: list[Path] = [root]
        while stack:
            current = stack.pop()
            try:
                with os.scandir(current) as it:
                    for entry in it:
                        try:
                            if entry.is_symlink():
                                continue
                            entry_path = Path(entry.path)
                            if entry.is_dir(follow_symlinks=False):
                                stack.append(entry_path)
                            elif entry.is_file(follow_symlinks=False):
                                rel_from_root = entry_path.relative_to(root).as_posix()
                                full_key = (
                                    f"{normalized}/{rel_from_root}"
                                    if normalized
                                    else rel_from_root
                                )
                                keys.append(full_key)
                        except OSError:
                            continue
            except OSError:
                continue
        keys.sort()
        return keys

    def upload_directory(self, local_dir: Path, prefix: str) -> int:
        safe_prefix = validate_deletable_prefix(prefix)
        dest = self._lexical_path_for_key(safe_prefix)
        base_dir = self.get_base_dir()
        if not local_dir.is_dir():
            raise FileNotFoundError(f"Source directory not found: {local_dir}")

        total_bytes = _count_regular_file_bytes(local_dir)
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.parent.resolve().is_relative_to(base_dir):
            raise StorageKeyError(f"Destination parent escapes datasets directory: {prefix}")

        try:
            os.replace(local_dir, dest)
        except OSError as exc:
            if exc.errno != errno.EXDEV:
                raise
            shutil.copytree(local_dir, dest, symlinks=False, dirs_exist_ok=False)
            shutil.rmtree(local_dir, ignore_errors=True)
        return total_bytes

    def upload_file(
        self,
        local_path: Path,
        key: str,
        *,
        content_type: str | None = None,
    ) -> int:
        del content_type
        if not local_path.is_file():
            raise FileNotFoundError(f"Source file not found: {local_path}")
        normalized = normalize_relative_key(key)
        dest = self._lexical_path_for_key(normalized)
        base_dir = self.get_base_dir()
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.parent.resolve().is_relative_to(base_dir):
            raise StorageKeyError(f"Destination parent escapes datasets directory: {key}")

        fd, tmp_name = tempfile.mkstemp(dir=dest.parent, prefix=".tmp_obj_")
        tmp_path = Path(tmp_name)
        try:
            os.close(fd)
            shutil.copy2(local_path, tmp_path)
            size = int(tmp_path.stat().st_size)
            os.replace(tmp_path, dest)
            return size
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise

    def delete_object(self, key: str) -> bool:
        normalized = normalize_relative_key(key)
        lexical = self._lexical_path_for_key(normalized)
        base_dir = self.get_base_dir()
        if not lexical.parent.resolve().is_relative_to(base_dir):
            raise StorageKeyError(f"Storage key parent escapes datasets directory: {key}")
        if lexical.is_symlink() or lexical.is_file():
            lexical.unlink(missing_ok=True)
            return True
        return False

    def delete_prefix(self, prefix: str) -> bool:
        """Delete a managed dataset directory or unlink a symlink without removing link targets."""
        safe_prefix = validate_deletable_prefix(prefix)
        lexical = self._lexical_path_for_key(safe_prefix)
        base_dir = self.get_base_dir()

        if lexical.parent != base_dir and lexical.parent.exists():
            if lexical.parent.is_symlink():
                return False
            if not lexical.parent.resolve().is_relative_to(base_dir):
                return False

        # Always inspect symlink before resolving so linked external directories are never deleted.
        if lexical.is_symlink():
            lexical.unlink(missing_ok=True)
            return True

        if lexical.is_dir():
            resolved = lexical.resolve()
            if resolved.is_relative_to(base_dir) and resolved != base_dir:
                shutil.rmtree(resolved, ignore_errors=True)
                return True
            return False

        if lexical.is_file():
            lexical.unlink(missing_ok=True)
            return True

        return False

    @contextmanager
    def materialize_local_path(
        self,
        key: str,
        *,
        use_cache: bool = True,
    ) -> Iterator[Path]:
        del use_cache
        resolved = self._resolve_read_path(key)
        if not resolved.is_file():
            raise FileNotFoundError(f"Storage object not found: {key}")
        yield resolved

    def resolve_media_target(
        self,
        key: str,
        *,
        content_type: str = "video/mp4",
    ) -> MediaAccessTarget:
        normalized = normalize_relative_key(key)
        resolved = self._resolve_read_path(normalized)
        if not resolved.is_file():
            raise FileNotFoundError(f"Media object not found: {normalized}")
        return MediaAccessTarget(
            mode="local",
            local_path=resolved,
            key=normalized,
            content_type=content_type,
        )
