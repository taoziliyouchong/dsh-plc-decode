# -*- coding: utf-8 -*-
"""persistent_clean 的通用回归测试；不依赖任何具体工程。"""
import os
import struct
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import persistent_clean as pc
import check_edit as cp


def make_registry(fields):
    """按真实辅助段格式造最小夹具：段1字段流 + 任意的段2/3标记。"""
    seg1 = bytearray(pc._put_varint(len(fields)))
    for k, v in enumerate(fields):
        raw = v if isinstance(v, bytes) else v.encode("utf-8")
        seg1 += pc._put_varint(k) + pc._put_varint(len(raw)) + raw
    seg2 = b"\x03\x01\x02"
    seg3 = b"\x04\x05\x06\x07"
    return struct.pack("<4sIIII", b"\x02\x20\x09\x28", 0, len(seg1), len(seg2), len(seg3)) + bytes(seg1) + seg2 + seg3


class TestPersistentClean(unittest.TestCase):
    def test_tombstone_changes_only_target_paths(self):
        old = make_registry(["meta", "Ns.KeepA", "Ns.OldOne", "Ns.KeepB", "Ns.OldTwo"])
        new, changed = pc.tombstone_registry(old, ["Ns.OldOne", "Ns.OldTwo"])
        self.assertEqual(changed, ["Ns.OldOne", "Ns.OldTwo"])
        a, ma = pc.parse_registry(old)
        b, mb = pc.parse_registry(new)
        self.assertEqual(len(a), len(b))
        self.assertEqual(mb[0:4], ma[0:4])
        self.assertEqual(mb[4], ma[4])  # 段2、段3原样
        self.assertEqual(b[0], b"meta")
        self.assertEqual(b[1], b"Ns.KeepA")
        self.assertEqual(b[3], b"Ns.KeepB")
        self.assertEqual(b[2], b"Dummy__Ns.OldOne")
        self.assertEqual(b[4], b"Dummy__Ns.OldTwo")
        self.assertEqual(sum(1 for x in b if x.startswith(b"Dummy__")), 2)

    def test_missing_or_already_dummy_is_rejected(self):
        old = make_registry(["meta", "Ns.Keep", "Dummy__Ns.Gone"])
        with self.assertRaises(pc.PersistentCleanError):
            pc.tombstone_registry(old, ["Ns.Missing"])
        with self.assertRaises(pc.PersistentCleanError):
            pc.tombstone_registry(old, ["Dummy__Ns.Gone"])

    def test_declaration_line_requires_boundary(self):
        lines = ["VAR_GLOBAL PERSISTENT RETAIN", "\tFoo AT %MW1 : UINT;", "\tFooBar : UINT;", "\tOther : UINT;", "END_VAR"]
        out, removed = pc.strip_declaration_lines(lines, ["Foo", "Other"])
        self.assertEqual(removed, {"Foo", "Other"})
        self.assertIn("\tFooBar : UINT;", out)
        self.assertNotIn("\tFoo AT %MW1 : UINT;", out)

    def test_persistent_vars_pair_removal(self):
        lines = ["{attribute 'qualified_only'}", "VAR_GLOBAL PERSISTENT RETAIN", "\t// 生成持久变量的实例路径", "\tNs.Keep: UINT;", "\t// 生成持久变量的实例路径", "\tNs.OldOne: UINT;", "END_VAR"]
        out, removed = pc.strip_pv_lines(lines, ["Ns.OldOne"])
        self.assertEqual(removed, {"Ns.OldOne"})
        self.assertEqual(out.count("\t// 生成持久变量的实例路径"), 1)
        self.assertFalse(any("Ns.OldOne" in x for x in out))

    def test_checker_recognizes_tombstone_prefix(self):
        self.assertTrue(cp.is_persistent_tombstone("Dummy__Ns.OldOne"))
        self.assertFalse(cp.is_persistent_tombstone("Ns.LiveOne"))


if __name__ == "__main__":
    unittest.main()
