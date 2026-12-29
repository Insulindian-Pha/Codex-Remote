# -*- coding: utf-8 -*-
"""Comprehensive Windows-specific test suite for local/snapshot.py and build.py."""
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import uuid
import zipfile

script = Path('local/snapshot.py').resolve()
source = script.read_text(encoding='utf-8')


def run_snapshot(root, env, op='capture', args=(), via_stdin=False, failure=None, crash=False):
    payload = json.dumps([op, args])
    if via_stdin or crash:
        code = source
        if crash:
            code = code.replace(
                '            install(p, new[p])',
                '            install(p, new[p])\n            os._exit(71)',
            )
        ret = subprocess.run(
            [sys.executable, '-I', '-S', '-', payload],
            input=code,
            text=True,
            encoding='utf-8',
            cwd=root,
            env=env,
            capture_output=True,
        )
        if crash:
            assert ret.returncode == 71, ret
            return None
        ret.check_returncode()
    else:
        ret = subprocess.run(
            [sys.executable, '-I', '-S', str(script), payload],
            cwd=root,
            env=env,
            capture_output=True,
            encoding='utf-8',
            check=True,
        )
    data = json.loads(ret.stdout)
    if failure:
        assert failure in data['error'], data
        return data['error']
    assert 'error' not in data, data
    return data['result']


def test_direct_and_stdin_parity_and_nested_posix_paths():
    with tempfile.TemporaryDirectory() as home:
        root = Path(home) / 'proj'
        root.mkdir()
        env = {**os.environ, 'HOME': home, 'USERPROFILE': home}
        store = Path(home) / '.codex-remote-checkpoints' / hashlib.sha256(os.fsencode(root)).hexdigest()

        nested = root / 'a' / 'b' / 'c' / 'mod.py'
        nested.parent.mkdir(parents=True)
        nested.write_bytes(b'line1\r\nline2\r\n')
        (root / 'src').mkdir()
        (root / 'src' / 'util.js').write_bytes(b'const x = 1;\n')

        k_direct = run_snapshot(root, env, 'capture', [], via_stdin=False)
        k_stdin = run_snapshot(root, env, 'capture', [], via_stdin=True)
        assert k_direct == k_stdin

        # Inspect raw manifest JSON directly in store: every key MUST use forward slashes.
        raw_manifest = json.loads((store / k_direct).read_bytes().decode('utf-8'))
        assert raw_manifest['format'] == 2
        assert sorted(raw_manifest['files'].keys()) == ['a/b/c/mod.py', 'src/util.js']
        assert all('\\' not in k for k in raw_manifest['files'])

        # Modify nested file and verify CRLF bytes are preserved verbatim (O_BINARY check).
        nested.write_bytes(b'line1\r\nline2_changed\r\n')
        fin = run_snapshot(root, env, 'finish', [k_direct], via_stdin=False)
        assert [row['path'] for row in fin['changes']] == ['a/b/c/mod.py']
        blobs = run_snapshot(root, env, 'diff', fin['changes'][0]['blobs'])
        assert base64.b64decode(blobs[0]) == b'line1\r\nline2\r\n'
        assert base64.b64decode(blobs[1]) == b'line1\r\nline2_changed\r\n'

        # Restore and confirm exact CRLF bytes return intact.
        run_snapshot(root, env, 'apply', [[fin['after'], k_direct]])
        assert nested.read_bytes() == b'line1\r\nline2\r\n'
    print('[PASS] direct/stdin invocation parity, O_BINARY CRLF preservation, POSIX "/" paths in manifests')


