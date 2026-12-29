# -*- coding: utf-8 -*-
"""Build deterministic VSIX and source archives without external dependencies."""
import hashlib
import json
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree
from xml.sax.saxutils import escape, quoteattr

EXCLUDED_DIRS = {
    '__pycache__',
    'node_modules',
    '.git',
    '.pytest_cache',
    '.tox',
    '.venv',
    'venv',
    'worker',
    'dist',
}
EXCLUDED_SUFFIXES = {'.pyc', '.pyo', '.map', '.vsix', '.log'}
EXCLUDED_FILES = {'.DS_Store', 'Thumbs.db'}

MIME_TYPES = {
    'json': 'application/json',
    'js': 'application/javascript',
    'cjs': 'application/javascript',
    'mjs': 'application/javascript',
    'vsixmanifest': 'text/xml',
    'xml': 'text/xml',
    'svg': 'image/svg+xml',
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'webp': 'image/webp',
    'html': 'text/html',
    'md': 'text/markdown',
    'txt': 'text/plain',
    'py': 'text/x-python',
    'css': 'text/css',
    'woff': 'font/woff',
    'woff2': 'font/woff2',
    'ttf': 'font/ttf',
}


def is_runtime_file(root: Path, path: Path) -> bool:
    if not path.is_file():
        return False
    rel = path.relative_to(root)
    if any(part in EXCLUDED_DIRS for part in rel.parts[:-1]):
        return False
    name = path.name
    if name in EXCLUDED_FILES or path.suffix.lower() in EXCLUDED_SUFFIXES:
        return False
    if name == 'test.js' or name.startswith('test-') or name.endswith(('.test.js', '_test.py')):
        return False
    return True


def collect_runtime(folder: Path) -> list[Path]:
    files = [p for p in folder.rglob('*') if is_runtime_file(folder, p)]
    files.sort(key=lambda p: p.relative_to(folder).as_posix())
    return files


def collect_scripts(repo_root: Path) -> list[Path]:
    candidates = []
    for p in repo_root.iterdir():
        if not p.is_file():
            continue
        name = p.name
        if (
            name in ('build.py', 'check.sh', 'verify.sh', 'verify.ps1', 'probe.js', '.gitignore')
            or (name.startswith('test') and p.suffix in ('.js', '.py'))
        ):
            candidates.append(p)
    candidates.sort(key=lambda p: p.as_posix())
    return candidates


def put(z: zipfile.ZipFile, name: str, data) -> None:
    arcname = name.replace('\\', '/')
    assert '\\' not in arcname, f'Backslash in zip entry: {arcname}'
    if isinstance(data, str):
        data = data.encode('utf-8')
    info = zipfile.ZipInfo(arcname)
    info.external_attr = 0o100644 << 16
    z.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)


