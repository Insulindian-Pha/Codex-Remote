# -*- coding: utf-8 -*-
"""Run locally or on the SSH host, with the workspace as the working directory."""
import time, os, sys, stat, json, hashlib, tempfile, re
from contextlib import contextmanager
from pathlib import Path

IS_WIN = os.name == 'nt'
if IS_WIN:
    import msvcrt
else:
    import fcntl

for _stream in (sys.stdin, sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, 'reconfigure'):
        try:
            _stream.reconfigure(encoding='utf-8')
        except Exception:
            pass

root = Path.cwd()
root_resolved = root.resolve()
digest = lambda data: hashlib.sha256(data).hexdigest()
if not IS_WIN:
    os.umask(0o077)
store = Path.home() / '.codex-remote-checkpoints' / digest(os.fsencode(root))
skip = set('.git .hg .svn .venv venv node_modules __pycache__ .cache .codex-remote-checkpoints logs runs wandb .pytest_cache .tox'.split())
extensions = set('py pyi sh bash zsh js jsx ts tsx vue svelte html css scss json jsonc toml yaml yml ini cfg xml urdf xacro launch srv msg action md rst txt ipynb c cc cpp h hpp cu cuh rs go java kt rb php lua sql cmake proto'.split())
limit = 4 * 1024 ** 2

def norm(p):
    return p.as_posix() if isinstance(p, Path) else Path(p).as_posix()

def is_link(p):
    return p.is_symlink() or (hasattr(p, 'is_junction') and p.is_junction())

def check(ok, reason):
    if not ok:
        raise ValueError(reason)

remaining = None

def save(data):
    global remaining
    key = digest(data)
    dest = store / key
    if not dest.exists():
        if remaining is not None:
            check(len(data) <= remaining, '已达到项目快照容量限制，请调整 remoteBridge.snapshotLimitMiB 或关闭检查点')
            remaining -= len(data)
        write(dest, data, 0o600)
    return key

def load(key):
    check(re.fullmatch('[0-9a-f]{64}', key), '无效快照')
    data = (store / key).read_bytes()
    check(digest(data) == key, '快照损坏')
    return data