def test_unicode_chinese_paths_and_content():
    with tempfile.TemporaryDirectory() as home:
        root = Path(home) / '中文项目_测试'
        root.mkdir()
        env = {**os.environ, 'HOME': home, 'USERPROFILE': home}

        cn_file = root / '模块目录' / '子包' / '配置_核心.py'
        cn_file.parent.mkdir(parents=True)
        v1_text = '# 中文注释\n名称 = "测试节点"\n数值 = 1\n'
        v2_text = '# 中文注释\n名称 = "测试节点"\n数值 = 2\n'
        cn_file.write_bytes(v1_text.encode('utf-8'))

        doc_file = root / '文档' / '说明.md'
        doc_file.parent.mkdir(parents=True)
        doc_file.write_text('# 标题 🚀\r\n第一行\r\n', encoding='utf-8', newline='')

        k1 = run_snapshot(root, env, 'capture', [], via_stdin=False)
        cn_file.write_bytes(v2_text.encode('utf-8'))
        fin = run_snapshot(root, env, 'finish', [k1], via_stdin=True)
        expected_rel = '模块目录/子包/配置_核心.py'
        assert fin['changes'][0]['path'] == expected_rel
        assert '\\' not in fin['changes'][0]['path']

        # Test hover and single/compose with UTF-8 hex-encoded Chinese path
        hover = run_snapshot(root, env, 'hover', [k1, fin['after']])
        assert hover['rows'][0]['path'] == expected_rel
        assert '+数值 = 2' in hover['rows'][0]['lines']

        hex_path = expected_rel.encode('utf-8').hex()
        pre = run_snapshot(root, env, 'single', [hex_path, 0])
        cn_file.write_bytes('# 中文注释\n名称 = "测试节点"\n数值 = 3\n'.encode('utf-8'))
        post = run_snapshot(root, env, 'single', [hex_path, 0])
        comp = run_snapshot(root, env, 'compose', [fin['after'], [[pre, post]], 0])
        assert comp['changes'][0]['path'] == expected_rel

        # Restore back to k1 and verify exact UTF-8 bytes
        run_snapshot(root, env, 'apply', [[comp['after'], fin['after']], [fin['after'], k1]])
        assert cn_file.read_bytes() == v1_text.encode('utf-8')
        assert doc_file.read_text(encoding='utf-8') == '# 标题 🚀\n第一行\n'
    print('[PASS] Chinese/Unicode paths & contents across capture/finish/hover/single/compose/apply')


def test_readonly_draft_lifecycle_and_atomic_replace():
    with tempfile.TemporaryDirectory() as home:
        root = Path(home) / 'proj'
        root.mkdir()
        env = {**os.environ, 'HOME': home, 'USERPROFILE': home}

        f = root / 'pkg' / 'engine.py'
        f.parent.mkdir()
        f.write_bytes(b'a = 1\r\nb = 2\r\nc = 3\r\n')
        k1 = run_snapshot(root, env)
        f.write_bytes(b'a = 1\r\nb = 20\r\nc = 3\r\n')
        k2 = run_snapshot(root, env)

        # Create conflicting edit on line 2
        f.write_bytes(b'a = 1\r\nb = 99\r\nc = 3\r\n')
        plan = run_snapshot(root, env, 'preview', [[k2, k1]])
        assert plan['changes'][0]['conflict'] and plan['changes'][0]['manual']
        assert plan['changes'][0]['path'] == 'pkg/engine.py'

        uid = uuid.uuid4().hex
        names = run_snapshot(root, env, 'draft', [plan['ticket'], 0, uid])
        for label in ('base', 'current', 'target', 'result'):
            p = Path(names[label])
            assert p.is_absolute() and p.is_file(), (label, names[label])
            if label != 'result':
                assert not (p.stat().st_mode & stat.S_IWRITE), f'{label} should be read-only'
            else:
                assert bool(p.stat().st_mode & stat.S_IWRITE), 'result should be writable'

        # Seal valid merged result and discard (must remove read-only 0o400 files cleanly on Windows!)
        Path(names['result']).write_bytes(b'a = 1\r\nb = 25\r\nc = 3\r\n')
        sealed = run_snapshot(root, env, 'seal', [uid])
        assert run_snapshot(root, env, 'discard', [uid]) is True
        draft_dir = Path(names['result']).parent
        assert not draft_dir.exists(), 'merge draft dir should be completely removed'

        # Make target workspace file read-only, then overwrite via commit (tests Win32 atomic replace on RO dest)
        f.chmod(0o444)
        try:
            plan_ro = run_snapshot(root, env, 'preview', [[k2, k1]])
            run_snapshot(root, env, 'commit', [plan_ro['ticket'], [[0, sealed]]])
            assert f.read_bytes() == b'a = 1\r\nb = 25\r\nc = 3\r\n'
        finally:
            f.chmod(0o666)

        # Suffixless file (Makefile) manual draft + seal + discard
        mk = root / 'Makefile'
        mk.write_text('build:\n\techo v1\n', encoding='utf-8')
        m1 = run_snapshot(root, env)
        mk.write_text('build:\n\techo v2\n', encoding='utf-8')
        m2 = run_snapshot(root, env)
        mk.write_text('build:\n\techo local\n', encoding='utf-8')
        mplan = run_snapshot(root, env, 'preview', [[m2, m1]])
        uid2 = uuid.uuid4().hex
        mnames = run_snapshot(root, env, 'draft', [mplan['ticket'], 0, uid2])
        Path(mnames['result']).write_text('build:\n\techo merged\n', encoding='utf-8')
        mkey = run_snapshot(root, env, 'seal', [uid2])
        assert run_snapshot(root, env, 'discard', [uid2]) is True
        run_snapshot(root, env, 'commit', [mplan['ticket'], [[0, mkey]]])
        assert mk.read_text(encoding='utf-8') == 'build:\n\techo merged\n'

        # Delete a read-only workspace file via restore
        ro = root / 'temp.py'
        ro.write_text('ephemeral\n', encoding='utf-8')
        ro.chmod(0o444)
        with_ro = run_snapshot(root, env)
        run_snapshot(root, env, 'apply', [[with_ro, m2]])
        assert not ro.exists()
    print('[PASS] read-only 0o400 draft lifecycle, suffixless Makefile merge, atomic replace & delete on RO files')


