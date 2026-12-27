'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const { buildRagCacheScope } = require('../server/services/rag-index');

test('P1 WAL: 并发组提交合并写入、损坏尾部容错且兼容恢复旧版单条加密 JSON', async () => {
    const journal = require('../server/services/critical-write-journal');
    const dataRoot = path.resolve(process.env.DATA_DIR, 'critical-write-journal');
    const walDir = path.join(dataRoot, 'wal');

    // 1. 并发 20 条 save 应在组提交窗口内落入同一 WAL 分段并可完整恢复
    const ids = Array.from({ length: 20 }, () => crypto.randomUUID());
    await Promise.all(ids.map((deliveryId, idx) => journal.save('auditLogs', {
        deliveryId,
        action: `wal-group-${idx}`,
        details: 'group-commit-secret-check'
    })));
    const walFiles = (await fsp.readdir(walDir)).filter(name => name.startsWith('auditLogs-') && name.endsWith('.wal'));
    assert.equal(walFiles.length, 1);
    const walPath = path.join(walDir, walFiles[0]);
    const rawWal = await fsp.readFile(walPath, 'utf8');
    assert.equal(rawWal.includes('group-commit-secret-check'), false);

    // 2. 追加未完成的损坏尾部 JSON 行，恢复时应跳过且不丢失先前已提交的 20 条记录
    await fsp.appendFile(walPath, '{"id":"truncated-tail', 'utf8');
    // 3. 写入 1 条旧版 <uuid>.json 格式记录验证平滑升级兼容
    const legacyId = crypto.randomUUID();
    const { encryptSecret } = require('../server/security');
    const legacyDir = path.join(dataRoot, 'auditLogs');
    await fsp.mkdir(legacyDir, { recursive: true });
    const legacyPath = path.join(legacyDir, `${legacyId}.json`);
    const legacyPayload = encryptSecret(
        JSON.stringify({ deliveryId: legacyId, action: 'legacy-compat', details: 'ok' }),
        `pivot.critical-write:auditLogs:${legacyId}`
    );
    await fsp.writeFile(legacyPath, legacyPayload, 'utf8');

    const recovered = [];
    const complete = await journal.recover(async (kind, item) => {
        if (kind === 'auditLogs') recovered.push(item.deliveryId);
        return true;
    });
    assert.equal(complete, true);
    assert.ok(recovered.includes(legacyId));
    for (const id of ids) assert.ok(recovered.includes(id));

    // 分批确认后再恢复，损坏尾部不能夹在两条回执之间。
    await journal.removeBatch('auditLogs', ids.slice(0, 5));
    await journal.removeBatch('auditLogs', ids.slice(5, 10));
    const retried = [];
    await journal.recover(async (_, item) => { retried.push(item.deliveryId); return true; });
    assert.deepEqual(new Set(retried), new Set([legacyId, ...ids.slice(10)]));
    const tails = await fsp.readdir(path.join(dataRoot, 'damaged-tails'));
    assert.ok(tails.length);
    assert.equal(await fsp.readFile(path.join(dataRoot, 'damaged-tails', tails.at(-1)), 'utf8'), '{"id":"truncated-tail');

    // 4. 批量确认后 WAL 分段与旧文件均应被清理
    const cleanup = await journal.removeBatch('auditLogs', [...ids.slice(10), legacyId]);
    assert.equal(cleanup.failed, 0);
    assert.equal(fs.existsSync(legacyPath), false);
    const leftoverWals = (await fsp.readdir(walDir).catch(() => [])).filter(name => name.startsWith('auditLogs-') && name.endsWith('.wal'));
    assert.equal(leftoverWals.length, 0);
});

test('完整末帧缺换行时保留正文，中部损坏时停止恢复并保留原段', async () => {
    const journal = require('../server/services/critical-write-journal');
    const dir = path.resolve(process.env.DATA_DIR, 'critical-write-journal', 'wal');
    const items = await Promise.all([1, 2, 3].map(index => journal.save('modelUsageEvents', { tokenCount: index })));
    const ids = items.map(item => item.deliveryId);
    const file = path.join(dir, (await fsp.readdir(dir)).find(name => name.startsWith('modelUsageEvents-')));
    const original = await fsp.readFile(file);
    try {
        await fsp.truncate(file, original.length - 1);
        const read = async () => {
            const result = [];
            await journal.recover(async (_, item) => { result.push(item.deliveryId); return true; });
            return result;
        };
        assert.deepEqual(await read(), ids);
        await journal.remove('modelUsageEvents', ids[0]);
        assert.deepEqual(await read(), ids.slice(1));
        const invalid = Buffer.concat([Buffer.from('部分帧\n'), original]);
        await fsp.writeFile(file, invalid);
        await assert.rejects(read(), /中部帧损坏/);
        assert.deepEqual(await fsp.readFile(file), invalid);
    } finally {
        await fsp.writeFile(file, original);
        await journal.recover(async () => true);
        await journal.removeBatch('modelUsageEvents', ids);
    }
});

