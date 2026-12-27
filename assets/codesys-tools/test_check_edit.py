# -*- coding: utf-8 -*-
"""addrspan 位宽规则回归测试：改类型表或跨度公式前先跑本文件。"""
import os
import tempfile
import unittest
import check_edit as cp


class TestTypeWidths(unittest.TestCase):
    def test_elementary(self):
        expected = {
            'BOOL': 1, 'BIT': 1,
            'BYTE': 8, 'SINT': 8, 'USINT': 8,
            'WORD': 16, 'INT': 16, 'UINT': 16,
            'DWORD': 32, 'DINT': 32, 'UDINT': 32, 'REAL': 32,
            'LWORD': 64, 'LINT': 64, 'ULINT': 64, 'LREAL': 64,
            'TIME': 32, 'TOD': 32, 'TIME_OF_DAY': 32, 'DATE': 32, 'DT': 32, 'DATE_AND_TIME': 32,
            'LTIME': 64, 'LTOD': 64, 'LDATE': 64, 'LDT': 64,
        }
        for typ, bits in expected.items():
            self.assertEqual(cp.type_width_bits(typ), bits, typ)

    def test_strings(self):
        self.assertEqual(cp.type_width_bits('STRING'), 81 * 8)
        self.assertEqual(cp.type_width_bits('STRING[10]'), 11 * 8)
        self.assertEqual(cp.type_width_bits('STRING(10)'), 11 * 8)
        self.assertEqual(cp.type_width_bits('WSTRING'), 81 * 16)
        self.assertEqual(cp.type_width_bits('WSTRING[5]'), 6 * 16)

    def test_arrays(self):
        self.assertEqual(cp.type_width_bits('ARRAY[1..4] OF DINT'), 128)
        self.assertEqual(cp.type_width_bits('ARRAY[0..2, 1..3] OF WORD'), 9 * 16)
        self.assertEqual(cp.type_width_bits('ARRAY[0..1] OF ARRAY[0..3] OF REAL'), 8 * 32)
        self.assertEqual(cp.type_layout_bits('ARRAY[1..AxisNum] OF BOOL', {'AXISNUM': 3}), (1, 3))
        self.assertEqual(cp.type_layout_bits('ARRAY[0..MaxIndex] OF INT', {'MAXINDEX': 4}), (16, 5))
        with self.assertRaises(ValueError):
            cp.type_width_bits('ARRAY[1..N] OF INT')

    def test_unknown_type_fails_loudly(self):
        with self.assertRaises(ValueError):
            cp.type_width_bits('MY_STRUCT')
        with self.assertRaises(ValueError):
            cp.type_width_bits('POINTER TO INT')

    def test_constants(self):
        texts = {
            'GVL': ['VAR_GLOBAL CONSTANT', '\tAxisNum : UINT := 3;', '\tMaxIndex : INT := AxisNum * 2;', 'END_VAR'],
        }
        got = cp.collect_int_constants(texts)
        self.assertEqual(got['AXISNUM'], 3)
        self.assertEqual(got['MAXINDEX'], 6)


