"""Direct-to-volume streaming multipart/form-data receiver for large ZIP dataset uploads.

Why bypass Starlette ``UploadFile``: Starlette's ``MultiPartParser`` spools uploaded files
through ``SpooledTemporaryFile`` in ``/tmp`` before route handlers run, forcing extra full-file
disk/tmpfs writes. Reading ``request.stream()`` directly into ``<datasets_dir>/.staging_<uuid>``
with ``python_multipart`` guarantees single-pass disk I/O and immediate cancellation cleanup.
"""

from __future__ import annotations

import asyncio
import codecs
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO

import python_multipart as multipart
from fastapi import Request
from python_multipart.exceptions import FormParserError
from python_multipart.multipart import parse_options_header
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from .importer import ImportCancelledError, ImportValidationError

UPLOAD_WRITE_BUFFER_BYTES = 4_194_304  # 4 MiB flush batch to minimize threadpool dispatches
MAX_FORM_FIELD_BYTES = 4096
MAX_HEADER_BYTES = 16_384


def _decode_bytes(raw: bytes, charset: str) -> str:
    """Decode header/form bytes safely using the negotiated multipart charset."""
    try:
        return raw.decode(charset, errors="replace")
    except LookupError:
        return raw.decode("latin-1", errors="replace")


@dataclass
class _StreamingMultipartState:
    """Mutable parser state scoped to a single ``stream_multipart_zip_to_staging`` call."""

    charset: str
    dst_file: BinaryIO
    partial_header_name: bytearray = field(default_factory=bytearray)
    partial_header_value: bytearray = field(default_factory=bytearray)
    header_bytes_seen: int = 0
    content_disposition: bytes = b""
    field_name: str = ""
    is_file_part: bool = False
    field_buffer: bytearray = field(default_factory=bytearray)
    file_write_buffer: bytearray = field(default_factory=bytearray)
    saw_file_part: bool = False
    original_filename: str = "dataset.zip"
    dataset_name: str | None = None
    team_id: str | None = None
    zip_bytes_written: int = 0

    def reset_part(self) -> None:
        self.partial_header_name.clear()
        self.partial_header_value.clear()
        self.header_bytes_seen = 0
        self.content_disposition = b""
        self.field_name = ""
        self.is_file_part = False
        self.field_buffer.clear()

    def on_part_begin(self) -> None:
        self.reset_part()

    def on_header_field(self, data: bytes, start: int, end: int) -> None:
        self.header_bytes_seen += end - start
        if self.header_bytes_seen > MAX_HEADER_BYTES:
            raise ImportValidationError("Multipart header exceeds maximum allowed size.")
        self.partial_header_name.extend(data[start:end])

    def on_header_value(self, data: bytes, start: int, end: int) -> None:
        self.header_bytes_seen += end - start
        if self.header_bytes_seen > MAX_HEADER_BYTES:
            raise ImportValidationError("Multipart header exceeds maximum allowed size.")
        self.partial_header_value.extend(data[start:end])

    def on_header_end(self) -> None:
        field_key = bytes(self.partial_header_name).lower()
        if field_key == b"content-disposition":
            self.content_disposition = bytes(self.partial_header_value)
        self.partial_header_name.clear()
        self.partial_header_value.clear()

    def on_headers_finished(self) -> None:
        _, options = parse_options_header(self.content_disposition)
        raw_name = options.get(b"name")
        if raw_name is None:
            raise ImportValidationError('Multipart part missing Content-Disposition "name".')
        self.field_name = _decode_bytes(raw_name, self.charset)

        if b"filename" in options:
            if self.field_name != "file":
                raise ImportValidationError(
                    f"Unexpected file field '{self.field_name}'; expected 'file'."
                )
            if self.saw_file_part:
                raise ImportValidationError("Only a single 'file' part is supported per upload.")
            self.saw_file_part = True
            self.is_file_part = True
            raw_filename = options[b"filename"]
            decoded_name = _decode_bytes(raw_filename, self.charset).strip()
            if decoded_name:
                self.original_filename = Path(decoded_name).name or "dataset.zip"
        else:
            self.is_file_part = False

    def on_part_data(self, data: bytes, start: int, end: int) -> None:
        span_len = end - start
        if span_len <= 0:
            return
        if self.is_file_part:
            self.file_write_buffer.extend(data[start:end])
            return
        if len(self.field_buffer) + span_len > MAX_FORM_FIELD_BYTES:
            raise ImportValidationError(
                f"Multipart text field '{self.field_name}' exceeds {MAX_FORM_FIELD_BYTES} bytes."
            )
        self.field_buffer.extend(data[start:end])

    def on_part_end(self) -> None:
        if not self.is_file_part:
            if self.field_name == "dataset_name":
                self.dataset_name = _decode_bytes(bytes(self.field_buffer), self.charset)
            elif self.field_name == "team_id":
                decoded_team_id = _decode_bytes(bytes(self.field_buffer), self.charset).strip()
                self.team_id = decoded_team_id or None
        self.reset_part()

    def on_end(self) -> None:
        pass

    async def flush_file_buffer(self, *, force: bool) -> None:
        if not self.file_write_buffer:
            return
        if not force and len(self.file_write_buffer) < UPLOAD_WRITE_BUFFER_BYTES:
            return
        payload = bytes(self.file_write_buffer)
        self.file_write_buffer.clear()
        await run_in_threadpool(self.dst_file.write, payload)
        self.zip_bytes_written += len(payload)