test('分段确认中断时回滚半条回执，重试不会提前清除未确认项', async t => {
    const journal = require('../server/services/critical-write-journal');
    const rows = await Promise.all([1, 2, 3].map(n => journal.save('auditLogs', { action: '回执重试' + n })));
    await journal.recover(async () => true);
    const original = fsp.open;
    const hook = t.mock.method(fsp, 'open', async (name, flags, ...args) => {
        const handle = await original(name, flags, ...args);
        if (flags === 'a' && String(name).endsWith('.wal')) {
            const write = handle.write.bind(handle);
            handle.write = async buffer => {
                await write(buffer.subarray(0, 4));
                throw new Error('模拟写入中断');
            };
        }
        return handle;
    });
    const [first, second, third] = rows.map(item => item.deliveryId);
    t.after(async () => {
        await journal.recover(async () => true);
        await journal.removeBatch('auditLogs', [first, second, third]);
    });
    try {
        await assert.rejects(journal.remove('auditLogs', first), /模拟写入中断/);
    } finally { hook.mock.restore(); }
    await journal.removeBatch('auditLogs', [first, first]);
    const pending = [];
    await journal.recover(async (_, item) => { pending.push(item.deliveryId); return true; });
    assert.deepEqual(pending, [second, third]);
    await journal.removeBatch('auditLogs', pending);
});

test('关键记录恢复按批核对已提交记录并去重', async t => {
    const journal = require('../server/services/critical-write-journal');
    const queue = require('../server/services/db-write-queue');
    const repo = require('../server/repositories/critical-writes');
    const action = '批量恢复_' + crypto.randomUUID();
    const check = t.mock.method(repo, 'existingIds');
    const rows = await Promise.all(Array.from({ length: 400 }, (_, i) => journal.save('auditLogs', { action, details: String(i) })));
    try {
        await execute('INSERT INTO audit_logs(action, delivery_id) VALUES (?, ?)', [action, rows[0].deliveryId]);
        await queue.recoverCriticalWrites();
        assert.deepEqual(check.mock.calls.filter(c => c.arguments[0] === 'auditLogs').map(c => c.arguments[1].length), [250, 150]);
        await queue.flushAllWrites();
        assert.equal((await queryOne('SELECT COUNT(*) AS n FROM audit_logs WHERE action = ?', [action])).n, 400);
    } finally { await execute('DELETE FROM audit_logs WHERE action = ?', [action]); }
});

