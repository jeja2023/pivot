'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('P11: 迁移检查一次性加载已应用集合且默认设置支持单条批量插入', async t => {
    const { loadPgMigrationIds } = require('../server/db/migrations/runner');
    let selectCount = 0;
    const fakeClient = {
        async query(sql) {
            selectCount += 1;
            assert.match(sql, /SELECT id FROM schema_migrations/);
            return { rows: [{ id: '202612270001_artifact_share_tokens' }, { id: '027-workflow-templates' }] };
        }
    };
    const ids = await loadPgMigrationIds(fakeClient);
    assert.equal(selectCount, 1);
    assert.equal(ids.has('202612270001_artifact_share_tokens'), true);
    assert.equal(ids.has('202610140002_agent_workflow_templates'), true);

    const { ensureAppSettingsBatchAsync, getAppSettingValue } = require('../server/services/app-settings');
    const key1 = `test_batch_a_${crypto.randomUUID().slice(0, 8)}`;
    const key2 = `test_batch_b_${crypto.randomUUID().slice(0, 8)}`;
    t.after(async () => {
        await execute('DELETE FROM app_settings WHERE key IN (?, ?)', [key1, key2]);
    });
    const res = await ensureAppSettingsBatchAsync([
        [key1, 'first'],
        [key1, 'duplicate_ignored'],
        [key2, 'second']
    ]);
    assert.equal(res.count, 2);
    assert.equal(getAppSettingValue(key1), 'first');
    assert.equal(getAppSettingValue(key2), 'second');
    // 再次批量插入不得覆盖已有值
    await ensureAppSettingsBatchAsync([[key1, 'overwritten']]);
    assert.equal(getAppSettingValue(key1), 'first');
});

test('P12: rate_limit_counters 已启用 fillfactor=70 且清理任务改为 15 分钟周期加咨询锁', async () => {
    const rel = await queryOne(`
        SELECT c.reloptions
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = 'rate_limit_counters'
    `);
    assert.ok(Array.isArray(rel?.reloptions) && rel.reloptions.includes('fillfactor=70'));

    const maintenance = read('server/services/maintenance.js');
    assert.match(maintenance, /tasks\.every\(15 \* 60 \* 1000,[\s\S]*withPgAdvisoryJobLock\('rate-limit-cleanup'/);
    assert.match(maintenance, /cleanupRateLimitCounters\(\{ olderThanMs: 60 \* 60 \* 1000 \}\)/);
});

test('F8: cleanupExpiredAgentBlobs 仅删除过期且非活跃任务的产物并保留活跃与超长目录', async t => {
    const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'pivot-blob-gc-'));
    const prevDir = process.env.AGENT_BLOB_DIR;
    process.env.AGENT_BLOB_DIR = tmpBase;
    t.after(async () => {
        if (prevDir === undefined) delete process.env.AGENT_BLOB_DIR;
        else process.env.AGENT_BLOB_DIR = prevDir;
        await fsp.rm(tmpBase, { recursive: true, force: true });
    });

    const activeRunId = 'run-active-1';
    const deletedRunId = 'run-deleted-1';
    const longRunId = 'r'.repeat(80);
    const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const hashA = 'a'.repeat(64) + '.json';
    const hashB = 'b'.repeat(64) + '.json';
    const hashC = 'c'.repeat(64) + '.json';
    const hashD = 'd'.repeat(64) + '.json';

    for (const [dir, file] of [
        [activeRunId, hashA],
        [deletedRunId, hashB],
        ['unassigned', hashC],
        [longRunId, hashD]
    ]) {
        const fullDir = path.join(tmpBase, dir);
        await fsp.mkdir(fullDir, { recursive: true });
        const filePath = path.join(fullDir, file);
        await fsp.writeFile(filePath, '{}', 'utf8');
        await fsp.utimes(filePath, oldTime, oldTime);
    }

    const { cleanupExpiredAgentBlobs } = require('../server/services/agent-blob-store');
    const result = await cleanupExpiredAgentBlobs({
        retentionDays: 30,
        queryFn: async () => [{ id: activeRunId }]
    });
    assert.equal(result.deletedFiles, 2);
    assert.equal(result.removedDirs, 1);

    assert.equal(fs.existsSync(path.join(tmpBase, activeRunId, hashA)), true);
    assert.equal(fs.existsSync(path.join(tmpBase, longRunId, hashD)), true);
    assert.equal(fs.existsSync(path.join(tmpBase, deletedRunId, hashB)), false);
    assert.equal(fs.existsSync(path.join(tmpBase, 'unassigned', hashC)), false);

    const gcSource = read('server/services/storage-gc.js');
    assert.match(gcSource, /DELETE FROM knowledge_doc_tags WHERE doc_id IN/);
    assert.match(gcSource, /status = 'failed' AND updated_at >=/);
    const maintenance = read('server/services/maintenance.js');
    assert.match(maintenance, /cleanupExpiredAgentBlobs/);
    assert.match(maintenance, /pruneExpiredSourceStageFiles/);
});