def _parse_multipart_header(content_type_header: str) -> tuple[bytes, str]:
    """Validate ``Content-Type: multipart/form-data; boundary=...`` and resolve charset."""
    content_type, params = parse_options_header(content_type_header)
    if content_type != b"multipart/form-data":
        raise ImportValidationError("Expected Content-Type 'multipart/form-data'.")

    boundary = params.get(b"boundary")
    if not boundary:
        raise ImportValidationError("Missing boundary in multipart/form-data Content-Type header.")

    raw_charset = params.get(b"charset", b"utf-8")
    charset_str = (
        raw_charset.decode("latin-1") if isinstance(raw_charset, bytes) else str(raw_charset)
    )
    try:
        resolved_charset = codecs.lookup(charset_str).name
    except LookupError:
        resolved_charset = "latin-1"

    return boundary, resolved_charset


async def stream_multipart_zip_to_staging(
    request: Request,
    zip_path: Path,
) -> tuple[str, str | None, str | None]:
    """Stream an incoming ``multipart/form-data`` ZIP directly to ``zip_path`` on disk.

    Returns ``(original_filename, dataset_name, team_id)`` while keeping RAM usage bounded to a
    4 MiB write buffer and avoiding any temporary copy in ``/tmp``.
    """
    boundary, charset = _parse_multipart_header(request.headers.get("content-type", ""))
    dst_file = await run_in_threadpool(zip_path.open, "wb")

    try:
        state = _StreamingMultipartState(charset=charset, dst_file=dst_file)
        callbacks: dict[str, Any] = {
            "on_part_begin": state.on_part_begin,
            "on_header_field": state.on_header_field,
            "on_header_value": state.on_header_value,
            "on_header_end": state.on_header_end,
            "on_headers_finished": state.on_headers_finished,
            "on_part_data": state.on_part_data,
            "on_part_end": state.on_part_end,
            "on_end": state.on_end,
        }
        parser = multipart.MultipartParser(boundary, callbacks)

        async for chunk in request.stream():
            if not chunk:
                continue
            # Slice oversized in-memory chunks (e.g. ASGI test harnesses) so flushes stay bounded.
            for offset in range(0, len(chunk), UPLOAD_WRITE_BUFFER_BYTES):
                subchunk = chunk[offset : offset + UPLOAD_WRITE_BUFFER_BYTES]
                parser.write(subchunk)
                await state.flush_file_buffer(force=False)

        parser.finalize()
        await state.flush_file_buffer(force=True)
    except (ClientDisconnect, asyncio.CancelledError) as exc:
        raise ImportCancelledError("Upload stream cancelled by client.") from exc
    except FormParserError as exc:
        raise ImportValidationError(f"Malformed multipart upload body: {exc}") from exc
    finally:
        await run_in_threadpool(dst_file.close)

    if not state.saw_file_part or state.zip_bytes_written == 0:
        raise ImportValidationError("Uploaded 'file' part is missing or empty.")

    return state.original_filename, state.dataset_name, state.team_id


