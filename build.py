from pathlib import Path
import json, zipfile
out = Path('dist')
out.mkdir(exist_ok=True)
for folder in map(Path,['local']):
    m=json.loads((folder/'package.json').read_text())
    dest=out/(m['name']+'-'+m['version']+'.vsix')
    with zipfile.ZipFile(dest,'w',zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+''.join(f'<Default Extension="{ext}" ContentType="{mime}"/>' for ext,mime in {'json':'application/json','js':'application/javascript','vsixmanifest':'text/xml','svg':'image/svg+xml','html':'text/html','md':'text/markdown'}.items())+'</Types>')
        z.writestr('extension.vsixmanifest',f"""<?xml version="1.0" encoding="utf-8"?>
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
        for f in folder.iterdir():
            if f.suffix in ['.json','.js','.svg','.html','.py']:
                z.write(f,'extension/'+f.name)
        z.write('README.md','extension/README.md')
    print(dest)