test('F11 与 P7: 发送前压缩等待超时会主动中止新建任务且共享单个 MutationObserver 按帧合批', async () => {
    const compactionSource = read('server/services/chat-context-compaction.js');
    assert.match(compactionSource, /if \(started && !job\.tracked && job\.controller && !job\.controller\.signal\.aborted\) \{\s*job\.controller\.abort\(\);/);
    assert.match(compactionSource, /if \(signal\.aborted && !options\.force\) \{[\s\S]*job\.status = 'cancelled'/);

    let observerInstances = 0;
    let disconnectCount = 0;
    let rafCallbacks = [];
    let notify = null;
    const fakeContainer = { nodeType: 1 };
    class FakeMutationObserver {
        constructor(cb) {
            observerInstances += 1;
            notify = cb;
        }
        observe() {}
        disconnect() { disconnectCount += 1; }
    }
    const raf = cb => { rafCallbacks.push(cb); return rafCallbacks.length; };
    const caf = () => {};
    const sandbox = {
        window: {
            MutationObserver: FakeMutationObserver,
            requestAnimationFrame: raf,
            cancelAnimationFrame: caf
        },
        requestAnimationFrame: raf,
        cancelAnimationFrame: caf,
        document: { documentElement: {} },
        console,
        setTimeout,
        clearTimeout,
        Date,
        Map,
        Set,
        WeakMap
    };
    sandbox.window.window = sandbox.window;
    vm.runInNewContext(read('client/chat/pivot-core.js'), sandbox);
    let callsA = 0;
    let callsB = 0;
    const unsubA = sandbox.window.Pivot.observeMessageContainer(fakeContainer, () => { callsA += 1; });
    const unsubB = sandbox.window.Pivot.observeMessageContainer(fakeContainer, () => { callsB += 1; });
    assert.equal(observerInstances, 1);

    // 同一帧内连续触发多次 DOM 变更仅执行一轮回调
    notify();
    notify();
    notify();
    assert.equal(callsA, 0);
    assert.equal(callsB, 0);
    const frame = rafCallbacks.shift();
    frame();
    assert.equal(callsA, 1);
    assert.equal(callsB, 1);

    unsubA();
    assert.equal(disconnectCount, 0);
    unsubB();
    assert.equal(disconnectCount, 1);

    for (const rel of ['client/chat/chat-ux-advanced.js', 'client/chat/chat-ux-interactions.js', 'client/chat/chat-ux-layout.js']) {
        assert.match(read(rel), /window\.Pivot\.observeMessageContainer\(/);
    }
    const viewer = read('client/chat/presentation-viewer.js');
    assert.match(viewer, /function syncRootObserver\(\)/);
    assert.match(viewer, /registry\.size === 0 && rootObserver/);
});
