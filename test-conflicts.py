"""Local-only tests of the same snapshot protocol used over Remote SSH."""
import json, os, subprocess, tempfile, uuid
from pathlib import Path

script = Path('local/snapshot.py').resolve()

with tempfile.TemporaryDirectory() as home:
    root = Path(home) / 'project'
    root.mkdir()
    p, q = root/'train.py', root/'config.py'
    def run(op='capture',args=(),failure=None):
        ret = subprocess.run(['/usr/bin/python3','-I','-S',str(script),json.dumps([op,args])],
                             cwd=root,env={**os.environ,'HOME':home},capture_output=True,check=True)
        data = json.loads(ret.stdout)
        if failure:
            assert failure in data['error'], data
        else:
            assert 'error' not in data, data
            return data['result']

    p.write_text('lr=1\nr=2\n')
    before = run()
    p.write_text('lr=1\nr=5\n')
    after = run()
    hover = run('hover',[before,after])
    assert hover['total'] == 1 and hover['rows'][0]['lines'][-2:] == ['-r=2','+r=5']
    assert p.read_text() == 'lr=1\nr=5\n'
    steps = [[after,before]]
    p.write_text('lr=3\nr=5\n')
    plan = run('preview',steps)
    assert plan['changes'][0]['merged']
    receipt = run('commit',[plan['ticket'],[[0,'auto']]])
    assert p.read_text() == 'lr=3\nr=2\n'
    run('apply',[receipt['applied'][::-1]])
    assert p.read_text() == 'lr=3\nr=5\n'
    p.write_text('lr=3\nr=8\n')
    plan = run('preview',steps)
    row = plan['changes'][0]
    assert row['conflict'] and row['manual']
    ticket = plan['ticket']
    run('commit',[ticket,[[0,'auto']]],'冲突')
    run('commit',[ticket,[[0,'keep']]])
    assert p.read_text() == 'lr=3\nr=8\n'
    uid = uuid.uuid4().hex
    files = run('draft',[ticket,0,uid])
    assert Path(files['current']).read_bytes() == p.read_bytes()
    assert Path(files['target']).read_text() == 'lr=1\nr=2\n'
    assert Path(files['base']).read_text() == 'lr=1\nr=5\n'
    draft = Path(files['result'])
    draft.write_text('<<<<<<< HEAD\n')
    run('seal',[uid],'冲突标记')
    draft.write_text('lr=3\nr=7\n')
    key = run('seal',[uid])
    run('discard',[uid])
    assert not draft.exists()
    receipt = run('commit',[ticket,[[0,key]]])
    assert p.read_text() == 'lr=3\nr=7\n'
    run('apply',[receipt['applied'][::-1]])
    receipt = run('commit',[ticket,[[0,'target']]])
    assert p.read_text() == 'lr=1\nr=2\n'
    p.write_text('manual again')
    run('apply',[receipt['applied'][::-1]],'额外修改')
    assert p.read_text() == 'manual again'
    p.unlink()
    absent = run()
    p.write_text('created')
    q.write_text('other')
    created = run()
    p.write_text('edited')
    plan = run('preview',[[created,absent]])
    assert plan['changes'][1]['conflict'] and not plan['changes'][1]['manual']
    p.write_text('newer')
    run('commit',[plan['ticket'],[[0,'auto'],[1,'target']]],'预览后')
    assert q.exists() and p.read_text() == 'newer'
    plan = run('preview',[[absent,created]])
    assert plan['changes'][1]['conflict']
    p.write_bytes(b'\x00new')
    assert run('preview',steps)['changes'][0]['binary']
    p.write_text('lr=3\nr=5\n')
    middle = run()
    p.write_text('lr=3\nr=5\nmore=1\n')
    latest = run()
    plan = run('preview',[[latest,middle],[after,before]])
    run('commit',[plan['ticket'],[[0,'auto']]])
    assert p.read_text() == 'lr=3\nr=2\n'
    print('Conflict tests: merge, manual draft, force, undo, race, binary, creation and deletion passed')

    # Undoing the selected turn must not also discard unrelated file actions.
    p.write_text('1\n2\n3\n4')
    q.write_text('keep')
    four = run()
    p.write_text('1\n2\n3\n4\n5')
    five = run()
    p.write_text('1\n2\n3\n4')
    q.write_text('other')
    later = run()
    pairs = run('turn',[four,five,[[five,later]]])
    assert len(pairs) == 1
    plan = run('preview',[[four,five],*pairs])
    assert next(r for r in plan['changes'] if r['path']==p.name)['added'] > 0
    assert next(r for r in plan['changes'] if r['path']==q.name)['unchanged']
    drift = run('preview',[[five,four],[four,five]])
    assert drift['changes'][0]['conflict']
    print('Turn replay leaves unrelated file choices intact and detects disk drift')

    # Compare the immutable endpoints, not the disk. Pick a disjoint block
    # without undoing independent edits; new and deleted files are opt-in.
    p.write_text('a=1\nb=1\nc=1\nd=1\n')
    q.write_text('base')
    start = run()
    p.write_text('a=2\nb=1\nc=2\nd=1\n')
    q.unlink()
    added = root/'added.py'
    added.write_text('new')
    target = run()
    p.write_text('a=1\nb=1\nc=1\nd=manual\n')
    q.write_text('base')
    added.unlink()
    result = run('compare',[[start,[]],[target,[]]])
    assert [row['kind'] for row in result['rows']] == ['A','D','M']
    assert len(run('blocks',[result['keys'],2])) == 2
    run('pick',[result['keys'],[[2,[99]]]],'选择已失效')
    plan = run('pick',[result['keys'],[[2,[0]]]])
    assert plan['count']==1 and plan['changes'][0]['merged']
    applied = run('commit',[plan['ticket'],[[0,'auto']]])['applied']
    assert p.read_text() == 'a=2\nb=1\nc=1\nd=manual\n'
    assert q.exists() and not added.exists()
    assert not run('compare',[[start,[applied]],[run(),[]]])['rows']
    run('apply',[applied[::-1]])
    plan = run('pick',[result['keys'],[[0,[]],[1,[]]]])
    receipt = run('commit',[plan['ticket'],[[0,'auto'],[1,'auto']]])
    assert not q.exists() and added.read_text()=='new'
    run('apply',[receipt['applied'][::-1]])
    p.write_text('a=manual\nb=1\nc=1\nd=1\n')
    plan = run('pick',[result['keys'],[[2,[0]]]])
    assert plan['changes'][0]['conflict']
    run('commit',[plan['ticket'],[[0,'auto']]],'冲突')
    plan = run('named',[[start,[]],start])
    assert plan['changes'][0]['conflict']
    assert p.read_text().startswith('a=manual')
    p.chmod(0o700)
    mode_change = run('compare',[[start,[]],[run(),[]]])
    assert mode_change['rows'][0]['modeChanged']
    run('blocks',[mode_change['keys'],0],'权限变化')
    print('Snapshot-only comparisons, hunk picking, manual edits, add/delete, drift and permissions passed')
