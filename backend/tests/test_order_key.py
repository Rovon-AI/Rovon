"""Unit tests for base-62 fractional indexing keys in ``ticklab_server.order_key``."""

from __future__ import annotations

import unittest

from ticklab_server.order_key import (
    ORDER_KEY_ALPHABET,
    ORDER_KEY_PREFIX_WIDTH,
    generate_initial_keys,
    key_after,
    key_before,
    key_between,
    validate_order_key,
)


class TestOrderKey(unittest.TestCase):
    def test_generate_initial_keys_monotonic_and_valid(self) -> None:
        keys = generate_initial_keys(5000)
        self.assertEqual(len(keys), 5000)
        for idx, key in enumerate(keys):
            validate_order_key(key)
            self.assertEqual(len(key), ORDER_KEY_PREFIX_WIDTH)
            if idx > 0:
                self.assertLess(keys[idx - 1], key)

    def test_key_after_and_key_before_cross_base62_boundaries(self) -> None:
        self.assertEqual(key_after(None), "00000001")
        self.assertEqual(key_before(None), "00000001")

        rollover_prev = "0000000z"
        rollover_next = key_after(rollover_prev)
        self.assertEqual(rollover_next, "00000010")
        self.assertLess(rollover_prev, rollover_next)
        self.assertEqual(key_before(rollover_next), rollover_prev)

        below_one = key_before("00000001")
        validate_order_key(below_one)
        self.assertLess("00000000", below_one)
        self.assertLess(below_one, "00000001")

        max_prefix = ORDER_KEY_ALPHABET[-1] * ORDER_KEY_PREFIX_WIDTH
        after_max = key_after(max_prefix)
        validate_order_key(after_max)
        self.assertLess(max_prefix, after_max)
        after_max_2 = key_after(after_max)
        validate_order_key(after_max_2)
        self.assertLess(after_max, after_max_2)

    def test_key_between_edge_cases(self) -> None:
        pairs = [
            ("00000001", "00000002"),
            ("0000000z", "00000010"),
            ("00000001", "00000021"),
            ("00000001", "000000011"),
            ("00000001", "000000010V"),
            ("00000001", "0000000101"),
            ("00000001z", "00000002"),
        ]
        for left, right in pairs:
            mid = key_between(left, right)
            validate_order_key(mid)
            self.assertLess(left, mid, f"Expected {left!r} < {mid!r}")
            self.assertLess(mid, right, f"Expected {mid!r} < {right!r}")

    def test_invalid_inputs_raise_value_error(self) -> None:
        with self.assertRaises(ValueError):
            validate_order_key("short")
        with self.assertRaises(ValueError):
            validate_order_key("000000010")
        with self.assertRaises(ValueError):
            validate_order_key("0000000!")
        with self.assertRaises(ValueError):
            key_between("00000002", "00000002")
        with self.assertRaises(ValueError):
            key_between("00000003", "00000002")

    def test_stress_2000_consecutive_splits_left_right_and_alternating(self) -> None:
        # Always split right half -> repeatedly approach right bound.
        left = "00000001"
        right = "00000002"
        for _ in range(2000):
            mid = key_between(left, right)
            validate_order_key(mid)
            self.assertLess(left, mid)
            self.assertLess(mid, right)
            left = mid

        # Always split left half -> repeatedly approach left bound.
        left = "00000001"
        right = "00000002"
        for _ in range(2000):
            mid = key_between(left, right)
            validate_order_key(mid)
            self.assertLess(left, mid)
            self.assertLess(mid, right)
            right = mid

        # Alternating splits.
        left = "00000001"
        right = "00000002"
        for idx in range(2000):
            mid = key_between(left, right)
            validate_order_key(mid)
            self.assertLess(left, mid)
            self.assertLess(mid, right)
            if idx % 2 == 0:
                left = mid
            else:
                right = mid


if __name__ == "__main__":
    unittest.main()
