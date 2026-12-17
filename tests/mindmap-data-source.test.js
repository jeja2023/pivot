'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { queryOne, execute } = require('../server/db/client');
const datasets = require('../server/services/data-analysis/datasets');
const governance = require('../server/services/data-analysis/governance');
const source = require('../server/services/mindmaps/data-source');
const documents = require('../server/services/mindmaps/documents');
test('分组空值、长标签和空度量独立表达，自动刷新不会覆盖人工分支', async () => {
    const user = await queryOne('SELECT id FROM users ORDER BY id LIMIT 1');
    const label = '维'.repeat(101);
    const dataset = await datasets.createDatasetFromRows({ user, name: '导图分组核对', rows: [
        { group: null, value: '3.25' }, { group: '（空值）', value: '2.50' },
        { group: label, value: '123456789012345.67890123' }, { group: '缺失', value: null }
    ] });
    let saved;
    try {
        const document = await source.fromDataset(user, { datasetId: dataset.id, refreshMode: 'auto',
            mapping: { dimensions: [dataset.columns[0].key], metric: dataset.columns[1].key, aggregation: 'sum', limit: 100 } });
        const labels = document.tree.children.map(item => item.text);
        assert.equal(labels.length, 4);
        assert.ok(labels.includes('（空值）：3.25000000'));
        assert.ok(labels.includes('文本：（空值）：2.50000000'));
        assert.ok(labels.includes('缺失：无有效数值'));
        const long = document.tree.children.find(item => item.text.endsWith('：123456789012345.67890123'));
        assert.equal(document.presentation.nodes[long.id].note, label);
        document.tree.children.push({ id: 'manual', text: '人工结论', children: [] });
        document.relations.push({ from: 'manual', to: 'root', text: '人工关联' });
        document.presentation.nodes.root.note = '人工备注';
        saved = await documents.save(user, { document, requestKey: crypto.randomUUID() });
        const refresh = (extra = {}) => source.refresh(user, saved.id, { expectedVersionId: saved.versionId, requestKey: crypto.randomUUID(), ...extra });
        const unchanged = await refresh();
        assert.equal(unchanged.unchanged, true);
        assert.deepEqual(unchanged.document, saved.document);
        document.source.mapping.aggregation = 'count';
        saved = await documents.save(user, { artifactId: saved.id, expectedVersionId: saved.versionId, document, requestKey: crypto.randomUUID() });
        const preview = await refresh();
        assert.equal(preview.requiresConfirmation, true);
        assert.equal((await refresh({ manual: true, confirmDigest: '0'.repeat(64) })).requiresConfirmation, true);
        assert.equal((await refresh({ confirmDigest: preview.generatedDigest })).requiresConfirmation, true);
        assert.equal((await documents.get(user, saved.id)).version, saved.version);
        const result = await refresh({ manual: true, confirmDigest: preview.generatedDigest });
        assert.equal(result.version, saved.version + 1);
        assert.equal(result.document.presentation.nodes.root.note, '人工备注');
    } finally {
        if (saved) await execute('DELETE FROM agent_artifacts WHERE id=?', [saved.id]);
        await datasets.softDeleteDataset(user.id, dataset.id);
    }
});
test('数据层级映射保留精确汇总、来源、共享字段权限并可刷新为新版本', async () => {
    const account = async () => queryOne("INSERT INTO users(username,password_hash,role,status,unit,created_at) VALUES(?,?,'user','active','QA',NOW()) RETURNING id,username,role,unit", [`mapping_${crypto.randomUUID()}`, 'test-hash']);
    const owner = await account(); const recipient = await account(); let dataset; let saved;
    try {
        dataset = await datasets.createDatasetFromRows({ user: owner, name: '分层金额', rows: [{ region: '华东', department: '甲', amount: '0.1', secret: '内部' }, { region: '华东', department: '甲', amount: '0.2', secret: '内部' }, { region: '华南', department: '乙', amount: '2.5', secret: '内部' }] });
        const key = name => dataset.columns.find(column => column.name === name).key;
        const input = { datasetId: dataset.id, mapping: { dimensions: [key('region'), key('department')], metric: key('amount'), aggregation: 'sum', limit: 100 }, refreshMode: 'auto' };
        const preview = await source.fromDataset(owner, input);
        assert.equal(preview.tree.children[0].children[0].text, '甲：0.30000000'); assert.equal(preview.source.refreshMode, 'auto'); assert.deepEqual(preview.source.mapping, input.mapping);
        await assert.rejects(source.fromDataset(recipient, input), error => error.status === 404);
        await datasets.updateDataset(owner, dataset.id, { scope: 'shared', allowedUserIds: [recipient.id] });
        assert.equal((await source.fromDataset(recipient, input)).tree.children.length, 2);
        await governance.updateFieldGovernance({ user: owner, datasetId: dataset.id, fields: [{ fieldKey: key('secret'), sensitivity: 'restricted', displayName: '受限字段' }] });
        assert.ok(!(await source.datasets(recipient)).find(row => row.id === dataset.id).columns.some(column => column.key === key('secret')));
        await assert.rejects(source.fromDataset(recipient, { ...input, mapping: { ...input.mapping, dimensions: [key('secret')] } }), error => error.status === 403);
        saved = await documents.save(recipient, { document: await source.fromDataset(recipient, input), requestKey: crypto.randomUUID() });
        assert.equal((await source.refresh(recipient, saved.id, { expectedVersionId: saved.versionId, requestKey: crypto.randomUUID() })).unchanged, true);
        await datasets.updateDataset(owner, dataset.id, { scope: 'private' });
        await assert.rejects(source.refresh(recipient, saved.id, { expectedVersionId: saved.versionId, requestKey: crypto.randomUUID() }), error => error.status === 404);
        assert.equal((await documents.get(recipient, saved.id)).document.tree.children.length, 2, '已显式复制的个人快照仍可读取，来源撤权阻止后续刷新');
    } finally { if (saved) await execute('DELETE FROM agent_artifacts WHERE id=?', [saved.id]); if (dataset) await datasets.softDeleteDataset(owner.id, dataset.id); for (const user of [owner, recipient]) await execute('DELETE FROM users WHERE id=?', [user.id]); }
});
