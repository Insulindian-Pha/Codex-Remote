"""Run on the SSH host, with the workspace as the working directory."""
import os, sys, stat, json, hashlib, tempfile, fcntl, re
from pathlib import Path

root = Path.cwd()
digest = lambda data: hashlib.sha256(data).hexdigest()
os.umask(0o077)
store = Path.home() / '.codex-remote-checkpoints' / digest(os.fsencode(root))
skip = set('.git .hg .svn .venv venv node_modules __pycache__ .cache .codex-remote-checkpoints logs runs wandb .pytest_cache .tox'.split())
extensions = set('py pyi sh bash zsh js jsx ts tsx vue svelte html css scss json jsonc toml yaml yml ini cfg xml urdf xacro launch srv msg action md rst txt ipynb c cc cpp h hpp cu cuh rs go java kt rb php lua sql cmake proto'.split())
limit = 4 * 1024 ** 2

def check(ok, reason):
    if not ok:
        raise ValueError(reason)

def save(data):
    key = digest(data)
    dest = store / key
    if not dest.exists():
        write(dest, data, 0o600)
    return key

def load(key):
    check(re.fullmatch('[0-9a-f]{64}', key), '无效快照')
    data = (store / key).read_bytes()
    check(digest(data) == key, '快照损坏')
    return data

def write(dest, data, mode):
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as f:
        try:
            f.write(data)
            f.flush()
            os.fchmod(f.fileno(), mode)
            os.replace(f.name, dest)
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)

def included(p):
    return (not p.is_absolute() and '..' not in p.parts and not skip.intersection(p.parts)
            and not p.name.startswith('.env') and (p.suffix.lower()[1:] in extensions
            or p.name in ('Makefile','Dockerfile','.gitignore','.editorconfig')))

def inspect(p, capture=False):
    check(included(p) and p.parent.resolve() == root / p.parent, '路径异常 ' + str(p))
    try:
        st = p.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size > limit or st.st_nlink != 1:
        if capture:
            return None
        raise ValueError('文件类型或大小已改变 ' + str(p))
    with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
        data = f.read(limit + 1)
    check(len(data) == st.st_size, '扫描期间文件已变化 ' + str(p))
    return [save(data) if capture else digest(data), st.st_mode & 0o777]

def fail(e):
    raise e

def capture():
    files = {}
    for base, dirs, names in os.walk('.', onerror=fail):
        dirs[:] = [d for d in dirs if d not in skip and not (Path(base)/d).is_symlink()]
        for name in names:
            p = Path(base) / name
            if included(p):
                entry = inspect(p, True)
                if entry:
                    files[str(p)] = entry
    return save(json.dumps(files, sort_keys=True).encode())

def install(p, entry):
    if entry is None:
        p.unlink()
    else:
        p.parent.mkdir(parents=True, exist_ok=True)
        write(p, load(entry[0]), entry[1])

def change(steps, apply):
    # Simulate each turn against the previous result before writing anything.
    old, new = {}, {}
    for start, end in steps:
        a, b = json.loads(load(start)), json.loads(load(end))
        for name in sorted(a.keys() | b.keys()):
            if a.get(name) == b.get(name):
                continue
            p = Path(name)
            if p not in old:
                old[p] = new[p] = inspect(p)
            check(new[p] == a.get(name), '文件有额外修改，已取消：' + name)
            new[p] = b.get(name)
    paths = [p for p in new if old[p] != new[p]]
    for p in paths:
        for item in (new[p], old[p]):
            if item:
                load(item[0])
    if apply:
        done = []
        try:
            for p in paths:
                check(inspect(p) == old[p], '文件已变化：' + str(p))
                install(p, new[p])
                done.append(p)
        except Exception:
            for p in reversed(done):
                if inspect(p) == new[p]:
                    install(p, old[p])
            raise
    return dict(count=len(paths), files=[('删除 ' if not new[p] else '创建 ' if not old[p] else '修改 ') + str(p) for p in paths[:12]])

def main():
    for d in (store.parent, store):
        d.mkdir(mode=0o700, exist_ok=True)
        check(not d.is_symlink() and d.owner() == Path.home().owner() and not (d.stat().st_mode & 0o077), '快照目录权限异常')
    with (store/'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        op, steps = json.loads(sys.argv[1])
        return capture() if op == 'capture' else change(steps, op == 'apply')

try:
    print(json.dumps({'result':main()}))
except Exception as e:
    print(json.dumps({'error':str(e)}))
