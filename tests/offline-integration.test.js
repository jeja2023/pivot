'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const { backupPaths, createBackupBundle, verifyBackupBundle, unpackBackupBundle } = require('../server/services/offline-backup-bundle');
const { mcpOutboundOptions } = require('../server/services/mcp-managed-outbound');
const { sanitizeSvg } = require('../server/services/document-rendering/image-renderer');
const { renderDocumentIr } = require('../server/services/document-rendering');
const { auditReportIr } = require('../server/services/tool-result-artifacts');
const { previewSkillSource } = require('../server/services/agent-skill-authoring');
const { main: exportOfflineTools, renderComposeForToolsImage } = require('../scripts/offline_tools_release');

test('离线包使用指定镜像并拒绝注入或不匹配的 Compose 配置', () => {
    const compose = 'services:\n  offline-tools:\n    image: pivot-offline-tools:1.0.0\n';
    assert.match(renderComposeForToolsImage(compose, 'pivot-offline-tools:review-20261029'), /image: pivot-offline-tools:review-20261029/);
    assert.throws(() => renderComposeForToolsImage(compose, 'bad:tag\n    privileged: true'), /镜像/);
    assert.throws(() => renderComposeForToolsImage('services: {}', 'pivot-offline-tools:review-20261029'), /Compose/);
});