@dataclass
class _StreamingHdf5MultipartState:
    """Mutable parser state for single/multi-file ``.hdf5`` direct multipart uploads."""

    charset: str
    target_dir: Path
    max_total_bytes: int
    allowed_extensions: tuple[str, ...] = (".hdf5", ".h5")
    format_label: str = "HDF5"
    partial_header_name: bytearray = field(default_factory=bytearray)
    partial_header_value: bytearray = field(default_factory=bytearray)
    header_bytes_seen: int = 0
    content_disposition: bytes = b""
    field_name: str = ""
    is_file_part: bool = False
    field_buffer: bytearray = field(default_factory=bytearray)
    file_write_buffer: bytearray = field(default_factory=bytearray)
    current_file: BinaryIO | None = None
    current_path: Path | None = None
    current_file_bytes: int = 0
    total_bytes_written: int = 0
    saved_files: list[Path] = field(default_factory=list)
    fields: dict[str, str] = field(default_factory=dict)

    def reset_part(self) -> None:
        self.partial_header_name.clear()
        self.partial_header_value.clear()
        self.header_bytes_seen = 0
        self.content_disposition = b""
        self.field_name = ""
        self.is_file_part = False
        self.field_buffer.clear()

    def on_part_begin(self) -> None:
        self.reset_part()

    def on_header_field(self, data: bytes, start: int, end: int) -> None:
        self.header_bytes_seen += end - start
        if self.header_bytes_seen > MAX_HEADER_BYTES:
            raise ImportValidationError("Multipart header exceeds maximum allowed size.")
        self.partial_header_name.extend(data[start:end])

    def on_header_value(self, data: bytes, start: int, end: int) -> None:
        self.header_bytes_seen += end - start
        if self.header_bytes_seen > MAX_HEADER_BYTES:
            raise ImportValidationError("Multipart header exceeds maximum allowed size.")
        self.partial_header_value.extend(data[start:end])

    def on_header_end(self) -> None:
        if bytes(self.partial_header_name).lower() == b"content-disposition":
            self.content_disposition = bytes(self.partial_header_value)
        self.partial_header_name.clear()
        self.partial_header_value.clear()

    def on_headers_finished(self) -> None:
        _, options = parse_options_header(self.content_disposition)
        raw_name = options.get(b"name")
        if raw_name is None:
            raise ImportValidationError('Multipart part missing Content-Disposition "name".')
        self.field_name = _decode_bytes(raw_name, self.charset)
        if b"filename" in options:
            if self.field_name not in ("files", "file"):
                raise ImportValidationError(
                    f"Unexpected file field '{self.field_name}'; expected 'files' or 'file'."
                )
            raw_filename = _decode_bytes(options[b"filename"], self.charset).strip()
            safe_name = Path(raw_filename).name
            lower_name = safe_name.lower()
            if not safe_name or not any(lower_name.endswith(ext) for ext in self.allowed_extensions):
                exts = " or ".join(self.allowed_extensions)
                raise ImportValidationError(
                    f"Unsupported {self.format_label} upload filename '{safe_name}'. Expected {exts}."
                )
            idx = len(self.saved_files)
            dst_path = self.target_dir / f"{idx:06d}_{safe_name}"
            self.target_dir.mkdir(parents=True, exist_ok=True)
            self.current_file = dst_path.open("wb")
            self.current_path = dst_path
            self.current_file_bytes = 0
            self.is_file_part = True
        else:
            self.is_file_part = False

    def on_part_data(self, data: bytes, start: int, end: int) -> None:
        span_len = end - start
        if span_len <= 0:
            return
        if self.is_file_part:
            self.file_write_buffer.extend(data[start:end])
            return
        if len(self.field_buffer) + span_len > MAX_FORM_FIELD_BYTES:
            raise ImportValidationError(
                f"Multipart text field '{self.field_name}' exceeds {MAX_FORM_FIELD_BYTES} bytes."
            )
        self.field_buffer.extend(data[start:end])

    def on_part_end(self) -> None:
        if self.is_file_part:
            if self.file_write_buffer and self.current_file is not None:
                payload = bytes(self.file_write_buffer)
                self.file_write_buffer.clear()
                self._check_size_limit(len(payload))
                self.current_file.write(payload)
                self.current_file_bytes += len(payload)
                self.total_bytes_written += len(payload)
            if self.current_file is not None:
                self.current_file.close()
                self.current_file = None
            if self.current_path is not None:
                if self.current_file_bytes == 0:
                    self.current_path.unlink(missing_ok=True)
                    raise ImportValidationError(f"Uploaded file '{self.current_path.name}' is empty.")
                self.saved_files.append(self.current_path)
                self.current_path = None
        else:
            self.fields[self.field_name] = _decode_bytes(bytes(self.field_buffer), self.charset)
        self.reset_part()

    def on_end(self) -> None:
        pass

    def _check_size_limit(self, incoming_bytes: int) -> None:
        if self.max_total_bytes > 0 and (self.total_bytes_written + incoming_bytes) > self.max_total_bytes:
            raise ImportValidationError(
                f"{self.format_label} upload exceeds maximum allowed size ({self.max_total_bytes} bytes). "
                "Use chunked browser upload, local path import, or raise ROVON_MAX_DIRECT_UPLOAD_BYTES."
            )

    async def flush_file_buffer(self, *, force: bool) -> None:
        if not self.file_write_buffer or self.current_file is None:
            return
        if not force and len(self.file_write_buffer) < UPLOAD_WRITE_BUFFER_BYTES:
            return
        payload = bytes(self.file_write_buffer)
        self.file_write_buffer.clear()
        self._check_size_limit(len(payload))
        await run_in_threadpool(self.current_file.write, payload)
        self.current_file_bytes += len(payload)
        self.total_bytes_written += len(payload)

    def close_open_file(self) -> None:
        if self.current_file is not None:
            self.current_file.close()
            self.current_file = None