def main() -> None:
    repo_root = Path('.').resolve()
    out = Path('dist')
    out.mkdir(exist_ok=True)
    folder = Path('local')
    m = json.loads((folder / 'package.json').read_text(encoding='utf-8'))
    base = m['name'] + '-' + m['version']
    dest = out / (base + '.vsix')
    source = out / (base + '-source.zip')

    docs = [p for p in (Path('README.md'), Path('THIRD_PARTY_NOTICES.md')) if p.exists()]
    if Path('README.md').exists():
        readme = Path('README.md').read_text(encoding='utf-8').replace('\r\n', '\n')
        expected_heading = '# ' + m['displayName'] + ' ' + m['version']
        first_line = readme.splitlines()[0] if readme.splitlines() else ''
        if '--strict-readme' in sys.argv and (first_line != expected_heading or dest.name not in readme):
            raise ValueError('Update README version and installation filename')

    runtime = collect_runtime(folder)
    assert any(p.relative_to(folder).as_posix() == 'package.json' for p in runtime), 'Missing local/package.json'
    assert any(p.relative_to(folder).as_posix() == 'snapshot.py' for p in runtime), 'Missing local/snapshot.py'

    content_types = {
        'json': MIME_TYPES['json'],
        'js': MIME_TYPES['js'],
        'vsixmanifest': MIME_TYPES['vsixmanifest'],
        'svg': MIME_TYPES['svg'],
        'html': MIME_TYPES['html'],
        'md': MIME_TYPES['md'],
        'py': MIME_TYPES['py'],
        'css': MIME_TYPES['css'],
    }
    for f in runtime + docs:
        ext = f.suffix.lower().lstrip('.')
        if ext and ext not in content_types:
            content_types[ext] = MIME_TYPES.get(ext, 'application/octet-stream')

    content_types_xml = (
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + ''.join(
            f'<Default Extension={quoteattr(ext)} ContentType={quoteattr(mime)}/>'
            for ext, mime in sorted(content_types.items())
        )
        + '</Types>'
    )

    assets_xml = ['<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>']
    if Path('README.md').exists():
        assets_xml.append('<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>')

    manifest_xml = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">\n'
        '<Metadata>\n'
        f'<Identity Language="en-US" Id={quoteattr(m["name"])} Version={quoteattr(m["version"])} Publisher={quoteattr(m["publisher"])}/>\n'
        f'<DisplayName>{escape(m["displayName"])}</DisplayName>'
        f'<Description>{escape(m["description"])}</Description>\n'
        '<Categories>Other</Categories><Properties>\n'
        f'<Property Id="Microsoft.VisualStudio.Code.Engine" Value={quoteattr(m["engines"]["vscode"])}/>\n'
        f'<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value={quoteattr(m["extensionKind"][0])}/>\n'
        '</Properties></Metadata>\n'
        '<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/>\n'
        '<Assets>' + '\n'.join(assets_xml) + '</Assets></PackageManifest>'
    )

    with zipfile.ZipFile(dest, 'w') as z:
        put(z, '[Content_Types].xml', content_types_xml)
        put(z, 'extension.vsixmanifest', manifest_xml)
        for f in runtime:
            rel = f.relative_to(folder).as_posix()
            put(z, 'extension/' + rel, f.read_bytes())
        for f in docs:
            put(z, 'extension/' + f.name, f.read_bytes())

    with zipfile.ZipFile(dest) as z:
        assert z.testzip() is None
        for entry_name in z.namelist():
            assert '\\' not in entry_name, f'Backslash in VSIX entry: {entry_name}'
            assert '__pycache__' not in entry_name and not entry_name.endswith('.pyc'), f'Excluded cache in VSIX: {entry_name}'
            assert not entry_name.startswith(('worker/', 'extension/worker/')), f'Legacy worker in VSIX: {entry_name}'
        for name in ('[Content_Types].xml', 'extension.vsixmanifest'):
            ElementTree.fromstring(z.read(name))
        for f in runtime:
            rel = f.relative_to(folder).as_posix()
            assert z.read('extension/' + rel) == f.read_bytes()
        for f in docs:
            assert z.read('extension/' + f.name) == f.read_bytes()

    scripts = collect_scripts(repo_root)
    with zipfile.ZipFile(source, 'w') as z:
        for f in runtime:
            put(z, base + '/' + f.as_posix(), f.read_bytes())
        for f in docs:
            put(z, base + '/' + f.as_posix(), f.read_bytes())
        for f in scripts:
            rel = f.relative_to(repo_root).as_posix()
            put(z, base + '/' + rel, f.read_bytes())

    checksums = out / (base + '.sha256')
    checksums.write_text(
        ''.join(
            hashlib.sha256(f.read_bytes()).hexdigest() + '  ' + f.name + '\n'
            for f in (dest, source)
        ),
        encoding='utf-8',
        newline='\n',
    )
    print(dest.as_posix(), source.as_posix(), checksums.as_posix(), sep='\n')


if __name__ == '__main__':
    main()
