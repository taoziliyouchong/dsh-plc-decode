# -*- coding: utf-8 -*-
"""dvp_edit 的通用回归测试：语法门禁、rung 解析三类路径、add-rung 记录/步数/回读；不依赖具体工程。"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.dirname(HERE)
DVP_TOOLS = os.path.join(ASSETS, 'dvp-tools')
if DVP_TOOLS not in sys.path:
    sys.path.insert(0, DVP_TOOLS)
import dvp_edit as de


class TestPythonAssetsCompile(unittest.TestCase):
    def test_all_assets_python_compile(self):
        """assets/**/*.py 全部能在编译阶段通过，避免缩进错误逃过 Node/Docs 检查。"""
        count = 0
        for root, _dirs, files in os.walk(ASSETS):
            if '__pycache__' in root:
                continue
            for fn in files:
                if not fn.endswith('.py'):
                    continue
                path = os.path.join(root, fn)
                with self.subTest(path=os.path.relpath(path, ASSETS)):
                    with open(path, encoding='utf-8') as f:
                        compile(f.read(), path, 'exec')
                count += 1
        self.assertGreater(count, 0)


class TestRungSpec(unittest.TestCase):
    def test_string(self):
        items = de._parse_rung_spec('LD M1000; AND M0; LDP M1; SET Y10')
        self.assertEqual(items, [('LD', 'M1000'), ('AND', 'M0'), ('LDP', 'M1'), ('SET', 'Y10')])

    def test_dict(self):
        items = de._parse_rung_spec({
            'contacts': [{'op': 'LD', 'addr': 'M1000'}, {'op': 'AND', 'addr': 'M0'}],
            'coil': {'op': 'SET', 'addr': 'Y10'},
        })
        self.assertEqual(items, [('LD', 'M1000'), ('AND', 'M0'), ('SET', 'Y10')])

    def test_dict_rejects_non_dict_coil(self):
        with self.assertRaises(de.DvpError) as cm:
            de._parse_rung_spec({'contacts': [{'op': 'LD', 'addr': 'M1000'}], 'coil': 'SET Y10'})
        self.assertIn('coil 必须是', str(cm.exception))


class TestRungRecords(unittest.TestCase):
    def test_basic_out(self):
        r = de.build_rung_records('LD M1000; AND M0; OUT Y10')
        self.assertEqual(r['steps'], 3)
        self.assertEqual(r['cells'], 3)
        self.assertEqual(r['shown'], ['LD M1000', 'LD M0', 'OUT Y10'])
        self.assertEqual(len(r['records']), 3)

    def test_edge_and_set(self):
        r = de.build_rung_records('LD M1000; LDP M0; AND M1; SET Y10')
        self.assertEqual(r['steps'], 8)  # 1 行头 + 2 边沿 + 1 位触点 + 4 SET
        self.assertEqual(r['cells'], 5)
        self.assertEqual(r['shown'], ['LD M1000', 'LDP M0', 'AND M1', 'SET Y10'])
        self.assertEqual(r['records'][1], bytes.fromhex('b415000000'))
        self.assertEqual(r['records'][-2], de.SET_HEADER)
        self.assertEqual(r['records'][-1], bytes.fromhex('800a080000'))  # Y10 内部值 8

    def test_edge_and_rst(self):
        r = de.build_rung_records('LD M1000; ANDF X6; RST M20')
        self.assertEqual(r['steps'], 7)  # 1 行头 + 2 边沿 + 4 RST
        self.assertEqual(r['cells'], 4)
        self.assertEqual(r['shown'], ['LD M1000', 'LDF X6', 'RST M20'])
        self.assertEqual(r['records'][1], bytes.fromhex('c619060000'))
        self.assertEqual(r['records'][-2], de.RST_HEADER)
        self.assertEqual(r['records'][-1], bytes.fromhex('8005140000'))

    def test_parallel_or_explicit_error(self):
        with self.assertRaises(de.DvpError) as cm:
            de.build_rung_records('LD M0; OR M1; OUT Y0')
        self.assertIn('add-network', str(cm.exception))


if __name__ == '__main__':
    unittest.main()
