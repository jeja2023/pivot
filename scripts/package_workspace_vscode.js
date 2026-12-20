'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const JSZip = require('jszip');

async function main() {
    const root = path.resolve(__dirname, '..');
    const source = path.join(root, 'desktop/vscode');
    const meta = require('../desktop/vscode/package.json');
    const zip = new JSZip();
    for (const name of ['package.json', 'extension.js', 'bridge.js']) {
        zip.file('extension/' + name, await fs.readFile(path.join(source, name)));
    }
    zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="json" ContentType="application/json"/>
<Default Extension="js" ContentType="application/javascript"/>
<Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>`);
    zip.file('extension.vsixmanifest', `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
<Metadata>
<Identity Language="zh-CN" Id="${meta.name}" Version="${meta.version}" Publisher="${meta.publisher}"/>
<DisplayName>${meta.displayName}</DisplayName><Description>${meta.description}</Description>
<Categories>Other</Categories>
<Properties>
<Property Id="Microsoft.VisualStudio.Code.Engine" Value="${meta.engines.vscode}"/>
<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui"/>
</Properties>
</Metadata>
<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
<Dependencies/>
<Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/></Assets>
</PackageManifest>`);
    const output = path.join(root, 'artifacts', meta.name + '-' + meta.version + '.vsix');
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    console.log('本机编辑器扩展已打包。', path.relative(root, output));
}

main().catch(() => { console.error('扩展打包失败，请确认源码完整及制品目录可写。'); process.exitCode = 1; });
