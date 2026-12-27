'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const { remove, purge } = require('../server/repositories/presentation-document-lifecycle');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('P13: 会话 fork 分批多行插入消息且标签批操作复用单条 UNNEST 更新', () => {
    const source = read('server/routes/sessions.js');
    assert.match(source, /async function batchUpdateSessionTags\(trx, userId, rows, computeTags, now\)/);
    assert.match(source, /FROM \(SELECT UNNEST\(\?::text\[\]\) AS id, UNNEST\(\?::text\[\]\) AS tags\) AS v/);
    assert.equal((source.match(/batchUpdateSessionTags\(/g) || []).length, 4);
    assert.match(source, /for \(let offset = 0; offset < copiedMessages\.length; offset \+= 100\)/);
});

test('F8: 个人工作台按应用可用性过滤已停用应用产物卡片', async t => {
    const { getPersonalWorkbench } = require('../server/services/personal-workbench');
    const { setAppSettingAsync } = require('../server/services/app-settings');
    const prefix = crypto.randomUUID();
    const user = await queryOne(
        "INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id",
        [prefix]
    );
    const prevSetting = await queryOne("SELECT value FROM app_settings WHERE key='app_enabled:mindmaps'");
    const art = await queryOne(
        "INSERT INTO agent_artifacts(user_id,type,title,content,status,created_at,updated_at) VALUES (?,'mindmap','停用导图测试','{}','active',NOW(),NOW()) RETURNING id",
        [user.id]
    );
    t.after(async () => {
        await execute('DELETE FROM agent_artifacts WHERE id=?', [art.id]);
        await execute('DELETE FROM users WHERE id=?', [user.id]);
        if (prevSetting) await setAppSettingAsync('app_enabled:mindmaps', prevSetting.value);
        else await execute("DELETE FROM app_settings WHERE key='app_enabled:mindmaps'");
        await require('../server/services/app-settings').refreshAppSettingsCache();
    });

    await setAppSettingAsync('app_enabled:mindmaps', 'false');
    const disabledBoard = await getPersonalWorkbench(user, { includeLegacy: false });
    assert.equal(disabledBoard.recentWork.some(item => Number(item.id) === Number(art.id)), false);

    await setAppSettingAsync('app_enabled:mindmaps', 'true');
    const enabledBoard = await getPersonalWorkbench(user, { includeLegacy: false });
    assert.equal(enabledBoard.recentWork.some(item => Number(item.id) === Number(art.id)), true);
});

test('F12: PPT 归档删除与彻底删除支持 expectedVersion 乐观锁冲突检测', async t => {
    const prefix = crypto.randomUUID();
    const user = await queryOne(
        "INSERT INTO users(username,password_hash,role,status) VALUES (?,'hash','user','active') RETURNING id",
        [prefix]
    );
    const { assertTenantContext } = require('../server/services/agent-tenant-context');
    const { tenantId } = await assertTenantContext(user);
    const clientId = `pres-${prefix.slice(0, 12)}`;
    const doc = await queryOne(
        `INSERT INTO presentation_documents(tenant_id,owner_user_id,client_id,title,template_id,template_version,template_digest,aspect_ratio,current_version,status,content_json,created_at,updated_at)
         VALUES (?,?,?,'乐观锁测试','tpl-1',1,'digest','16:9',3,'draft','{}'::jsonb,NOW(),NOW()) RETURNING id`,
        [tenantId, user.id, clientId]
    );
    t.after(async () => {
        await execute('DELETE FROM presentation_documents WHERE id=?', [doc.id]);
        await execute('DELETE FROM users WHERE id=?', [user.id]);
    });

    await assert.rejects(() => remove(tenantId, user.id, clientId, { expectedVersion: 2 }), { code: 'PRESENTATION_VERSION_CONFLICT' });
    await assert.rejects(() => remove(tenantId, user.id, clientId, { expectedVersion: 0 }), { code: 'PRESENTATION_VERSION_INVALID' });
    const removed = await remove(tenantId, user.id, clientId, { expectedVersion: 3 });
    assert.ok(removed?.id);

    await assert.rejects(() => purge(tenantId, user.id, clientId, { expectedVersion: 2 }), { code: 'PRESENTATION_VERSION_CONFLICT' });
    const purged = await purge(tenantId, user.id, clientId, { expectedVersion: 3 });
    assert.ok(purged?.id);

    const routeSource = read('server/routes/apps/presentations.js');
    assert.match(routeSource, /const expectedVersion = req\.body\?\.expectedVersion \?\? req\.query\?\.expectedVersion;/);
});