class TestAddressSpan(unittest.TestCase):
    def test_mw_dint_takes_two_words(self):
        sp1 = cp.address_span('MW', 430, None, 'DINT')
        sp2 = cp.address_span('MW', 432, None, 'DINT')
        self.assertEqual(sp1, ('M', 430 * 16, 32))
        self.assertEqual(sp2, ('M', 432 * 16, 32))
        # 430 覆盖字 430~431，432 从字 432 开始，紧邻不重叠
        self.assertLessEqual(sp1[1] + sp1[2], sp2[1])
        # 若下一个误放 431 则必然重叠
        bad = cp.address_span('MW', 431, None, 'DINT')
        self.assertLess(bad[1], sp1[1] + sp1[2])

    def test_uint_is_one_word_and_adjacent_words_do_not_overlap(self):
        a = cp.address_span('MW', 500, None, 'UINT')
        b = cp.address_span('MW', 501, None, 'UINT')
        self.assertEqual(a, ('M', 500 * 16, 16))
        self.assertEqual(b, ('M', 501 * 16, 16))
        self.assertEqual(a[1] + a[2], b[1])
        self.assertFalse(a[1] < b[1] + b[2] and b[1] < a[1] + a[2])

    def test_udint_real_lreal_and_arrays(self):
        self.assertEqual(cp.address_span('MW', 420, None, 'UDINT'), ('M', 420 * 16, 32))
        self.assertEqual(cp.address_span('MW', 0, None, 'REAL'), ('M', 0, 32))
        self.assertEqual(cp.address_span('MW', 0, None, 'LREAL'), ('M', 0, 64))
        self.assertEqual(cp.address_span('MD', 0, None, 'LREAL'), ('M', 0, 64))
        self.assertEqual(cp.address_span('MW', 0, None, 'ARRAY[1..3] OF DINT'), ('M', 0, 3 * 32))
        self.assertEqual(cp.address_span('MB', 0, None, 'ARRAY[1..3] OF BOOL'), ('M', 0, 3 * 8))
        self.assertEqual(cp.address_span('MX', 0, 0, 'ARRAY[0..3] OF BOOL'), ('M', 0, 4))

    def test_mx_bytes_and_spaces(self):
        self.assertEqual(cp.address_span('MX', 0, 0, 'BOOL'), ('M', 0, 1))
        self.assertEqual(cp.address_span('MX', 1, 2, 'BOOL'), ('M', 10, 1))
        self.assertEqual(cp.address_span('MX', 42, 1, 'BOOL'), ('M', 337, 1))
        self.assertEqual(cp.address_span('MX', 1800, 5, 'BOOL'), ('M', 14405, 1))
        # M/I/Q 是彼此独立的地址空间
        self.assertEqual(cp.address_span('QW', 0, None, 'WORD'), ('Q', 0, 16))
        self.assertEqual(cp.address_span('IX', 0, 1, 'BOOL'), ('I', 1, 1))
        with self.assertRaises(ValueError):
            cp.address_span('ZZ', 0, None, 'WORD')

    def test_leadsys_mx_number_is_byte_not_word(self):
        # 雷赛手册：MX 的编号是字节号，MW 的编号是字号（字起址按2倍字节）。
        # 用任意偶数 b 作通用代数夹具：%MXb.x和%MX(b+1).x落在字节b、b+1，属于 MW(b/2)，不是 MWb。
        b = 42
        mw = cp.address_span('MW', b, None, 'REAL')
        self.assertEqual(mw, ('M', b * 16, 32))       # 位b*16起 = 字节2b~2b+3
        for byte, bit in ((b, 0), (b, 6), (b + 1, 0), (b + 1, 2)):
            mx = cp.address_span('MX', byte, bit, 'BOOL')
            self.assertEqual(mx, ('M', byte * 8 + bit, 1))
            self.assertFalse(mx[1] < mw[1] + mw[2] and mw[1] < mx[1] + mx[2])
        # 这两个字节实际落在字号 b/2 的那个字里，而不是字 b。
        word = cp.address_span('MW', b // 2, None, 'INT')
        self.assertEqual(word, ('M', b * 8, 16))
        for byte, bit in ((b, 0), (b, 6), (b + 1, 0), (b + 1, 2)):
            mx = cp.address_span('MX', byte, bit, 'BOOL')
            self.assertTrue(word[1] <= mx[1] < word[1] + word[2])
        # 同字节的位确实包含在该字节里，说明不是“位不与别的宽度重叠”，而是编号口径不同。
        mb = cp.address_span('MB', b, None, 'BYTE')
        self.assertEqual(mb, ('M', b * 8, 8))
        mx = cp.address_span('MX', b, 1, 'BOOL')
        self.assertTrue(mb[1] <= mx[1] < mb[1] + mb[2])


class TestGenericChecks(unittest.TestCase):
    """通用性回归：变量不带工程前缀也必须能查，持久声明存在时不能静默跳过。"""

    @staticmethod
    def fake_ctx(lines, blobs=None):
        from types import SimpleNamespace
        raw = [s.encode('utf-8') for s in lines]
        recs = [(0, i, True) for i in range(len(raw))]
        parsed = (0x47, [{'cfg': [len(recs)], 'recs': recs}], b'')
        return SimpleNamespace(strings=raw, objs=[('demo.object', b'x', parsed)], blobs=blobs or {})

    def test_persistent_dummy_tombstone_is_not_live_variable(self):
        self.assertTrue(cp.is_persistent_tombstone('Dummy__GVL_HMI.OldVar'))
        self.assertFalse(cp.is_persistent_tombstone('GVL_HMI.LiveVar'))
        self.assertFalse(cp.is_persistent_tombstone('Dummy__NotAQualifiedPath'))

    def test_undefined_lhs_without_project_prefix_is_reported(self):
        lines = ['PROGRAM Demo', 'VAR', '\tcount : INT;', '\tdeclOnly : INT;', 'END_VAR',
                 'count := 1;', 'GhostTarget := 2;']
        fails, notes = [], []
        cp.check_ident_refs(self.fake_ctx(lines), fails, notes)
        self.assertTrue(any('ghosttarget' in f.lower() for f in fails), fails)
        self.assertTrue(any('declonly' in n.lower() for n in notes), notes)

    def test_persistent_decl_without_registration_is_not_skipped(self):
        lines = ['{attribute \'qualified_only\'}', 'VAR_GLOBAL PERSISTENT RETAIN',
                 '\tkeptValue : UINT;', 'END_VAR']
        fails, notes = [], []
        cp.check_persistent(self.fake_ctx(lines), fails, notes)
        self.assertTrue(any('keptvalue' in f.lower() for f in fails), fails)
        self.assertFalse(any('没有持久声明' in n for n in notes), notes)

    def test_auxiliary_cache_reorder_is_note_not_failure(self):
        import os, tempfile, zipfile
        from types import SimpleNamespace
        def make(path, names):
            with zipfile.ZipFile(path, 'w') as z:
                for n in names:
                    z.writestr(n, b'x')
        with tempfile.TemporaryDirectory() as td:
            base = os.path.join(td, 'base.project')
            cur = os.path.join(td, 'cur.project')
            common = ['__shared_data_storage_string_table__.auxiliary', '02.object', '02.meta', 'persistentvarlists.auxiliary']
            make(base, common + ['a.profile.auxiliary', 'b.precompileinfo.auxiliary'])
            make(cur, common + ['b.precompileinfo.auxiliary', 'a.profile.auxiliary'])
            blobs = {n: b'x' for n in common + ['a.profile.auxiliary', 'b.precompileinfo.auxiliary']}
            fails, notes = [], []
            cp.check_zip_format(SimpleNamespace(path=cur, baseline=base, blobs=blobs), fails, notes)
            self.assertFalse(fails, fails)
            self.assertTrue(any('辅助缓存条目顺序' in n for n in notes), notes)

    def test_object_order_change_still_fails(self):
        import os, tempfile, zipfile
        from types import SimpleNamespace
        def make(path, names):
            with zipfile.ZipFile(path, 'w') as z:
                for n in names:
                    z.writestr(n, b'x')
        with tempfile.TemporaryDirectory() as td:
            base = os.path.join(td, 'base.project')
            cur = os.path.join(td, 'cur.project')
            names = ['__shared_data_storage_string_table__.auxiliary', 'persistentvarlists.auxiliary', '01.meta', '01.object', '02.object']
            make(base, names)
            make(cur, ['__shared_data_storage_string_table__.auxiliary', 'persistentvarlists.auxiliary', '02.object', '01.meta', '01.object'])
            blobs = {n: b'x' for n in names}
            fails, notes = [], []
            cp.check_zip_format(SimpleNamespace(path=cur, baseline=base, blobs=blobs), fails, notes)
            self.assertTrue(any('对象条目' in f for f in fails), fails)

    def test_fast_counter_equality_is_reported(self):
        lines = ['PROGRAM Demo', 'IF EncoderPosition = 123 THEN', '\tLatched := TRUE;', 'END_IF']
        fails, notes = [], []
        cp.check_fast_compare(self.fake_ctx(lines), fails, notes)
        self.assertTrue(any('相等比较' in f for f in fails), fails)

    def test_fast_counter_window_and_change_detection_are_not_reported(self):
        lines = ['PROGRAM Demo', 'IF Counter.diValue >= 120 AND Counter.diValue < 127 THEN',
                 '\tArrived := TRUE;', 'END_IF', 'IF Counter.diValue <> LastSample THEN',
                 '\tLastSample := Counter.diValue;', 'END_IF']
        fails, notes = [], []
        cp.check_fast_compare(self.fake_ctx(lines), fails, notes)
        self.assertFalse(fails, fails)
        self.assertTrue(any('命中 0 处' in n for n in notes), notes)

    def test_output_named_position_set_from_stable_step_equality_is_not_reported(self):
        lines = ['PROGRAM Demo', 'IF Mode THEN', "\taxis.ib_PositionEnable := Step = 70;", 'END_IF']
        fails, notes = [], []
        cp.check_fast_compare(self.fake_ctx(lines), fails, notes)
        # axis.ib_PositionEnable 含位置语义，但比较两侧只有稳定步序号与常数，不应误报
        self.assertFalse(fails, fails)

    def test_persistent_registration_without_var_block_is_reported(self):
        lines = ["{attribute 'qualified_only'}", '\t// 生成持久变量的实例路径',
                 '\tGVL_Demo.keptValue: UINT;', 'END_VAR']
        fails, notes = [], []
        cp.check_persistent_format(self.fake_ctx(lines), fails, notes)
        self.assertTrue(any('缺变量段头' in f for f in fails), fails)
        self.assertTrue(any('变量段外' in f for f in fails), fails)

    def test_complete_persistent_registration_passes(self):
        lines = ["{attribute 'qualified_only'}", 'VAR_GLOBAL PERSISTENT RETAIN',
                 '\t// 生成持久变量的实例路径', '\tGVL_Demo.keptValue: UINT;', 'END_VAR']
        fails, notes = [], []
        cp.check_persistent_format(self.fake_ctx(lines), fails, notes)
        self.assertFalse(fails, fails)
        self.assertTrue(any('1 条登记与 1 条生成注释' in n for n in notes), notes)

    def test_persistent_registration_missing_comment_or_end_is_reported(self):
        lines = ["{attribute 'qualified_only'}", 'VAR_GLOBAL PERSISTENT RETAIN',
                 '\tGVL_Demo.keptValue: UINT;', '\tGVL_Demo.other: BOOL;']
        fails, notes = [], []
        cp.check_persistent_format(self.fake_ctx(lines), fails, notes)
        self.assertTrue(any('END_VAR 数量' in f for f in fails), fails)
        self.assertTrue(any('生成注释 0 条、段内登记 2 条' in f for f in fails), fails)

    @staticmethod
    def task_ctx(payload):
        from types import SimpleNamespace
        strings = [b'Zero', b'P1', b'P2', b'P3', b'True', b'Leadshine', b'Project Settings']
        return SimpleNamespace(strings=strings, objs=[('demo-task.object', payload, None)])

    def test_task_call_list_valid_items_and_separators_pass(self):
        # 0F 2A <配置区…> 0F 29；两项：<P1引用> 11 29 <P2引用> 11 00；配置区末值=2
        payload = bytes([0x0F, 0x2A, 0x00, 0x83, 0x01, 0x02, 0x0F, 0x29,
                         0x01, 0x11, 0x29, 0x02, 0x11, 0x00, 0x01, 0x11])
        fails, notes = [], []
        cp.check_task_calls(self.task_ctx(payload), fails, notes)
        self.assertFalse(fails, fails)
        self.assertTrue(any('分隔/结束符' in n for n in notes), notes)

    def test_task_call_list_dangling_separator_is_reported(self):
        # 从三项删掉末项时，只删了「<P3引用> 11 00」却把前一项的 29 留下：
        # <P1> 11 29 <P2> 11 29 00。计数仍是 2，旧检查会放过，但软件加载任务失败。
        payload = bytes([0x0F, 0x2A, 0x00, 0x83, 0x01, 0x02, 0x0F, 0x29,
                         0x01, 0x11, 0x29, 0x02, 0x11, 0x29, 0x00, 0x01, 0x11])
        fails, notes = [], []
        cp.check_task_calls(self.task_ctx(payload), fails, notes)
        self.assertTrue(any('悬空分隔符' in f for f in fails), fails)

    def test_task_call_list_count_mismatch_is_reported(self):
        payload = bytes([0x0F, 0x2A, 0x00, 0x83, 0x01, 0x03, 0x0F, 0x29,
                         0x01, 0x11, 0x29, 0x02, 0x11, 0x00, 0x01, 0x11])
        fails, notes = [], []
        cp.check_task_calls(self.task_ctx(payload), fails, notes)
        self.assertTrue(any('配置区末值' in f for f in fails), fails)

    def test_task_call_list_missing_terminator_is_reported(self):
        payload = bytes([0x0F, 0x2A, 0x00, 0x83, 0x01, 0x02, 0x0F, 0x29,
                         0x01, 0x11, 0x29, 0x02, 0x11, 0x01])
        fails, notes = [], []
        cp.check_task_calls(self.task_ctx(payload), fails, notes)
        self.assertTrue(any('应为分隔符 0x29 或结束符' in f for f in fails), fails)


class TestOrigFingerprintStore(unittest.TestCase):
    def setUp(self):
        self._old_mid = os.environ.get('PLCDECODE_MIDDLE_DIR')
        self.td = tempfile.mkdtemp(prefix='plc-fp-test-')
        self.addCleanup(self._cleanup)
        self.orig_dir = os.path.join(self.td, 'orig')
        os.makedirs(self.orig_dir)
        self.orig = os.path.join(self.orig_dir, 'a.project')
        with open(self.orig, 'wb') as f:
            f.write(b'v1')
        os.environ['PLCDECODE_MIDDLE_DIR'] = os.path.join(self.td, 'mid')

    def _cleanup(self):
        if self._old_mid is None:
            os.environ.pop('PLCDECODE_MIDDLE_DIR', None)
        else:
            os.environ['PLCDECODE_MIDDLE_DIR'] = self._old_mid
        import shutil
        shutil.rmtree(self.td, ignore_errors=True)

    def test_baseline_written_to_mid_dir_not_orig_dir(self):
        fails, notes = [], []
        cp.check_orig_untouched(self.orig, fails, notes)
        self.assertEqual(fails, [])
        self.assertFalse(os.path.exists(os.path.join(self.orig_dir, '.orig-fp.json')))
        self.assertEqual(os.listdir(self.orig_dir), ['a.project'])
        self.assertEqual(len(os.listdir(os.path.join(self.td, 'mid', 'orig-fp'))), 1)
        fails2, notes2 = [], []
        cp.check_orig_untouched(self.orig, fails2, notes2)
        self.assertEqual(fails2, [])
        self.assertTrue(any('原件未被改动' in n for n in notes2))
        with open(self.orig, 'wb') as f:
            f.write(b'v2')
        fails3, _ = [], []
        cp.check_orig_untouched(self.orig, fails3, [])
        self.assertTrue(any('原件已被改动' in x for x in fails3))

    def test_write_failure_reported_explicitly(self):
        blocker = os.path.join(self.td, 'blocker-file')
        with open(blocker, 'wb') as f:
            f.write(b'x')
        os.environ['PLCDECODE_MIDDLE_DIR'] = os.path.join(blocker, 'sub')
        fails, notes = [], []
        cp.check_orig_untouched(self.orig, fails, notes)
        self.assertEqual(fails, [])
        self.assertTrue(any('未核对原件是否被改动' in n for n in notes), notes)
        self.assertFalse(os.path.exists(os.path.join(self.orig_dir, '.orig-fp.json')))


if __name__ == '__main__':
    unittest.main()