def sync_dir(directory):
    if IS_WIN or not hasattr(os, 'O_DIRECTORY'):
        return
    fd = os.open(directory, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def fsync_file(path):
    with Path(path).open('r+b' if IS_WIN else 'rb') as f:
        os.fsync(f.fileno())

def unlink_file(path):
    p = Path(path)
    try:
        p.unlink()
    except PermissionError:
        if IS_WIN:
            os.chmod(p, stat.S_IREAD | stat.S_IWRITE)
            p.unlink()
        else:
            raise

def apply_mode(path, mode):
    if IS_WIN:
        os.chmod(path, stat.S_IREAD | (stat.S_IWRITE if (mode & 0o200) else 0))
    else:
        os.chmod(path, mode)

def open_readonly(path):
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
    return os.open(path, flags)

@contextmanager
def file_lock(path, timeout=120.0):
    if IS_WIN:
        with Path(path).open('a+b') as lock:
            deadline = time.monotonic() + timeout
            while True:
                try:
                    lock.seek(0)
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError('等待快照锁超时')
                    time.sleep(0.02)
            try:
                yield lock
            finally:
                try:
                    lock.seek(0)
                    msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
    else:
        with Path(path).open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield lock

def write(dest, data, mode, durable=False):
    dest = Path(dest)
    tmp_name = None
    try:
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as f:
            tmp_name = f.name
            f.write(data)
            f.flush()
            if not IS_WIN and hasattr(os, 'fchmod'):
                os.fchmod(f.fileno(), mode)
            if durable:
                os.fsync(f.fileno())
        if IS_WIN:
            if dest.exists():
                try:
                    if not (dest.stat().st_mode & stat.S_IWRITE):
                        os.chmod(dest, stat.S_IREAD | stat.S_IWRITE)
                except OSError:
                    pass
            for attempt in range(5):
                try:
                    os.replace(tmp_name, dest)
                    break
                except PermissionError:
                    if attempt == 4:
                        raise
                    time.sleep(0.01 * (2 ** attempt))
            tmp_name = None
            apply_mode(dest, mode)
        else:
            os.replace(tmp_name, dest)
            tmp_name = None
        if durable:
            sync_dir(dest.parent)
    finally:
        if tmp_name and os.path.exists(tmp_name):
            try:
                unlink_file(tmp_name)
            except OSError:
                pass

def included(p):
    return (not p.is_absolute() and not p.drive and '..' not in p.parts and not skip.intersection(p.parts)
            and not p.name.startswith('.env') and (p.suffix.lower()[1:] in extensions
            or p.name in ('Makefile','Dockerfile','.gitignore','.editorconfig')))

def fingerprint(st):
    if IS_WIN:
        return [st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, getattr(st, 'st_birthtime_ns', st.st_ctime_ns)]
    return [st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns]

UNREADABLE = object()

def inspect(p, capture=False, cache=None):
    key = norm(p)
    check(included(p) and p.parent.resolve() == root_resolved / p.parent, '路径异常 ' + key)
    try:
        st = p.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size > limit or st.st_nlink != 1:
        if capture:
            return None
        raise ValueError('文件类型或大小已改变 ' + key)
    stamp = fingerprint(st)
    if cache is not None:
        previous, updated = cache
        hit = previous.get(key)
        if (isinstance(hit, list) and len(hit) == 2 and hit[0] == stamp
                and isinstance(hit[1], list) and len(hit[1]) == 2 and hit[1][1] == st.st_mode & 0o777
                and isinstance(hit[1][0], str) and re.fullmatch('[0-9a-f]{64}',hit[1][0])
                and (store / hit[1][0]).is_file()):
            updated[key] = hit
            return hit[1]
    # Only tolerate source access failures. Store and restore errors must propagate.
    try:
        fd = open_readonly(p)
    except PermissionError:
        if capture:
            return UNREADABLE
        raise
    with os.fdopen(fd, 'rb') as f:
        data = f.read(limit + 1)
        check(fingerprint(os.fstat(f.fileno())) == stamp, '读取期间文件已变化 ' + key)
    check(len(data) == st.st_size and fingerprint(p.lstat()) == stamp, '扫描期间文件已变化 ' + key)
    entry = [save(data) if capture else digest(data), st.st_mode & 0o777]
    if cache is not None:
        updated[key] = [stamp, entry]
    return entry

DENIED_DIR = '无目录访问权限'
SKIPPED_TREES = {'链接目录', DENIED_DIR}

class Manifest(dict):
    def __init__(self, key):
        data = json.loads(load(key))
        self.legacy = data.get('format') != 2
        self.skipped = {} if self.legacy else data.get('skipped', {})
        super().__init__(data if self.legacy else data['files'])

def manifest(files, skipped=None):
    return save(json.dumps(dict(format=2, files=files, skipped=skipped or {}), sort_keys=True).encode('utf-8'))

def capture(incremental=False, quota=0):
    global remaining
    if quota:
        remaining = quota * 1048576 - storage_bytes()
    start = time.monotonic()
    files, skipped, previous, updated = {}, {}, {}, {}
    cache = store / 'scan.json'
    generation = 0
    if incremental and cache.exists():
        try:
            generation, previous = json.loads(cache.read_bytes())
            if not isinstance(generation, int) or generation >= 19 or not isinstance(previous, dict):
                generation, previous = 0, {}
        except (OSError, ValueError):
            generation, previous = 0, {}
    hits = 0
    def walk_error(error):
        if isinstance(error, PermissionError) and error.filename:
            path = Path(error.filename)
            if path != Path('.'):
                skipped[norm(path)] = DENIED_DIR
                return
        raise error

    for base, dirs, names in os.walk('.', onerror=walk_error):
        # A directory may allow listing names but deny traversal of its entries.
        if not IS_WIN and not os.access(base, os.X_OK):
            check(base != '.', '无工作区根目录访问权限')
            skipped[norm(Path(base))] = DENIED_DIR
            dirs.clear()
            continue
        for d in dirs[:]:
            path = Path(base) / d
            if included(path):
                skipped[norm(path)] = '同名目录'
            if d in skip or is_link(path):
                dirs.remove(d)
                if d not in skip:
                    skipped[norm(path)] = '链接目录'
        for name in names:
            p = Path(base) / name
            if included(p):
                key = norm(p)
                entry = inspect(p, True, (previous, updated) if incremental else None)
                if entry is UNREADABLE:
                    skipped[key] = '无读取权限'
                elif entry:
                    files[key] = entry
                    if incremental and previous.get(key) is updated[key]:
                        hits += 1
                else:
                    skipped[key] = '超出大小限制、链接或特殊文件'
    key = manifest(files, skipped)
    if incremental:
        write(cache, json.dumps([generation+1, updated]).encode('utf-8'), 0o600)
    stats = dict(files=len(files), skipped=len(skipped), reused=hits,
                 ms=round((time.monotonic()-start)*1000))
    write(store/'stats.json', json.dumps(stats).encode('utf-8'), 0o600)
    return key

def excluded_path(name, skipped):
    if not skipped or name in skipped:
        return name in skipped
    return any(skipped.get(norm(parent)) in SKIPPED_TREES for parent in Path(name).parents)

def differences(a, b):
    for name in sorted(a.keys() | b.keys()):
        if a.get(name) == b.get(name):
            continue
        if excluded_path(name, a.skipped) or excluded_path(name, b.skipped):
            continue
        yield name

def omitted(a, b):
    return sorted(n for n in a.keys() ^ b.keys() if excluded_path(n, a.skipped) or excluded_path(n, b.skipped))

def install(p, entry):
    if entry is None:
        unlink_file(p)
        sync_dir(p.parent)
    else:
        p.parent.mkdir(parents=True, exist_ok=True)
        write(p, load(entry[0]), entry[1], durable=True)

def summary(name, left, right):
    import difflib
    data = [load(e[0]) if e else b'' for e in (left, right)]
    item = dict(path=name, kind='D' if not right else 'A' if not left else 'M',
                blobs=[e[0] if e else None for e in (left, right)])
    if left and right and left[1] != right[1]:
        item['modeChanged'] = True
    try:
        if any(b'\0' in d for d in data):
            return dict(item, binary=True)
        if any(d.count(b'\n') > 100000 for d in data):
            return dict(item, large=True)
        lines = [d.decode('utf-8').splitlines(True) for d in data]
    except UnicodeDecodeError:
        return dict(item, binary=True)
    a, b = lines
    same = sum(m.size for m in difflib.SequenceMatcher(None, a, b).get_matching_blocks())
    return dict(item, added=len(b)-same, removed=len(a)-same)

def changes(a, b):
    return [summary(n, a.get(n), b.get(n)) for n in differences(a, b)]

def pair(paths, old, new):
    return [manifest({norm(p): mapping[p] for p in paths if mapping[p]}) for mapping in (old, new)]

def text_lines(entry):
    data = load(entry[0])
    check(b'\0' not in data, '二进制文件')
    check(data.count(b'\n') <= 100000, '行数过多，请在编辑器核对')
    return data.decode('utf-8').splitlines(True)

def merge(base, current, target):
    """Apply base -> target while retaining disjoint local edits."""
    import difflib
    if current == base or current == target:
        return target
    if base == target:
        return current
    check(base and current and target, '文件新增、删除或被重新创建')
    check(current[1] in (base[1], target[1]) or base[1] == target[1], '权限冲突')
    mode = current[1] if target[1] == base[1] else target[1]
    if current[0] in (base[0], target[0]):
        return [target[0], mode]
    if target[0] == base[0]:
        return [current[0], mode]
    original, left, right = map(text_lines, (base, current, target))
    # Bound the worst-case cost on large or highly repetitive sources.
    check(max(len(original),len(left),len(right)) <= 25000, '文件较大，请手动合并')
    edits = []
    for version in (left, right):
        matcher = difflib.SequenceMatcher(None, original, version)
        for tag, start, end, i, j in matcher.get_opcodes():
            if tag != 'equal':
                edits.append((start, end, version[i:j]))
    result, cursor, previous = [], 0, None
    for edit in sorted(edits):
        if edit == previous:
            continue
        start, end, lines = edit
        check(start >= cursor and (not previous or previous[0] != start), '同一区域有不同修改')
        result.extend(original[cursor:start])
        result.extend(lines)
        previous, cursor = edit, end
    data = ''.join(result + original[cursor:]).encode('utf-8')
    check(len(data) <= limit, '合并结果过大')
    return [save(data), mode]

def at_turn(args):
    # An explicit Redo stops at the turn's output. Remove subsequent file-only
    # reversals of that turn, without dropping unrelated changes at the same index.
    start, end, pairs = args
    before, after = Manifest(start), Manifest(end)
    output = []
    for left, right in pairs:
        a, b = Manifest(left), Manifest(right)
        names = [n for n in a.keys() | b.keys() if a.get(n) != b.get(n)
                 and not (a.get(n) == after.get(n) and b.get(n) == before.get(n))]
        if names:
            output.append(pair(names, a, b))
    return output

def endpoint(spec):
    """Resolve a recorded branch tip without reading the working directory."""
    key, overlays = spec
    if not overlays:
        return key
    files = Manifest(key)
    check(not files.legacy, '旧版快照不能安全叠加额外文件操作，请先保存当前磁盘为节点')
    for left, right in overlays:
        old, new = Manifest(left), Manifest(right)
        for name in differences(old, new):
            check(not excluded_path(name, files.skipped), '该文件超出快照范围：' + name)
            if name in new:
                files[name] = new[name]
            else:
                files.pop(name,None)
    return manifest(dict(files), files.skipped)

def compare(specs):
    keys = [endpoint(spec) for spec in specs]
    a, b = map(Manifest, keys)
    return dict(keys=keys, rows=changes(a,b), omitted=omitted(a,b))

def edit_blocks(left, right):
    import difflib
    check(left and right and left[1] == right[1], '新增、删除和权限变化只支持整文件操作')
    a, b = text_lines(left), text_lines(right)
    check(max(len(a),len(b)) <= 25000, '大文件请使用整文件操作')
    edits = [op[1:] for op in difflib.SequenceMatcher(None,a,b).get_opcodes() if op[0] != 'equal']
    check(len(edits) <= 300, '修改块过多，请使用整文件操作')
    return a,b,edits

def blocks(keys, index):
    a,b = map(Manifest,keys)
    name = list(differences(a,b))[index]
    left,right,edits = edit_blocks(a[name],b[name])
    def preview(lines):
        return [line.rstrip('\r\n')[:200] for line in lines[:8]]
    return [dict(start=i+1, target=k+1, removed=j-i, added=l-k,
                 before=preview(left[i:j]), after=preview(right[k:l]))
            for i,j,k,l in edits]

def pick(keys, selection):
    # Only the helper constructs the target. [] selects a whole file.
    a,b = map(Manifest,keys)
    names = list(differences(a,b))
    left,right = {},{}
    check(selection and len(dict(selection)) == len(selection), '请选择文件，不能重复选择')
    for index, selected in selection:
        check(0 <= index < len(names), '文件选择已失效')
        name = names[index]
        if name in a:
            left[name] = a[name]
        if not selected:
            if name in b:
                right[name] = b[name]
            continue
        original, target, edits = edit_blocks(a[name], b[name])
        check(set(selected).issubset(range(len(edits))), '代码块选择已失效')
        for n in sorted(set(selected),reverse=True):
            i,j,k,l = edits[n]
            original[i:j] = target[k:l]
        data = ''.join(original).encode('utf-8')
        check(len(data) <= limit, '所选代码块合并后文件过大')
        right[name] = [save(data),a[name][1]]
    # Preserve ambiguity for missing files in pre-0.8 snapshots.
    result = manifest(right) if not b.legacy else save(json.dumps(right).encode('utf-8'))
    return prepare([[manifest(left),result]])


def prepare(steps, named=False):
    paths, uncertain, excluded, missing = {}, set(), {}, set()
    for start, end in steps:
        a, b = Manifest(start), Manifest(end)
        missing.update(omitted(a,b))
        for snapshot in (a,b):
            for path, reason in snapshot.skipped.items():
                if excluded.get(path) not in SKIPPED_TREES:
                    excluded[path] = reason
        for name in differences(a, b):
            if b.legacy and name not in b:
                uncertain.add(name)
            paths.setdefault(name, []).append((a.get(name), b.get(name)))
    if named:
        # Files unchanged between recorded tips may have drifted on disk.
        # Require a decision for them, and never delete unrelated new files.
        for name, entry in b.items():
            if name not in paths and not excluded_path(name, excluded) and inspect(Path(name)) != entry:
                paths[name] = [(entry, entry)]
    rows, plan = [], []
    for name, sequence in sorted(paths.items()):
        check(not excluded_path(name, excluded), '跨轮快照缺失，无法恢复：' + name)
        p = Path(name)
        check(norm(p) == name and '\\' not in name, '无效文件路径')
        base, target = sequence[0][0], sequence[-1][1]
        current = inspect(p, True)
        check(current == inspect(p), '文件在预览时已变化')
        value, reason = current, ''
        # Collapse uninterrupted changes, including changes that cancel out.
        chain = []
        for before, after in sequence:
            if chain and chain[-1][1] == before:
                chain[-1][1] = after
            else:
                chain.append([before,after])
        if len(chain) == 1 and base == target and current == target:
            continue
        try:
            check(not (name in uncertain and target is None and current),
                  '旧版快照未区分缺失和跳过，删除前请核实原文件')
            check(not (len(chain) == 1 and base == target),
                  '两个分支的快照相同，但磁盘内容不同，请选择保留当前或恢复目标')
            for before, after in chain:
                value = merge(before, value, after)
        except (ValueError, UnicodeError) as err:
            reason = '无法自动合并此编码' if isinstance(err, UnicodeError) else str(err)
            value = target
        row = summary(name, current, value)
        manual = False
        if reason and base and current and target:
            try:
                for entry in (base, current, target):
                    text_lines(entry)
                manual = True
            except ValueError:
                pass
        row.update(conflict=bool(reason), reason=reason, manual=manual,
                   merged=not reason and current != base and value != target,
                   unchanged=not reason and current == value, index=len(plan))
        rows.append(row)
        plan.append([name,base,current,target,value,bool(reason)])
    return dict(count=len(rows),changes=rows,omitted=sorted(missing),ticket=save(json.dumps(plan).encode('utf-8')))

def draft(args):
    token, index, uid = args
    name, base, current, target, _, conflict = json.loads(load(token))[index]
    check(conflict and re.fullmatch('[a-f0-9]{32}',uid), '无效合并请求')
    directory = store / ('merge-' + uid)
    directory.mkdir(mode=0o700)
    result = {}
    for label,entry in [('base',base),('current',current),('target',target),('result',current)]:
        text_lines(entry)
        path = directory / (label + Path(name).suffix)
        write(path, load(entry[0]), 0o600 if label == 'result' else 0o400)
        result[label] = str(path)
    return result

def staged(uid, remove=False):
    check(re.fullmatch('[a-f0-9]{32}',uid), '无效临时目录')
    directory = store / ('merge-' + uid)
    check(not is_link(directory) and directory.is_dir(), '合并草稿已失效')
    if remove:
        for p in directory.iterdir():
            unlink_file(p)
        directory.rmdir()
        return True
    matches = list(directory.glob('result.*'))
    if not matches and (directory / 'result').exists():
        matches = [directory / 'result']
    check(len(matches) == 1, '无效结果文件')
    result = matches[0]
    check(not is_link(result), '无效结果文件')
    with os.fdopen(open_readonly(result), 'rb') as f:
        check(stat.S_ISREG(os.fstat(f.fileno()).st_mode), '无效结果文件')
        data = f.read(limit + 1)
    check(len(data) <= limit and b'\0' not in data, '无效合并结果或文件过大')
    check(not re.search(r'^(<<<<<<<|=======|>>>>>>>|\|\|\|\|\|\|\|)( |$)',data.decode('utf-8'),re.M),
          '合并结果中还有冲突标记')
    return save(data)

journal = store / 'pending.json'
pending_error = '检测到未确认的文件恢复，请在命令面板运行 Codex Remote: 管理检查点'

def storage_bytes():
    return sum(p.stat().st_size for p in store.iterdir() if re.fullmatch('[0-9a-f]{64}',p.name))

def status():
    stats = store / 'stats.json'
    info = dict(stats=json.loads(stats.read_bytes()) if stats.exists() else None,
                size=storage_bytes(), directory=str(store))
    if journal.exists():
        record = json.loads(journal.read_bytes())
        info.update(token=record['token'], paths=[row[0] for row in record['rows']])
    return info

def resolve(token, action):
    record = json.loads(journal.read_bytes())
    check(record['token'] == token, '恢复记录已变更，请重新检查')
    if action != 'accept':
        check(action in ('rollback','complete'), '无效恢复操作')
        changes = []
        for name, old, new in record['rows']:
            p = Path(name)
            current = inspect(p)
            check(current in (old,new), '文件有额外修改，请先备份并核对：' + name)
            target = old if action == 'rollback' else new
            if target != current:
                if target:
                    load(target[0])
                changes.append((p,current,target))
        for p, current, target in changes:
            check(inspect(p) == current, '文件已变化：' + norm(p))
            install(p, target)
    unlink_file(journal)
    sync_dir(store)
    return True

def commit(ticket, choices, strict=False, staged=False):
    plan = json.loads(load(ticket))
    actions = dict(choices)
    check(set(actions).issubset(range(len(plan))), '文件选择已失效')
    old, new, target, changed, skipped = {}, {}, {}, [], []
    for i,(name,base,current,wanted,value,conflict) in enumerate(plan):
        p = Path(name)
        target[p] = wanted
        old[p] = current
        action = actions.get(i, 'keep')
        if action == 'keep':
            if current == base and wanted != current:
                skipped.append(p)
            continue
        check(inspect(p) == current, '预览后文件已变化，请重新操作：' + name)
        if strict:
            check(current == base, '文件有额外修改，已取消：' + name)
        if conflict:
            if action == 'target':
                value = wanted
            elif isinstance(action,str) and re.fullmatch('[a-f0-9]{64}',action) and current and wanted:
                text_lines([action])
                value = [action,current[1]]
            else:
                raise ValueError('文件有额外修改，请解决冲突：' + name)
        else:
            check(action == 'auto', '无效恢复选择')
        if current != value:
            new[p] = value
            changed.append(p)
    # Persist the exact preimage before touching any project file.
    applied = pair(changed, old, new)
    result = dict(count=len(changed), applied=applied,
                  retained=pair(skipped, target, old) if skipped else None)
    if not changed:
        return result
    rows = [[norm(p), old[p], new[p]] for p in changed]
    for entry in (e for row in rows for e in row[1:] if e):
        load(entry[0])
        fsync_file(store / entry[0])
    token = os.urandom(16).hex()
    write(journal, json.dumps(dict(token=token, rows=rows)).encode('utf-8'), 0o600, durable=True)
    try:
        for p in changed:
            check(inspect(p) == old[p], '文件已变化：' + norm(p))
            install(p, new[p])
    except Exception:
        try:
            resolve(token, 'rollback')
        except Exception as err:
            raise ValueError(pending_error + '。' + str(err))
        raise
    if staged:
        result['token'] = token
    else:
        resolve(token, 'accept')
    return result

def change(steps, apply, selected=None, staged=False):
    preview = prepare(steps)
    if not apply:
        return preview
    indices = range(preview['count']) if selected is None else selected
    return commit(preview['ticket'], [(i,'auto') for i in indices], True, staged)

def single(encoded, quota):
    global remaining
    if quota:
        remaining = quota * 1048576 - storage_bytes()
    p = Path(bytes.fromhex(encoded).decode('utf-8'))
    if not included(p):
        return manifest({})
    entry = inspect(p, True)
    key = norm(p)
    if entry is UNREADABLE or (entry is None and os.path.lexists(p)):
        return manifest({}, {key: '无法记录文件'})
    return manifest({key: entry} if entry else {})

def compose(baseline, operations, quota):
    global remaining
    if quota:
        remaining = quota * 1048576 - storage_bytes()
    left, right = Manifest(baseline), Manifest(baseline)
    first, last, unsafe = {}, {}, set()
    for pre, post in operations:
        a, b = Manifest(pre), Manifest(post)
        unsafe.update(omitted(a, b))
        for name in differences(a, b):
            if name in last and last[name] != a.get(name):
                unsafe.add(name)
            first.setdefault(name, a.get(name))
            last[name] = b.get(name)
    # Leave unrelated paths identical on both sides of this turn.
    for name in last.keys() - unsafe:
        for side, entry in ((left, first[name]), (right, last[name])):
            side.skipped.pop(name, None)
            if entry is None:
                side.pop(name, None)
            else:
                side[name] = entry
    return dict(before=manifest(left, left.skipped), after=manifest(right, right.skipped),
                changes=changes(left, right), omitted=sorted(unsafe),
                stats=json.loads((store/'stats.json').read_bytes()))

def main():
    for d in (store.parent, store):
        d.mkdir(mode=0o700, exist_ok=True)
        check(not is_link(d), '快照目录权限异常')
        if not IS_WIN:
            check(d.owner() == Path.home().owner() and not (d.stat().st_mode & 0o077), '快照目录权限异常')
    with file_lock(store / 'lock'):
        op, steps = json.loads(sys.argv[1])
        if op == 'status':
            return status()
        if op == 'resolve':
            return resolve(*steps)
        if journal.exists() and op not in ('hover','stats','diff','discard'):
            raise ValueError(pending_error)
        if op == 'compare':
            return compare(steps)
        if op == 'blocks':
            return blocks(*steps)
        if op == 'pick':
            return pick(*steps)
        if op == 'named':
            return prepare([[endpoint(steps[0]),steps[1]]], named=True)
        if op == 'undo':
            return change(steps, True, staged=True)
        if op == 'begin':
            return commit(*steps, staged=True)
        if op == 'turn':
            return at_turn(steps)
        if op == 'commit':
            return commit(*steps)
        if op == 'draft':
            return draft(steps)
        if op in ('seal','discard'):
            return staged(steps[0], op == 'discard')
        if op == 'capture':
            return capture(*steps)
        if op == 'single':
            return single(*steps)
        if op == 'compose':
            return compose(*steps)
        if op == 'finish':
            after = capture(*steps[1:])
            a, b = Manifest(steps[0]), Manifest(after)
            return dict(after=after, changes=changes(a,b), omitted=omitted(a,b),
                        stats=json.loads((store/'stats.json').read_bytes()))
        if op == 'hover':
            import difflib, itertools
            before, after = (Manifest(key) for key in steps)
            names = list(differences(before, after))
            rows = []
            for name in names[:12]:
                left, right = before.get(name), after.get(name)
                content = [load(e[0]) if e else b'' for e in (left, right)]
                if sum(map(len, content)) > 262144:
                    rows.append(dict(path=name, note='大文件，已省略内容'))
                    continue
                row = summary(name, left, right)
                row.pop('blobs')
                rows.append(row)
                if row.get('binary'):
                    row['note'] = '二进制文件'
                    continue
                a, b = (d.decode('utf-8').splitlines(True) for d in content)
                lines = list(itertools.islice(difflib.unified_diff(a,b,n=1),2,23))
                row['lines'] = [line.rstrip('\r\n')[:240] for line in lines[:20]]
                if len(lines)>20 or any(len(line)>240 for line in lines):
                    row['note'] = '仅显示部分内容'
                elif not lines:
                    row['note'] = '无文本差异'
            return dict(rows=rows, total=len(names))
        if op == 'stats':
            return changes(*(Manifest(key) for key in steps))
        if op == 'diff':
            import base64
            return [base64.b64encode(load(key)).decode('ascii') if key else '' for key in steps]
        if op == 'selected':
            return change(steps[0], True, steps[1])
        check(op in ('preview','apply'), '无效操作')
        return change(steps, op == 'apply')

try:
    print(json.dumps({'result':main()}))
except Exception as e:
    print(json.dumps({'error':str(e)}))
