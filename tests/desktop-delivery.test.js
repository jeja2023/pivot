const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const identity = require('../desktop/device-identity');
const { validateOutputDirectory, writeDeliveryFile } = require('../desktop/local-output');

function createMockSafeStorage(available = true) {
    return {
        isEncryptionAvailable: () => available,
        encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`, 'utf8'),
        decryptString: buffer => {
            const raw = Buffer.from(buffer).toString('utf8');
            if (!raw.startsWith('enc:')) throw new Error('无效密文');
            return Buffer.from(raw.slice(4), 'base64').toString('utf8');
        }
    };
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('desktop/device-identity: safeStorage 不可用时拒绝启用，可用时持久化设备密钥并支持验签', () => {
    const userDataDir = makeTempDir('pivot-identity-');
    try {
        identity.configureDeviceIdentity({ safeStorage: createMockSafeStorage(false), userDataDir });
        assert.throws(() => identity.getDeviceId(), error => error.code === 'DELIVERY_SAFE_STORAGE_UNAVAILABLE');
        const unavailable = identity.getIdentityStatus();
        assert.equal(unavailable.available, false);

        identity.configureDeviceIdentity({ safeStorage: createMockSafeStorage(true), userDataDir });
        const deviceId = identity.getDeviceId();
        assert.match(deviceId, /^desktop-[a-f0-9]{24}$/);
        const pubPem = identity.getPublicKeyPem();
        const payload = `connector:nonce123:${deviceId}`;
        const signature = identity.signPayload(payload);
        const key = crypto.createPublicKey(pubPem);
        assert.equal(crypto.verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signature, 'base64')), true);

        // 重置内存缓存后从磁盘恢复同一设备身份
        identity.configureDeviceIdentity({ safeStorage: createMockSafeStorage(true), userDataDir });
        assert.equal(identity.getDeviceId(), deviceId);
        assert.equal(identity.getPublicKeyPem(), pubPem);
    } finally {
        identity.resetForTests();
        fs.rmSync(userDataDir, { recursive: true, force: true });
    }
});

test('desktop/local-output: 拒绝磁盘根、用户主目录及系统目录，原子写入并在摘要不匹配时清理临时文件', async () => {
    const root = makeTempDir('pivot-local-output-');
    const safeDir = path.join(root, 'exports');
    fs.mkdirSync(safeDir);
    try {
        const parsedRoot = path.parse(safeDir).root;
        assert.throws(() => validateOutputDirectory(parsedRoot), error => error.code === 'DELIVERY_GRANT_ROOT_DENIED');
        assert.throws(() => validateOutputDirectory(root, { homeDir: root }), error => error.code === 'DELIVERY_GRANT_HOME_DENIED');

        const content = Buffer.from('受控本地保存内容', 'utf8');
        const digest = crypto.createHash('sha256').update(content).digest('hex');
        const written = await writeDeliveryFile({
            directory: safeDir,
            filename: '报告.txt',
            expectedDigest: digest,
            source: content
        });
        assert.equal(written.filename, '报告.txt');
        assert.equal(written.digest, digest);
        assert.equal(fs.readFileSync(written.targetPath, 'utf8'), '受控本地保存内容');

        // 默认不覆盖同名文件
        const second = await writeDeliveryFile({
            directory: safeDir,
            filename: '报告.txt',
            expectedDigest: digest,
            source: content
        });
        assert.equal(second.filename, '报告 (2).txt');

        // 摘要不匹配时拒绝写入并清理临时文件
        await assert.rejects(
            () => writeDeliveryFile({ directory: safeDir, filename: '损坏.txt', expectedDigest: '0'.repeat(64), source: content }),
            error => error.code === 'DELIVERY_DIGEST_MISMATCH'
        );
        assert.equal(fs.readdirSync(safeDir).some(name => name.endsWith('.tmp')), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