test('无效镜像标签在创建离线包之前被拒绝', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-offline-export-test-'));
    const output = path.join(root, 'bundle');
    try {
        await assert.rejects(exportOfflineTools(['--export', output, '--tools-image=bad:tag\n    privileged: true']), /镜像/);
        await assert.rejects(fs.access(output), error => error.code === 'ENOENT');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('离线包校验兼容旧包和包含一键安装脚本的新包', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-offline-manifest-test-'));
    const names = ['image-1.tar', 'image-2.tar', 'image-3.tar', 'docker-compose.tools.yml', 'requirements.lock', 'verify_bundle.py'];
    try {
        const entries = [];
        for (const name of [...names, 'install_bundle.py']) {
            await fs.writeFile(path.join(root, name), name);
            entries.push({ path: name, sha256: crypto.createHash('sha256').update(name).digest('hex') });
        }
        const manifest = { version: 1, images: [{}, {}, {}], files: entries.slice(0, 6) };
        await fs.writeFile(path.join(root, 'bom.json'), JSON.stringify(manifest));
        await exportOfflineTools(['--verify', root]);
        manifest.files = entries;
        await fs.writeFile(path.join(root, 'bom.json'), JSON.stringify(manifest));
        await exportOfflineTools(['--verify', root]);
        await fs.writeFile(path.join(root, 'install_bundle.py'), 'changed');
        await assert.rejects(exportOfflineTools(['--verify', root]), /校验失败/);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('技能不得把能力登记裸名误认为连接器执行入口', () => {
    const markdown = '---\nid: read-source\nname: read-source\nversion: 1.0.0\nschemaVersion: 1\ncapabilities: [filesystem.read_workspace]\ntools: [workspace.read]\ninputs: {}\noutputs: {}\n---\n只读授权源码。';
    assert.equal(previewSkillSource(markdown).valid, false);
    assert.equal(previewSkillSource(markdown.replace('tools: [workspace.read]', 'tools: [mcp.0.workspace.read]')).valid, true);
});

test('全局连接委托只放行数据库核验过的固定端点并遵守任务网络策略', async () => {
    const lookup = dns.lookup;
    dns.lookup = async () => [{ address: '10.20.30.40', family: 4 }];
    const server = { id: 42, base_url: 'http://offline-tools:8501/mcp' };
    const user = { id: 2, role: 'user' };
    try {
        const approved = async () => ({ ...server, user_id: null, status: 'active' });
        await assert.rejects(mcpOutboundOptions(server, user, { requireNetworkPolicy: true }, approved), /网络白名单/);
        const guard = await mcpOutboundOptions(server, user, {}, approved);
        await guard.assertUrl(server.base_url);
        await assert.rejects(guard.assertUrl('http://offline-tools:8501/other'), /登记端点/);
        const denied = await mcpOutboundOptions(server, user, {}, async () => ({ ...server, user_id: 2, status: 'active' }));
        await assert.rejects(denied.assertUrl(server.base_url));
        const revoked = await mcpOutboundOptions(server, user, {}, async () => null);
        await assert.rejects(revoked.assertUrl(server.base_url));
        const restricted = await mcpOutboundOptions(server, user, { networkPolicy: { allowed_origins: ['http://other:8501'], allowed_ports: [8501] } }, approved);
        await assert.rejects(restricted.assertUrl(server.base_url), /白名单/);
        const metadata = { id: 42, base_url: 'http://169.254.169.254/mcp' };
        const sensitive = await mcpOutboundOptions(metadata, user, {}, async () => ({ ...metadata, user_id: null, status: 'active' }));
        await assert.rejects(sensitive.assertUrl(metadata.base_url));
    } finally { dns.lookup = lookup; }
});

test('独立密钥加密备份校验、解包与旧版读取一致，错误密钥及不完整备份不能通过', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-sealed-backup-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const env = { DATA_DIR: path.join(root, 'data'), PIVOT_UPLOAD_DIR: path.join(root, 'uploads') };
    const sources = backupPaths(env, root);
    const output = path.join(root, 'backup'), plain = path.join(root, 'restored');
    const keyFile = path.join(root, 'offline.key'), wrong = path.join(root, 'other.key');
    for (const key of [keyFile, wrong]) await fs.writeFile(key, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    for (const source of [sources.cas, sources.uploads, sources['critical-writes']]) {
        await fs.mkdir(path.join(source, '内容'), { recursive: true });
        await fs.writeFile(path.join(source, '内容', '测试.txt'), '恢复样本');
    }
    await createBackupBundle({ output, keyFile, env, maintenanceConfirmed: true, dumpDatabase: file => fs.writeFile(file, '数据库样本') });
    assert.equal((await verifyBackupBundle(output, { keyFile })).version, 4);
    await assert.rejects(verifyBackupBundle(output), /密钥/);
    await assert.rejects(verifyBackupBundle(output, { keyFile: wrong }));
    for (const name of await fs.readdir(output)) {
        assert.match(name, /[.]sealed$/);
        assert.doesNotMatch(await fs.readFile(path.join(output, name), 'utf8'), /恢复样本|数据库样本|测试.txt/);
    }
    await unpackBackupBundle(output, { keyFile, output: plain });
    assert.equal((await verifyBackupBundle(plain)).version, 3);
    assert.equal(await fs.readFile(path.join(plain, 'database.dump'), 'utf8'), '数据库样本');
    assert.equal(await fs.readFile(path.join(plain, 'critical-writes', '内容', '测试.txt'), 'utf8'), '恢复样本');
    await assert.rejects(unpackBackupBundle(output, { keyFile, output: plain }), { code: 'EEXIST' });
    await fs.appendFile(path.join(output, '0000000000.sealed'), '损坏');
    await assert.rejects(verifyBackupBundle(output, { keyFile }));
    const failed = path.join(root, 'failed');
    await assert.rejects(unpackBackupBundle(output, { keyFile, output: failed }));
    await fs.access(path.join(failed, 'incomplete'));
    await assert.rejects(fs.access(path.join(failed, 'database.dump')));
});

test('备份解析真实配置并校验完整包，拒绝未确认维护与篡改文件', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-backup-test-'));
    const env = { DATA_DIR: path.join(root, 'data'), PIVOT_UPLOAD_DIR: path.join(root, 'uploads') };
    const sources = backupPaths(env, root);
    try {
        for (const source of Object.values(sources)) { await fs.mkdir(source, { recursive: true }); await fs.writeFile(path.join(source, 'example.txt'), '恢复凭据'); }
        const options = { output: path.join(root, 'backup'), env, maintenanceConfirmed: true, dumpDatabase: target => fs.writeFile(target, '隔离测试数据库转储') };
        await assert.rejects(createBackupBundle({ ...options, maintenanceConfirmed: false }), /维护窗口/);
        await createBackupBundle(options);
        const manifest = await verifyBackupBundle(options.output);
        assert.equal(manifest.version, 3);
        assert.equal(manifest.files.length, Object.keys(sources).length + 1);
        assert.equal(manifest.files.some(item => item.path === 'cas/example.txt'), true);
        for (const name of ['document-processing', 'analysis', 'agent-blobs', 'agent-runtime-packs', 'agent-skills', 'critical-writes']) {
            assert.equal(manifest.files.some(item => item.path === `${name}/example.txt`), true);
        }
        await fs.writeFile(path.join(options.output, 'uploads/example.txt'), '已篡改');
        await assert.rejects(verifyBackupBundle(options.output), /校验失败/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('备份明确记录缺失目录，排除临时文件并兼容旧清单', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-backup-scope-'));
    const env = { DATA_DIR: path.join(root, 'data'), PIVOT_UPLOAD_DIR: path.join(root, 'uploads') };
    const sources = backupPaths(env, root);
    try {
        await fs.mkdir(sources.cas, { recursive: true });
        await fs.mkdir(sources.uploads, { recursive: true });
        await fs.mkdir(path.join(sources.analysis, 'tmp'), { recursive: true });
        await fs.writeFile(path.join(sources.analysis, 'tmp', 'temporary.txt'), '不纳入备份');
        await fs.mkdir(path.join(sources.analysis, 'datasets'), { recursive: true });
        await fs.writeFile(path.join(sources.analysis, 'datasets', 'preserved.bin'), '分析数据');
        const output = path.join(root, 'backup');
        const manifest = await createBackupBundle({ output, env, maintenanceConfirmed: true, dumpDatabase: file => fs.writeFile(file, 'database') });
        assert.equal(manifest.sources.analysis, 'included');
        assert.equal(manifest.sources['document-processing'], 'absent');
        assert.equal(manifest.files.some(item => item.path.includes('/tmp/')), false);
        assert.equal(manifest.files.some(item => item.path === 'analysis/datasets/preserved.bin'), true);
        await verifyBackupBundle(output);
        await assert.rejects(createBackupBundle({ output: path.join(root, 'nested'), env: { ...env, PIVOT_ANALYSIS_DIR: sources.cas }, maintenanceConfirmed: true, dumpDatabase: file => fs.writeFile(file, 'database') }), /相互包含/);
        await fs.rm(path.join(output, 'agent-skills'), { recursive: true });
        await assert.rejects(verifyBackupBundle(output), /ENOENT|目录缺失/);
        await fs.mkdir(path.join(output, 'agent-skills'));
        await fs.writeFile(path.join(output, 'agent-skills', 'unlisted'), '额外内容');
        await assert.rejects(verifyBackupBundle(output), /未登记/);
        await fs.rm(path.join(output, 'agent-skills', 'unlisted'));
        await assert.rejects(createBackupBundle({ output: path.join(root, 'missing'), env: { ...env, PIVOT_DOCUMENT_PROCESSING_DIR: path.join(root, 'missing-docs') }, maintenanceConfirmed: true, dumpDatabase: file => fs.writeFile(file, 'database') }), error => error.code === 'ENOENT');
        const legacy = path.join(root, 'legacy');
        await fs.mkdir(legacy);
        await fs.writeFile(path.join(legacy, 'database.dump'), 'database');
        const crypto = require('node:crypto');
        const sha256 = crypto.createHash('sha256').update('database').digest('hex');
        await fs.writeFile(path.join(legacy, 'manifest.json'), JSON.stringify({ version: 1, files: [{ path: 'database.dump', bytes: 8, sha256 }] }));
        assert.equal((await verifyBackupBundle(legacy)).version, 1);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('自定义技能目录进入完整备份并可恢复读取，显式目录缺失时拒绝备份', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-skill-backup-'));
    const env = { DATA_DIR: path.join(root, 'data'), PIVOT_UPLOAD_DIR: path.join(root, 'uploads'), AGENT_SKILL_ROOT: path.join(root, 'custom-skills') };
    const sources = backupPaths(env, root);
    try {
        assert.equal(sources['agent-skills'], env.AGENT_SKILL_ROOT);
        for (const directory of [sources.cas, sources.uploads]) await fs.mkdir(directory, { recursive: true });
        const JSZip = require('jszip'), zip = new JSZip();
        zip.file('SKILL.json', JSON.stringify({ id: 'backup-skill', name: 'backup-skill', version: '1.0.0', files: ['references/rules.md'] }));
        zip.file('references/rules.md', '恢复后必须完整保留');
        const zipFile = path.join(root, 'skill.zip');
        await fs.writeFile(zipFile, await zip.generateAsync({ type: 'nodebuffer' }));
        const installed = await require('../server/services/agent-skill-packages').installSkillPackage(zipFile, { installRoot: sources['agent-skills'], requireSignature: false });
        const { applicationRoots } = require('../server/services/common-recovery-files');
        assert.ok((await applicationRoots(env, root)).roots.includes(env.AGENT_SKILL_ROOT));
        const output = path.join(root, 'backup');
        const options = { output, env, maintenanceConfirmed: true, dumpDatabase: file => fs.writeFile(file, '隔离测试数据库转储') };
        const manifest = await createBackupBundle(options);
        assert.equal(manifest.sources['agent-skills'], 'included');
        assert.ok(manifest.files.some(item => item.path.endsWith('/references/rules.md')));
        await verifyBackupBundle(output);
        const restored = path.join(root, 'restored-skills');
        await fs.cp(path.join(output, 'agent-skills'), restored, { recursive: true });
        const pack = await require('../server/services/agent-skill-resources').readInstalledSkillResources(path.join(restored, 'sha256', installed.contentDigest), { root: restored });
        assert.equal(pack.entries.find(item => item.name === 'references/rules.md').data.toString('utf8'), '恢复后必须完整保留');
        await assert.rejects(createBackupBundle({ ...options, output: path.join(root, 'failed'), env: { ...env, AGENT_SKILL_ROOT: path.join(root, 'missing-skills') } }), error => error.code === 'ENOENT');
        await assert.rejects(applicationRoots({ ...env, AGENT_SKILL_ROOT: path.join(root, 'missing-skills') }, root), error => error.code === 'ENOENT');
        assert.equal((await applicationRoots({ ...env, AGENT_SKILL_ROOT: path.join(root, 'missing-skills') }, root, { allowMissing: true })).aliases['agent-skills'].absent, true);
        await assert.rejects(fs.stat(path.join(root, 'failed')), error => error.code === 'ENOENT');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('图形拒绝脚本、外部资源和异常结构，安全矢量与 PNG 导出均可用', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="green"/></svg>';
    assert.match(sanitizeSvg(svg), /rect/);
    assert.match(sanitizeSvg(svg.replace('<rect', '<style>@keyframes dash{to{stroke-dashoffset:0;}}</style><rect')), /keyframes/);
    for (const unsafe of ['<svg><script>alert(1)</script></svg>', '<svg onload="alert(1)"></svg>', '<svg><use href="https://example.com/a"/></svg>', '<svg><style>@import "https://example.com/a";</style></svg>']) assert.throws(() => sanitizeSvg(unsafe));
    const ir = { ir_version: '1', doc_type: 'report', meta: { title: '流程图' }, blocks: [{ type: 'image', asset_ref: 'artifact-cas://0123456789abcdef' }] };
    const result = await renderDocumentIr(ir, 'png', { imageResolver: async () => Buffer.from(svg) });
    await assert.rejects(renderDocumentIr(ir, 'png', { imageResolver: async () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><use href="file:///etc/passwd"/></svg>') }), /外部资源/);
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.buffer.subarray(1, 4).toString(), 'PNG');
    const report = await renderDocumentIr(auditReportIr({ status: 'completed', issues: [{ line: 1, column: 1, target: '<script>', risk: 'high', description: '风险' }] }), 'html');
    assert.match(report.buffer.toString(), /&lt;script&gt;/);
    assert.doesNotMatch(report.buffer.toString(), /<script>/);
});
