# -*- coding: utf-8 -*-
"""Cross-platform core tests for local/snapshot.py (Windows + POSIX)."""
import base64
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

script = Path('local/snapshot.py').resolve()
source = script.read_text(encoding='utf-8')


def invoke(root, env, op='capture', args=(), via_stdin=False, failure=None):
    payload = json.dumps([op, args])
    if via_stdin:
        ret = subprocess.run(
            [sys.executable, '-I', '-S', '-', payload],
            input=source,
            text=True,
            encoding='utf-8',
            cwd=root,
            env=env,
            capture_output=True,
            check=True,
        )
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


with tempfile.TemporaryDirectory() as home:
    root = Path(home) / 'workspace'
    root.mkdir()
    env = {**os.environ, 'HOME': home, 'USERPROFILE': home}

    # 1. File inclusion/exclusion rules (skipped dirs, .env, special filenames)
    (root / 'src').mkdir()
    (root / 'src' / 'app.py').write_text('print("v1")\n', encoding='utf-8')
    (root / 'Makefile').write_text('all:\n\techo ok\n', encoding='utf-8')
    (root / '.gitignore').write_text('dist/\n', encoding='utf-8')
    (root / '.env').write_text('SECRET=1\n', encoding='utf-8')
    (root / '.env.local').write_text('SECRET=2\n', encoding='utf-8')
    (root / 'image.png').write_bytes(b'\x89PNG\r\n\x1a\n')
    (root / 'node_modules').mkdir()
    (root / 'node_modules' / 'lib.js').write_text('module.exports={}\n', encoding='utf-8')
    (root / '__pycache__').mkdir()
    (root / '__pycache__' / 'app.py').write_text('# ignored\n', encoding='utf-8')

    snap_direct = invoke(root, env, 'capture', [], via_stdin=False)
    snap_stdin = invoke(root, env, 'capture', [], via_stdin=True)
    assert snap_direct == snap_stdin

    # 2. finish, stats, hover, diff, status
    (root / 'src' / 'app.py').write_text('print("v2")\nprint("more")\n', encoding='utf-8')
    (root / 'src' / 'util.js').write_text('exports.x = 1\n', encoding='utf-8')
    fin = invoke(root, env, 'finish', [snap_direct])
    paths = [c['path'] for c in fin['changes']]
    assert paths == ['src/app.py', 'src/util.js'], paths
    assert all('\\' not in p for p in paths)

    stats_rows = invoke(root, env, 'stats', [snap_direct, fin['after']])
    assert stats_rows == fin['changes']

    hover = invoke(root, env, 'hover', [snap_direct, fin['after']])
    assert hover['total'] == 2
    assert hover['rows'][0]['path'] == 'src/app.py'

    blobs = fin['changes'][0]['blobs']
    decoded = [base64.b64decode(b).decode('utf-8') for b in invoke(root, env, 'diff', blobs)]
    assert 'v1' in decoded[0] and 'v2' in decoded[1]

    st = invoke(root, env, 'status', [])
    assert st['stats']['files'] == 4 and st['size'] > 0 and Path(st['directory']).is_dir()

    # 3. selected partial restore, reverse it, then restore full baseline via undo + resolve
    receipt = invoke(root, env, 'selected', [[[fin['after'], snap_direct]], [1]])
    assert receipt['count'] == 1
    assert not (root / 'src' / 'util.js').exists()
    assert 'v2' in (root / 'src' / 'app.py').read_text(encoding='utf-8')
    invoke(root, env, 'apply', [receipt['applied'][::-1]])
    assert (root / 'src' / 'util.js').exists()

    undo_res = invoke(root, env, 'undo', [[fin['after'], snap_direct]])
    assert 'token' in undo_res
    assert invoke(root, env, 'status')['paths'] == ['src/app.py', 'src/util.js']
    invoke(root, env, 'resolve', [undo_res['token'], 'accept'])
    assert 'v1' in (root / 'src' / 'app.py').read_text(encoding='utf-8')
    assert not (root / 'src' / 'util.js').exists()

    # 4. single + compose for parallel tool operations
    base_snap = invoke(root, env, 'capture', [])
    hex_a = 'src/app.py'.encode('utf-8').hex()
    hex_b = 'src/new.py'.encode('utf-8').hex()

    pre1 = invoke(root, env, 'single', [hex_a, 0])
    (root / 'src' / 'app.py').write_text('print("op1")\n', encoding='utf-8')
    post1 = invoke(root, env, 'single', [hex_a, 0])

    pre2 = invoke(root, env, 'single', [hex_b, 0])
    (root / 'src' / 'new.py').write_text('x = 42\n', encoding='utf-8')
    post2 = invoke(root, env, 'single', [hex_b, 0])

    composed = invoke(root, env, 'compose', [base_snap, [[pre1, post1], [pre2, post2]], 0])
    assert [c['path'] for c in composed['changes']] == ['src/app.py', 'src/new.py']
    assert not composed['omitted']

    # Interleaved conflicting edits to same path are safely marked omitted
    (root / 'src' / 'app.py').write_text('print("external")\n', encoding='utf-8')
    pre3 = invoke(root, env, 'single', [hex_a, 0])
    (root / 'src' / 'app.py').write_text('print("op3")\n', encoding='utf-8')
    post3 = invoke(root, env, 'single', [hex_a, 0])
    interleaved = invoke(root, env, 'compose', [base_snap, [[pre1, post1], [pre3, post3]], 0])
    assert interleaved['omitted'] == ['src/app.py']
    assert not interleaved['changes']

    print('Core snapshot tests passed (direct + stdin, filters, diff/hover, selected, single/compose)')
