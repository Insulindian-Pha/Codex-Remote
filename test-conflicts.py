# -*- coding: utf-8 -*-
"""Local-only tests of the same snapshot protocol used over Remote SSH."""
import json, os, subprocess, sys, tempfile, uuid
from pathlib import Path

script = Path('local/snapshot.py').resolve()

with tempfile.TemporaryDirectory() as home:
    root = Path(home) / 'project'
    root.mkdir()
    p, q = root / 'train.py', root / 'config.py'
    test_env = {**os.environ, 'HOME': home, 'USERPROFILE': home}

    def run(op='capture', args=(), failure=None):
        ret = subprocess.run(
            [sys.executable, '-I', '-S', str(script), json.dumps([op, args])],
            cwd=root,
            env=test_env,
            capture_output=True,
            encoding='utf-8',
            check=True,
        )
        data = json.loads(ret.stdout)
        if failure:
            assert failure in data['error'], data
        else:
            assert 'error' not in data, data
            return data['result']

    p.write_text('lr=1\nr=2\n', encoding='utf-8')
    before = run()
    p.write_text('lr=1\nr=5\n', encoding='utf-8')
    after = run()
    hover = run('hover', [before, after])
    assert hover['total'] == 1 and hover['rows'][0]['lines'][-2:] == ['-r=2', '+r=5']
    assert p.read_text(encoding='utf-8') == 'lr=1\nr=5\n'
    steps = [[after, before]]
    p.write_text('lr=3\nr=5\n', encoding='utf-8')
    plan = run('preview', steps)
    assert plan['changes'][0]['merged']
    receipt = run('commit', [plan['ticket'], [[0, 'auto']]])
    assert p.read_text(encoding='utf-8') == 'lr=3\nr=2\n'
    run('apply', [receipt['applied'][::-1]])
    assert p.read_text(encoding='utf-8') == 'lr=3\nr=5\n'
    p.write_text('lr=3\nr=8\n', encoding='utf-8')
    plan = run('preview', steps)
    row = plan['changes'][0]
    assert row['conflict'] and row['manual']
    ticket = plan['ticket']
    run('commit', [ticket, [[0, 'auto']]], '冲突')
    run('commit', [ticket, [[0, 'keep']]])
    assert p.read_text(encoding='utf-8') == 'lr=3\nr=8\n'
    uid = uuid.uuid4().hex
    files = run('draft', [ticket, 0, uid])
    assert Path(files['current']).read_bytes() == p.read_bytes()
    assert Path(files['target']).read_text(encoding='utf-8') == 'lr=1\nr=2\n'
    assert Path(files['base']).read_text(encoding='utf-8') == 'lr=1\nr=5\n'
    draft = Path(files['result'])
    draft.write_text('<<<<<<< HEAD\n', encoding='utf-8')
    run('seal', [uid], '冲突标记')
    draft.write_text('lr=3\nr=7\n', encoding='utf-8')
    key = run('seal', [uid])
    run('discard', [uid])
    assert not draft.exists()
    receipt = run('commit', [ticket, [[0, key]]])
    assert p.read_text(encoding='utf-8') == 'lr=3\nr=7\n'
    run('apply', [receipt['applied'][::-1]])
    receipt = run('commit', [ticket, [[0, 'target']]])
    assert p.read_text(encoding='utf-8') == 'lr=1\nr=2\n'
    p.write_text('manual again', encoding='utf-8')
    run('apply', [receipt['applied'][::-1]], '额外修改')
    assert p.read_text(encoding='utf-8') == 'manual again'
    p.unlink()
    absent = run()
    p.write_text('created', encoding='utf-8')
    q.write_text('other', encoding='utf-8')
    created = run()
    p.write_text('edited', encoding='utf-8')
    plan = run('preview', [[created, absent]])
    assert plan['changes'][1]['conflict'] and not plan['changes'][1]['manual']
    p.write_text('newer', encoding='utf-8')
    run('commit', [plan['ticket'], [[0, 'auto'], [1, 'target']]], '预览后')
    assert q.exists() and p.read_text(encoding='utf-8') == 'newer'
    plan = run('preview', [[absent, created]])
    assert plan['changes'][1]['conflict']
    p.write_bytes(b'\x00new')
    assert run('preview', steps)['changes'][0]['binary']
    p.write_text('lr=3\nr=5\n', encoding='utf-8')
    middle = run()
    p.write_text('lr=3\nr=5\nmore=1\n', encoding='utf-8')
    latest = run()
    plan = run('preview', [[latest, middle], [after, before]])
    run('commit', [plan['ticket'], [[0, 'auto']]])
    assert p.read_text(encoding='utf-8') == 'lr=3\nr=2\n'
    print('Conflict tests: merge, manual draft, force, undo, race, binary, creation and deletion passed')

    # Undoing the selected turn must not also discard unrelated file actions.
    p.write_text('1\n2\n3\n4', encoding='utf-8')
    q.write_text('keep', encoding='utf-8')
    four = run()
    p.write_text('1\n2\n3\n4\n5', encoding='utf-8')
    five = run()
    p.write_text('1\n2\n3\n4', encoding='utf-8')
    q.write_text('other', encoding='utf-8')
    later = run()
    pairs = run('turn', [four, five, [[five, later]]])
    assert len(pairs) == 1
    plan = run('preview', [[four, five], *pairs])
    assert next(r for r in plan['changes'] if r['path'] == p.name)['added'] > 0
    assert next(r for r in plan['changes'] if r['path'] == q.name)['unchanged']
    drift = run('preview', [[five, four], [four, five]])
    assert drift['changes'][0]['conflict']
    print('Turn replay leaves unrelated file choices intact and detects disk drift')

    # Compare the immutable endpoints, not the disk. Pick a disjoint block
    # without undoing independent edits; new and deleted files are opt-in.
    p.write_text('a=1\nb=1\nc=1\nd=1\n', encoding='utf-8')
    q.write_text('base', encoding='utf-8')
    start = run()
    p.write_text('a=2\nb=1\nc=2\nd=1\n', encoding='utf-8')
    q.unlink()
    added = root / 'added.py'
    added.write_text('new', encoding='utf-8')
    target = run()
    p.write_text('a=1\nb=1\nc=1\nd=manual\n', encoding='utf-8')
    q.write_text('base', encoding='utf-8')
    added.unlink()
    result = run('compare', [[start, []], [target, []]])
    assert [row['kind'] for row in result['rows']] == ['A', 'D', 'M']
    assert len(run('blocks', [result['keys'], 2])) == 2
    run('pick', [result['keys'], [[2, [99]]]], '选择已失效')
    plan = run('pick', [result['keys'], [[2, [0]]]])
    assert plan['count'] == 1 and plan['changes'][0]['merged']
    applied = run('commit', [plan['ticket'], [[0, 'auto']]])['applied']
    assert p.read_text(encoding='utf-8') == 'a=2\nb=1\nc=1\nd=manual\n'
    assert q.exists() and not added.exists()
    assert not run('compare', [[start, [applied]], [run(), []]])['rows']
    run('apply', [applied[::-1]])
    plan = run('pick', [result['keys'], [[0, []], [1, []]]])
    receipt = run('commit', [plan['ticket'], [[0, 'auto'], [1, 'auto']]])
    assert not q.exists() and added.read_text(encoding='utf-8') == 'new'
    run('apply', [receipt['applied'][::-1]])
    p.write_text('a=manual\nb=1\nc=1\nd=1\n', encoding='utf-8')
    plan = run('pick', [result['keys'], [[2, [0]]]])
    assert plan['changes'][0]['conflict']
    run('commit', [plan['ticket'], [[0, 'auto']]], '冲突')
    plan = run('named', [[start, []], start])
    assert plan['changes'][0]['conflict']
    assert p.read_text(encoding='utf-8').startswith('a=manual')
    p.chmod(0o444 if os.name == 'nt' else 0o700)
    try:
        mode_change = run('compare', [[start, []], [run(), []]])
        assert mode_change['rows'][0]['modeChanged']
        run('blocks', [mode_change['keys'], 0], '权限变化')
    finally:
        p.chmod(0o666 if os.name == 'nt' else 0o600)
    print('Snapshot-only comparisons, hunk picking, manual edits, add/delete, drift and permissions passed')
