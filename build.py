"""Build deterministic VSIX and source archives without external dependencies."""
import hashlib
import json
import zipfile
from pathlib import Path
from xml.etree import ElementTree

out = Path('dist')
out.mkdir(exist_ok=True)
folder = Path('local')
m = json.loads((folder/'package.json').read_text())
base = m['name'] + '-' + m['version']
dest = out / (base+'.vsix')
source = out / (base+'-source.zip')
docs = [Path('README.md'),Path('THIRD_PARTY_NOTICES.md')]
if not docs[0].read_text().startswith('# '+m['displayName']+' '+m['version']+'\n') or dest.name not in docs[0].read_text():
    raise ValueError('Update README version and installation filename')
runtime = [folder/name for name in (
    'workspace.js operations.js sessions.js relay.js background.js worktrees.js chat.html checkpoints.js client.js command-rule.js conflicts.js drop.js extension.js '
    'history.js katex.css katex.js icon.svg maintenance.js migrate-history.js marked.js package.json paste.js remote.js snapshot.py trace.js tree.js tree-view.js versions.js'
).split()]

def put(z, name, data):
    info = zipfile.ZipInfo(name)
    info.external_attr = 0o100644 << 16
    z.writestr(info,data,compress_type=zipfile.ZIP_DEFLATED)

with zipfile.ZipFile(dest,'w') as z:
    put(z, '[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+''.join(f'<Default Extension="{ext}" ContentType="{mime}"/>' for ext,mime in {'json':'application/json','js':'application/javascript','vsixmanifest':'text/xml','svg':'image/svg+xml','html':'text/html','md':'text/markdown','py':'text/x-python','css':'text/css'}.items())+'</Types>')
    put(z, 'extension.vsixmanifest',f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
<Metadata>
<Identity Language="en-US" Id="{m['name']}" Version="{m['version']}" Publisher="{m['publisher']}"/>
<DisplayName>{m['displayName']}</DisplayName><Description>{m['description']}</Description>
<Categories>Other</Categories><Properties>
<Property Id="Microsoft.VisualStudio.Code.Engine" Value="{m['engines']['vscode']}"/>
<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="{m['extensionKind'][0]}"/>
</Properties></Metadata>
<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/>
<Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/></Assets></PackageManifest>""")
    for f in runtime + docs:
        put(z,'extension/'+f.name,f.read_bytes())

with zipfile.ZipFile(dest) as z:
    assert z.testzip() is None
    for name in ('[Content_Types].xml','extension.vsixmanifest'):
        ElementTree.fromstring(z.read(name))
    for f in runtime + docs:
        assert z.read('extension/'+f.name) == f.read_bytes()

scripts = [Path(f) for f in (
    'build.py check.sh verify.sh probe.js test.js test-approval.js test-ui.js test-drop.js '
    'test-trace.js test-resume.js test-model.js test-parallel.js test-worktrees.js test-paste.js test-host.js test-conflicts.py test-recovery.py test-browser.py'
).split()]
with zipfile.ZipFile(source,'w') as z:
    for f in runtime + docs + scripts:
        put(z,base+'/'+str(f),f.read_bytes())

checksums = out / (base+'.sha256')
checksums.write_text(''.join(hashlib.sha256(f.read_bytes()).hexdigest()+'  '+f.name+'\n'
                             for f in (dest,source)))
print(dest,source,checksums,sep='\n')
