"""Exercise the remote helper in disposable Linux workspaces, across processes."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

helper = Path('local/snapshot.py').resolve()
with tempfile.TemporaryDirectory() as home:
    root = Path(home) / 'project'
    root.mkdir()
    store = Path(home)/'.codex-remote-checkpoints'/hashlib.sha256(os.fsencode(root)).hexdigest()

    def run(op='capture', args=(), error=None, crash=False):
        source = helper.read_text()
        if crash:
            # Power loss after the first replacement, before returning to the host.
            source = source.replace('            install(p, new[p])',
                                    '            install(p, new[p])\n            os._exit(71)')
        result = subprocess.run(['/usr/bin/python3','-I','-S','-',json.dumps([op,args])],
                                input=source, text=True, capture_output=True,
                                cwd=root,env=dict(os.environ,HOME=home))
        if crash:
            assert result.returncode == 71, result
            return
        result.check_returncode()
        data = json.loads(result.stdout)
        if error:
            assert error in data['error'], data
        else:
            assert 'error' not in data, data
            return data['result']

    p, q = root/'a.txt', root/'b.py'
    log = root/'logger'/'run_log.txt'
    log.parent.mkdir()
    log.write_text('private')
    log.chmod(0)
    if not os.access(log, os.R_OK):
        before = run('capture', [True])
        assert json.loads((store/before).read_bytes())['skipped'] == {'logger/run_log.txt':'无读取权限'}
        q.write_text('changed')
        result = run('finish', [before, True])
        assert result['stats']['skipped'] == 1 and len(result['changes']) == 1
        log.chmod(0o600)
        readable = run('finish', [result['after'], True])
        assert readable['omitted'] == ['logger/run_log.txt'] and not readable['changes']
        assert not run('apply', [[readable['after'],result['after']]])['count']
        assert log.read_text() == 'private'
        q.unlink()
    backup = log.parent/'.13.robosense_recovery_backup'/'20261218-230149-bhve35dw'
    backup.mkdir(parents=True)
    child = backup/'settings.json'
    child.write_text('original')
    initial = run('capture', [True])
    for mode in (0, 0o400, 0o100):
        backup.chmod(mode)
        try:
            if os.access(backup, os.R_OK | os.X_OK):
                continue
            blocked = run('finish', [initial, True])
            assert blocked['omitted'] == [str(child.relative_to(root))] and not blocked['changes']
            assert not run('preview', [[blocked['after'], initial]])['count']
        finally:
            backup.chmod(0o700)
        assert not run('apply', [[initial, blocked['after']]])['count']
        assert child.read_text() == 'original'
    child.unlink()
    backup.rmdir()
    backup.parent.rmdir()
    log.unlink()
    log.parent.rmdir()
    p.write_bytes(b'x'*(4194304+1))
    large = run()
    p.write_text('small')
    small = run('finish',[large])
    assert small['omitted'] == [p.name] and not small['changes']
    for step in [[small['after'],large],[large,small['after']]]:
        assert not run('preview',[step])['count']
        assert not run('apply',[step])['count']
        assert p.read_text() == 'small'
    legacy = hashlib.sha256(b'{}').hexdigest()
    (store/legacy).write_bytes(b'{}')
    step = [small['after'],legacy]
    row = run('preview',[step])['changes'][0]
    assert row['conflict'] and '旧版' in row['reason']
    run('apply',[step],'冲突')
    os.link(p,q)
    linked = run()
    q.unlink()
    assert not run('preview',[[small['after'],linked]])['count']
    print('Oversized, linked and legacy files protected')

    nested = root / 'example.py'
    nested.mkdir()
    child = nested / 'module.py'
    child.write_text('before')
    v1 = run()
    child.write_text('after')
    v2 = run('finish',[v1])
    assert v2['changes'][0]['path'] == 'example.py/module.py'
    run('apply',[[v2['after'],v1]])
    assert child.read_text() == 'before'
    nested.rename(Path(home)/'outside')
    nested.symlink_to(Path(home)/'outside',target_is_directory=True)
    linked_dir = run()
    assert not run('preview',[[linked_dir,v1]])['count']
    nested.unlink()
    print('Normal source-like directory names and skipped symlink trees passed')

    q.write_text('old')
    before = run()
    p.write_text('new')
    q.unlink()
    after = run()
    steps = [[before, after]]
    run('apply',[[after,before]])
    plan = run('preview',steps)
    begin = [plan['ticket'],[[0,'auto'],[1,'auto']]]
    run('begin',begin,crash=True)
    assert p.read_text() == 'new' and q.read_text() == 'old'
    run(error='管理检查点')
    run('begin',begin,'管理检查点')
    info = run('status')
    assert info['paths'] == ['a.txt','b.py']
    token = info['token']
    run('resolve',['stale','accept'],'已变更')
    q.write_text('third party')
    run('resolve',[token,'rollback'],'额外修改')
    assert p.read_text() == 'new' and q.read_text() == 'third party'
    q.write_text('old')
    run('resolve',[token,'rollback'])
    assert run() == before
    run('begin',begin,crash=True)
    run('resolve',[run('status')['token'],'complete'])
    assert run() == after
    run('undo',[[after,before]])
    run('resolve',[run('status')['token'],'accept'])
    assert run() == before
    receipt = run('begin',begin)
    run('resolve',[receipt['token'],'rollback'])
    assert run() == before
    print('Interrupted writes, concurrent edits, recovery, undo and lost confirmation passed')

    big = root/'quota.txt'
    big.write_bytes(b'z'*1048577)
    run('capture',[0,1],'容量限制')
    assert big.stat().st_size == 1048577
    big.unlink()
    assert run() == before
    print('Quota failure leaves project and existing snapshots intact')

    if '--large' in sys.argv:
        for i in range(10000):
            (root/f'file{i}.py').write_text('pass\n'*1024)
    baseline = run('capture',[1])
    first = run('status')['stats']
    assert run('capture',[1]) == baseline
    second = run('status')['stats']
    assert second['reused'] == first['files']
    old = p.stat()
    p.write_text('other')
    os.utime(p,ns=(old.st_atime_ns,old.st_mtime_ns))
    changed = run('capture',[1])
    assert changed != baseline and changed == run()
    print('Incremental and full snapshots agree, including same-size edits',first,second)
