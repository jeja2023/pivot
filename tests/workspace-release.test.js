'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { sign } = require('../scripts/lib/ppt_master_release');
const { verifyRelease } = require('../scripts/verify_workspace_release');
const { inspectWorkspaceChecks } = require('../desktop/workspace-check');

test('统一发布清单核对多份归档、入口及签名模式，拒绝替换归档和重用旧签名', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-worker-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const manifestPath = path.join(dir, 'worker-trust.json');
    const archives = ['workspace.tar', 'workspace-2.tar'].map((file, index) => {
        const id = 'sha256:' + String(index).repeat(64);
        fs.writeFileSync(path.join(dir, file), file);
        return { id, configId: id, platform: 'linux/amd64', file, sha256: crypto.createHash('sha256').update(file).digest('hex') };
    });
    const manifest = { version: 1, development: true, archiveSha256: archives[0].sha256, archives,
        images: archives.map(entry => ({ image: entry.id, commands: ['pivot-workspace-runner'] })) };
    const signed = sign(manifest, keys.privateKey);
    const write = body => fs.writeFileSync(manifestPath, JSON.stringify(body));
    write(signed);
    const env = { PIVOT_AGENT_WORKSPACE_WORKER_IMAGE: archives[0].id, PIVOT_CAPABILITY_WORKER_ENABLED: 'true',
        PIVOT_CAPABILITY_WORKER_SIGNATURE_REQUIRED: 'true', PIVOT_CAPABILITY_WORKER_TRUSTED_MANIFEST: manifestPath,
        PIVOT_CAPABILITY_WORKER_SIGNING_PUBLIC_KEY: publicKey };
    assert.equal(inspectWorkspaceChecks(env).development, true);
    assert.equal(inspectWorkspaceChecks({ ...env, NODE_ENV: 'production' }).configured, false);
    await assert.rejects(verifyRelease(dir, publicKey), /演练签名/);
    assert.equal((await verifyRelease(dir, publicKey, true)).archives.length, 2);
    write({ ...signed, development: false });
    await assert.rejects(verifyRelease(dir, publicKey), { code: 'CAPABILITY_WORKER_SIGNATURE_INVALID' });
    write(sign({ ...manifest, development: false }, keys.privateKey));
    assert.equal(inspectWorkspaceChecks({ ...env, NODE_ENV: 'production' }).signed, true);
    assert.ok((await verifyRelease(dir, publicKey)).verified);
    fs.writeFileSync(path.join(dir, archives[1].file), '变更');
    await assert.rejects(verifyRelease(dir, publicKey), /workspace-2.tar/);
});