def test_concurrent_lock_contention():
    with tempfile.TemporaryDirectory() as home:
        root = Path(home) / 'proj'
        root.mkdir()
        env = {**os.environ, 'HOME': home, 'USERPROFILE': home}
        store = Path(home) / '.codex-remote-checkpoints' / hashlib.sha256(os.fsencode(root)).hexdigest()

        for i in range(15):
            (root / f'mod_{i}.py').write_text(f'VAL = {i}\n' * 20, encoding='utf-8')

        # First capture to initialize store
        baseline = run_snapshot(root, env, 'capture', [True])

        # Launch 8 concurrent snapshot processes contending on the same store lock
        def worker(idx):
            if idx % 3 == 0:
                return run_snapshot(root, env, 'capture', [True])
            elif idx % 3 == 1:
                return run_snapshot(root, env, 'finish', [baseline, True])
            else:
                return run_snapshot(root, env, 'status', [])

        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(worker, range(16)))

        assert len(results) == 16
        for idx, res in enumerate(results):
            if idx % 3 == 0:
                assert res == baseline
            elif idx % 3 == 1:
                assert res['after'] == baseline and not res['changes']
            else:
                assert res['stats']['files'] == 15

        # Ensure no leftover temp files in store
        leftovers = [p.name for p in store.iterdir() if p.name.startswith('tmp')]
        assert not leftovers, leftovers
    print('[PASS] 16 concurrent processes (8 parallel workers) serialized cleanly via msvcrt lock')


def test_three_way_merge_hunk_pick_and_crash_recovery():
    with tempfile.TemporaryDirectory() as home:
        root = Path(home) / 'proj'
        root.mkdir()
        env = {**os.environ, 'HOME': home, 'USERPROFILE': home}

        f1 = root / 'sub' / 'alpha.py'
        f2 = root / 'sub' / 'beta.py'
        f1.parent.mkdir()
        f1.write_bytes(b'a = 1\r\nb = 1\r\nc = 1\r\nd = 1\r\n')
        f2.write_bytes(b'x = 1\r\n')
        k1 = run_snapshot(root, env)

        f1.write_bytes(b'a = 2\r\nb = 1\r\nc = 2\r\nd = 1\r\n')
        f2.write_bytes(b'x = 2\r\n')
        k2 = run_snapshot(root, env)

        # Disjoint local edit on line 4 -> cherry-pick hunk 0 only
        f1.write_bytes(b'a = 1\r\nb = 1\r\nc = 1\r\nd = 99\r\n')
        cmp_res = run_snapshot(root, env, 'compare', [[k1, []], [k2, []]])
        assert [r['path'] for r in cmp_res['rows']] == ['sub/alpha.py', 'sub/beta.py']
        blks = run_snapshot(root, env, 'blocks', [cmp_res['keys'], 0])
        assert len(blks) == 2
        plan = run_snapshot(root, env, 'pick', [cmp_res['keys'], [[0, [0]]]])
        assert plan['changes'][0]['merged']
        run_snapshot(root, env, 'commit', [plan['ticket'], [[0, 'auto']]])
        assert f1.read_bytes() == b'a = 2\r\nb = 1\r\nc = 1\r\nd = 99\r\n'

        # Crash recovery from pending.json with nested paths
        f1.write_bytes(b'a = 1\r\nb = 1\r\nc = 1\r\nd = 1\r\n')
        f2.write_bytes(b'x = 1\r\n')
        plan2 = run_snapshot(root, env, 'preview', [[k1, k2]])
        begin_args = [plan2['ticket'], [[0, 'auto'], [1, 'auto']]]
        run_snapshot(root, env, 'begin', begin_args, crash=True)

        # Lock must NOT be stuck after crash; status must show POSIX paths & token
        st = run_snapshot(root, env, 'status')
        assert st['paths'] == ['sub/alpha.py', 'sub/beta.py']
        assert all('\\' not in p for p in st['paths'])
        run_snapshot(root, env, 'capture', [], failure='管理检查点')

        # Rollback restores exact preimage
        run_snapshot(root, env, 'resolve', [st['token'], 'rollback'])
        assert f1.read_bytes() == b'a = 1\r\nb = 1\r\nc = 1\r\nd = 1\r\n'
        assert f2.read_bytes() == b'x = 1\r\n'

        # Second crash + complete finishes recovery
        run_snapshot(root, env, 'begin', begin_args, crash=True)
        tok2 = run_snapshot(root, env, 'status')['token']
        run_snapshot(root, env, 'resolve', [tok2, 'complete'])
        assert f1.read_bytes() == b'a = 2\r\nb = 1\r\nc = 2\r\nd = 1\r\n'
        assert f2.read_bytes() == b'x = 2\r\n'
        assert 'token' not in run_snapshot(root, env, 'status')
    print('[PASS] 3-way merge, hunk cherry-pick with CRLF, crash recovery from pending.json & lock release')