test('P6: knowledge_scope_versions 触发器精准维护版本与计数，O(1) 键查替代 5 表全扫', async t => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const user = await queryOne(
        "INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id,role,unit",
        [`ksv_${suffix}`]
    );
    const col = await queryOne(
        "INSERT INTO knowledge_collections(user_id,name,created_at,updated_at) VALUES (?,?,NOW(),NOW()) RETURNING id",
        [user.id, `col_${suffix}`]
    );
    t.after(async () => {
        await execute('DELETE FROM rag_feedback WHERE user_id=?', [user.id]);
        await execute('DELETE FROM knowledge_doc_tags WHERE user_id=?', [user.id]);
        await execute('DELETE FROM knowledge_entities WHERE user_id=?', [user.id]);
        await execute('DELETE FROM knowledge_docs WHERE user_id=?', [user.id]);
        await execute('DELETE FROM knowledge_collections WHERE id=?', [col.id]);
        await execute('DELETE FROM users WHERE id=?', [user.id]);
        await execute('DELETE FROM knowledge_scope_versions WHERE scope_key LIKE ?', [`user:${user.id}:%`]);
    });

    const scope0 = await buildRagCacheScope(user.id, { topK: 3, candidateLimit: 80, scoreThreshold: 0.4 });
    assert.match(scope0, /\|d=0\|h=0\|/);

    const doc = await queryOne(
        `INSERT INTO knowledge_docs(user_id,collection_id,name,status,is_enabled,chunk_count,indexed_chunks,progress,created_at,updated_at)
         VALUES (?,?,'a.md','ready',1,5,5,100,NOW(),NOW()) RETURNING id`,
        [user.id, col.id]
    );
    const scope1 = await buildRagCacheScope(user.id, { topK: 3, candidateLimit: 80, scoreThreshold: 0.4 });
    assert.notEqual(scope0, scope1);
    assert.match(scope1, /\|d=1\|h=5\|/);

    const personal = () => buildRagCacheScope(user.id, {}, {}, user);
    const beforeOther = await personal();
    const admin = { id: user.id, username: require('../server/permissions').SUPER_ADMIN_USERNAME, role: 'admin' };
    const globalScope = () => buildRagCacheScope(admin.id, {}, {}, admin);
    const beforeAdmin = await globalScope();
    const other = await queryOne("INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id", ['other_' + suffix]);
    try {
        const source = await queryOne("INSERT INTO knowledge_sources(user_id,name) VALUES (?,'测试来源') RETURNING id", [other.id]);
        await execute("UPDATE knowledge_sources SET last_sync_at=NOW() WHERE id=?", [source.id]);
        assert.equal(await personal(), beforeOther);
        assert.notEqual(await globalScope(), beforeAdmin);
        await execute("UPDATE knowledge_collections SET name = name || '更新' WHERE id=?", [col.id]);
        assert.notEqual(await personal(), beforeOther);
        const beforeDocument = await personal();
        const product = await queryOne("INSERT INTO knowledge_documents(owner_user_id,title) VALUES (?,'测试投影') RETURNING id", [user.id]);
        assert.notEqual(await personal(), beforeDocument);
        await execute('DELETE FROM knowledge_documents WHERE id=?', [product.id]);
        const beforeTransfer = await personal();
        await execute("UPDATE knowledge_sources SET user_id=? WHERE id=?", [user.id, source.id]);
        assert.notEqual(await personal(), beforeTransfer);
        await execute("DELETE FROM knowledge_sources WHERE id=?", [source.id]);
    } finally {
        await execute('DELETE FROM users WHERE id=?', [other.id]);
        await execute('DELETE FROM knowledge_scope_versions WHERE scope_key LIKE ?', [`user:${other.id}:%`]);
    }
    const beforeProgress = await buildRagCacheScope(user.id, { topK: 3, candidateLimit: 80, scoreThreshold: 0.4 });
    // 仅更新 progress 不应触发缓存失效版本自增
    await execute('UPDATE knowledge_docs SET progress=99 WHERE id=?', [doc.id]);
    const scopeProgress = await buildRagCacheScope(user.id, { topK: 3, candidateLimit: 80, scoreThreshold: 0.4 });
    assert.equal(scopeProgress, beforeProgress);

    // 修改标签应推动文档版本变化
    await execute("INSERT INTO knowledge_doc_tags(user_id,doc_id,tag,created_at) VALUES (?,?,'t1',NOW())", [user.id, doc.id]);
    const scopeTag = await buildRagCacheScope(user.id, { topK: 3, candidateLimit: 80, scoreThreshold: 0.4 });
    assert.notEqual(scopeTag, scopeProgress);

    // 新增实体与反馈应分别推动 ge / fb 版本变化
    await execute("INSERT INTO knowledge_entities(user_id,name,normalized_name,type,created_at,updated_at) VALUES (?,'实体A','实体a','concept',NOW(),NOW())", [user.id]);
    const scopeEnt = await buildRagCacheScope(user.id, { topK: 3, candidateLimit: 80, scoreThreshold: 0.4 });
    assert.notEqual(scopeEnt, scopeTag);

    await execute("INSERT INTO rag_feedback(user_id,query,helpful,created_at) VALUES (?,'test',1,NOW())", [user.id]);
    const scopeFb = await buildRagCacheScope(user.id, { topK: 3, candidateLimit: 80, scoreThreshold: 0.4 });
    assert.notEqual(scopeFb, scopeEnt);

    // 禁用文档应回减计数为 d=0|h=0
    await execute('UPDATE knowledge_docs SET is_enabled=0 WHERE id=?', [doc.id]);
    const scopeDisabled = await buildRagCacheScope(user.id, { topK: 3, candidateLimit: 80, scoreThreshold: 0.4 });
    assert.match(scopeDisabled, /\|d=0\|h=0\|/);
});
