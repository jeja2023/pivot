'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createContentStore } = require('../server/services/content-addressed-files');

test('P1: removeStorageFiles 批量删除并按目录合并 syncDirectory，报告缺失失败项', async t => {
    const tmpBase = await fsp.mkdtemp(path.join(process.env.PIVOT_TEST_TMP_ROOT || os.tmpdir(), 'pivot-batch-rm-'));
    t.after(async () => {
        await fsp.rm(tmpBase, { recursive: true, force: true });
    });

    const store = createContentStore({ rootResolver: () => tmpBase, durable: true, errorPrefix: 'TEST' });
    const ids = Array.from({ length: 20 }, () => crypto.randomUUID());
    for (const id of ids) {
        const temp = await store.writeBufferToTemp(Buffer.from(`payload-${id}`));
        await store.promoteTempToStorage(temp, `auditLogs/${id}.json`);
    }
    const missingId = crypto.randomUUID();
    const res = await store.removeStorageFiles([
        ...ids.map(id => `auditLogs/${id}.json`),
        `auditLogs/${missingId}.json`
    ]);
    assert.equal(res.removed, 20);
    assert.equal(res.failed, 1);
    assert.deepEqual(res.failedKeys, [`auditLogs/${missingId}.json`]);
    for (const id of ids) {
        assert.equal(fs.existsSync(path.join(tmpBase, 'auditLogs', `${id}.json`)), false);
    }
});

test('P1: critical-write-journal removeBatch 严格校验标识并接入 db-write-queue 批刷新', async () => {
    const journal = require('../server/services/critical-write-journal');
    await assert.rejects(() => journal.removeBatch('invalidKind', [crypto.randomUUID()]), /未登记/);
    await assert.rejects(() => journal.removeBatch('auditLogs', ['../escape']), /标识无效/);

    const queueSrc = fs.readFileSync(path.join(__dirname, '..', 'server/services/db-write-queue.js'), 'utf8');
    assert.match(queueSrc, /journal\(\)\.removeBatch\(queueName, batch\.map\(item => item\.deliveryId\)\)/);
});