def test_windows_junction_and_hardlink_skip():
    if os.name != 'nt':
        print('[SKIP] NTFS junction test only runs on Windows')
        return
    with tempfile.TemporaryDirectory() as home:
        root = Path(home) / 'proj'
        root.mkdir()
        outside = Path(home) / 'outside'
        outside.mkdir()
        (outside / 'secret.py').write_text('do_not_capture = True\n', encoding='utf-8')
        env = {**os.environ, 'HOME': home, 'USERPROFILE': home}
        store = Path(home) / '.codex-remote-checkpoints' / hashlib.sha256(os.fsencode(root)).hexdigest()

        (root / 'keep.py').write_text('ok = 1\n', encoding='utf-8')
        (root / 'hl.py').write_text('shared = 1\n', encoding='utf-8')
        os.link(root / 'hl.py', root / 'hl2.py')

        junction = root / 'linked_sub'
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(junction), str(outside)], capture_output=True, check=True)
        try:
            key = run_snapshot(root, env)
            raw = json.loads((store / key).read_bytes().decode('utf-8'))
            assert list(raw['files'].keys()) == ['keep.py']
            assert raw['skipped'].get('linked_sub') == '链接目录'
            assert 'hl.py' in raw['skipped'] and 'hl2.py' in raw['skipped']
        finally:
            junction.rmdir()
    print('[PASS] NTFS directory junctions and hardlinks safely skipped')


def test_build_vsix_packaging():
    repo = Path(__file__).resolve().parent
    ret = subprocess.run([sys.executable, str(repo / 'build.py')], cwd=repo, capture_output=True, encoding='utf-8', check=True)
    lines = [line.strip() for line in ret.stdout.splitlines() if line.strip()]
    assert len(lines) == 3, lines
    vsix_path, src_path, sha_path = [repo / line for line in lines]
    assert vsix_path.is_file() and src_path.is_file() and sha_path.is_file()

    with zipfile.ZipFile(vsix_path) as z:
        names = z.namelist()
        assert all('\\' not in n for n in names)
        assert 'extension/package.json' in names
        assert 'extension/snapshot.py' in names
        assert not any('__pycache__' in n or n.endswith('.pyc') for n in names)
        assert not any(n.startswith(('worker/', 'extension/worker/')) for n in names)

    with zipfile.ZipFile(src_path) as z:
        assert all('\\' not in n for n in z.namelist())

    # Verify sha256 file uses LF and matches actual file digests
    sha_raw = sha_path.read_bytes()
    assert b'\r\n' not in sha_raw, 'sha256 manifest should use LF line endings'
    for row in sha_raw.decode('utf-8').splitlines():
        expected_hex, filename = row.split('  ', 1)
        actual_hex = hashlib.sha256((repo / 'dist' / filename).read_bytes()).hexdigest()
        assert expected_hex == actual_hex, (filename, expected_hex, actual_hex)
    print('[PASS] build.py VSIX/source/sha256 deterministic packaging verified')


if __name__ == '__main__':
    test_direct_and_stdin_parity_and_nested_posix_paths()
    test_unicode_chinese_paths_and_content()
    test_readonly_draft_lifecycle_and_atomic_replace()
    test_concurrent_lock_contention()
    test_three_way_merge_hunk_pick_and_crash_recovery()
    test_windows_junction_and_hardlink_skip()
    test_build_vsix_packaging()
    print('ALL WINDOWS SNAPSHOT & BUILD TESTS PASSED')
