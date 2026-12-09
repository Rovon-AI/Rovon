"""Base-62 fractional indexing keys for O(1) curated episode ordering.

Why base-62 fractional indexing:
Assigning a fixed-width 8-character base-62 prefix (``62**8 ~= 2.18e14`` slots)
plus an arbitrary-length fractional suffix when inserting between adjacent keys
lets Split and Unmerge insert a new curated episode between two neighbors in O(1)
without renumbering or locking unrelated rows.
"""

from __future__ import annotations

ORDER_KEY_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
ORDER_KEY_BASE = len(ORDER_KEY_ALPHABET)
ORDER_KEY_CHAR_TO_VAL: dict[str, int] = {ch: idx for idx, ch in enumerate(ORDER_KEY_ALPHABET)}
ORDER_KEY_PREFIX_WIDTH = 8
ORDER_KEY_FIRST_INT = 1
ORDER_KEY_MAX_INT = ORDER_KEY_BASE**ORDER_KEY_PREFIX_WIDTH - 1


def validate_order_key(key: str) -> None:
    """Validate canonical base-62 fractional order key format."""
    if not isinstance(key, str) or len(key) < ORDER_KEY_PREFIX_WIDTH:
        raise ValueError(
            f"Order key must be at least {ORDER_KEY_PREFIX_WIDTH} characters, got {key!r}."
        )
    for ch in key:
        if ch not in ORDER_KEY_CHAR_TO_VAL:
            raise ValueError(f"Order key contains invalid character {ch!r} in {key!r}.")
    if len(key) > ORDER_KEY_PREFIX_WIDTH and key[-1] == ORDER_KEY_ALPHABET[0]:
        raise ValueError(f"Fractional order key suffix must not end with '0': {key!r}.")


def _encode_prefix(value: int) -> str:
    """Encode a non-negative integer into a fixed-width base-62 ASCII-sortable string."""
    if value < 0 or value > ORDER_KEY_MAX_INT:
        raise ValueError(f"Order key prefix integer {value} out of range [0, {ORDER_KEY_MAX_INT}].")
    chars = [ORDER_KEY_ALPHABET[0]] * ORDER_KEY_PREFIX_WIDTH
    remaining = value
    for idx in range(ORDER_KEY_PREFIX_WIDTH - 1, -1, -1):
        remaining, rem = divmod(remaining, ORDER_KEY_BASE)
        chars[idx] = ORDER_KEY_ALPHABET[rem]
    return "".join(chars)


def _decode_prefix(key: str) -> int:
    """Decode the fixed-width 8-character base-62 prefix of a validated order key."""
    value = 0
    for ch in key[:ORDER_KEY_PREFIX_WIDTH]:
        value = value * ORDER_KEY_BASE + ORDER_KEY_CHAR_TO_VAL[ch]
    return value


def generate_initial_keys(count: int, start_index: int = 0) -> list[str]:
    """Generate ``count`` strictly increasing fixed-width order keys starting at ``start_index``."""
    if count < 0 or start_index < 0:
        raise ValueError(f"count ({count}) and start_index ({start_index}) must be non-negative.")
    return [_encode_prefix(ORDER_KEY_FIRST_INT + start_index + i) for i in range(count)]


def _suffix_after(suffix: str) -> str:
    """Return a canonical fractional suffix strictly greater than ``suffix``."""
    for idx in range(len(suffix) - 1, -1, -1):
        val = ORDER_KEY_CHAR_TO_VAL[suffix[idx]]
        if val < ORDER_KEY_BASE - 1:
            mid = (val + ORDER_KEY_BASE) // 2
            candidate = suffix[:idx] + ORDER_KEY_ALPHABET[mid]
            if candidate[-1] != ORDER_KEY_ALPHABET[0]:
                return candidate
    mid_char = ORDER_KEY_ALPHABET[ORDER_KEY_BASE // 2]
    return f"{suffix}{mid_char}"


def key_after(prev_key: str | None) -> str:
    """Return an order key strictly greater than ``prev_key``."""
    if prev_key is None:
        return _encode_prefix(ORDER_KEY_FIRST_INT)

    validate_order_key(prev_key)
    prefix_val = _decode_prefix(prev_key)
    if prefix_val < ORDER_KEY_MAX_INT:
        return _encode_prefix(prefix_val + 1)

    return f"{prev_key[:ORDER_KEY_PREFIX_WIDTH]}{_suffix_after(prev_key[ORDER_KEY_PREFIX_WIDTH:])}"


def key_before(next_key: str | None) -> str:
    """Return an order key strictly less than ``next_key``."""
    if next_key is None:
        return _encode_prefix(ORDER_KEY_FIRST_INT)

    validate_order_key(next_key)
    prefix_val = _decode_prefix(next_key)
    if prefix_val > ORDER_KEY_FIRST_INT:
        return _encode_prefix(prefix_val - 1)

    return key_between(_encode_prefix(0), next_key)


def _pad_min_width(candidate: str) -> str:
    """Right-pad a fixed-prefix candidate with '0' when shorter than ``ORDER_KEY_PREFIX_WIDTH``."""
    if len(candidate) < ORDER_KEY_PREFIX_WIDTH:
        return candidate.ljust(ORDER_KEY_PREFIX_WIDTH, ORDER_KEY_ALPHABET[0])
    return candidate


def key_between(left: str | None, right: str | None) -> str:
    """Compute a canonical base-62 order key strictly between ``left`` and ``right``."""
    if left is None:
        return key_before(right)
    if right is None:
        return key_after(left)

    validate_order_key(left)
    validate_order_key(right)
    if left >= right:
        raise ValueError(f"Expected left < right for order keys, got {left!r} >= {right!r}.")

    max_len = max(len(left), len(right))
    i = 0
    while i < max_len:
        da = ORDER_KEY_CHAR_TO_VAL[left[i]] if i < len(left) else 0
        db = ORDER_KEY_CHAR_TO_VAL[right[i]] if i < len(right) else 0
        if da != db:
            break
        i += 1

    if db - da >= 2:
        mid = (da + db) // 2
        return _pad_min_width(f"{right[:i]}{ORDER_KEY_ALPHABET[mid]}")

    # db - da == 1: copy left prefix through da, consume trailing 'z's, then bisect above d.
    prefix_base = left[:i].ljust(i, ORDER_KEY_ALPHABET[0])
    chars = [prefix_base, ORDER_KEY_ALPHABET[da]]
    j = i + 1
    while True:
        d = ORDER_KEY_CHAR_TO_VAL[left[j]] if j < len(left) else 0
        if d < ORDER_KEY_BASE - 1:
            mid = (d + ORDER_KEY_BASE) // 2
            chars.append(ORDER_KEY_ALPHABET[mid])
            break
        chars.append(ORDER_KEY_ALPHABET[ORDER_KEY_BASE - 1])
        j += 1

    return _pad_min_width("".join(chars))