async def stream_multipart_hdf5_to_staging(
    request: Request,
    target_dir: Path,
    *,
    max_total_bytes: int = 2 * 1024 * 1024 * 1024,
) -> tuple[list[Path], dict[str, str]]:
    """Stream one or more ``.hdf5``/``.h5`` multipart parts directly onto ``target_dir``."""
    return await _stream_multipart_files_to_staging(
        request,
        target_dir,
        max_total_bytes=max_total_bytes,
        allowed_extensions=(".hdf5", ".h5"),
        format_label="HDF5",
    )


async def stream_multipart_mcap_to_staging(
    request: Request,
    target_dir: Path,
    *,
    max_total_bytes: int = 2 * 1024 * 1024 * 1024,
) -> tuple[list[Path], dict[str, str]]:
    """Stream one or more ``.mcap`` multipart parts directly onto ``target_dir``."""
    return await _stream_multipart_files_to_staging(
        request,
        target_dir,
        max_total_bytes=max_total_bytes,
        allowed_extensions=(".mcap",),
        format_label="MCAP",
    )


async def _stream_multipart_files_to_staging(
    request: Request,
    target_dir: Path,
    *,
    max_total_bytes: int,
    allowed_extensions: tuple[str, ...],
    format_label: str,
) -> tuple[list[Path], dict[str, str]]:
    boundary, charset = _parse_multipart_header(request.headers.get("content-type", ""))
    state = _StreamingHdf5MultipartState(
        charset=charset,
        target_dir=target_dir,
        max_total_bytes=max_total_bytes,
        allowed_extensions=allowed_extensions,
        format_label=format_label,
    )
    callbacks: dict[str, Any] = {
        "on_part_begin": state.on_part_begin,
        "on_header_field": state.on_header_field,
        "on_header_value": state.on_header_value,
        "on_header_end": state.on_header_end,
        "on_headers_finished": state.on_headers_finished,
        "on_part_data": state.on_part_data,
        "on_part_end": state.on_part_end,
        "on_end": state.on_end,
    }
    parser = multipart.MultipartParser(boundary, callbacks)
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            for offset in range(0, len(chunk), UPLOAD_WRITE_BUFFER_BYTES):
                subchunk = chunk[offset : offset + UPLOAD_WRITE_BUFFER_BYTES]
                parser.write(subchunk)
                await state.flush_file_buffer(force=False)
        parser.finalize()
        await state.flush_file_buffer(force=True)
    except (ClientDisconnect, asyncio.CancelledError) as exc:
        raise ImportCancelledError("Upload stream cancelled by client.") from exc
    except FormParserError as exc:
        raise ImportValidationError(f"Malformed multipart upload body: {exc}") from exc
    finally:
        state.close_open_file()

    if not state.saved_files:
        exts = " or ".join(allowed_extensions)
        raise ImportValidationError(f"No {exts} files were uploaded.")
    return state.saved_files, state.fields
