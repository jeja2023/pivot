'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const JSZip = require('jszip');
const { queryOne, execute } = require('../server/db/client');
const { fixture, checked, cleanupUser } = require('../scripts/test_support/bi_modeling');
const models = require('../server/services/data-analysis/bi/models');
const jobs = require('../server/services/data-analysis/bi/jobs');
const runner = require('../server/services/data-analysis/bi/runner');
const { formatToolList } = require('../server/services/agent-tool-catalog');
const { prepareSkillImport } = require('../server/services/agent-skill-import-assistant');
const { createSkillVersionFromMarkdown } = require('../server/services/agent-skill-authoring');
const releases = require('../server/services/agent-releases');
const { createAgentRunFactory } = require('../server/services/agent-runtime/run-creation');
const { executeToolByName } = require('../server/services/agent-tool-runtime');
const { filterRunToolCatalog } = require('../server/services/agent-tool-discovery-scope');
const { assertAgentKnowledgeCurrent } = require('../server/services/agent-knowledge-boundary');
const renditions = require('../server/services/agent-artifact-renditions');

const rows = [
    { 订单: 'a', 明细: '1', 金额: '100.25', 地区: '北', 状态: '已支付', 统计周: '本周' },
    { 订单: 'a', 明细: '2', 金额: '99.75', 地区: '北', 状态: '已支付', 统计周: '本周' },
    { 订单: 'b', 明细: '1', 金额: '50.00', 地区: '南', 状态: '已支付', 统计周: '本周' },
    { 订单: 'c', 明细: '1', 金额: null, 地区: '南', 状态: '已支付', 统计周: '本周' },
    { 订单: 'd', 明细: '1', 金额: '999.00', 地区: '北', 状态: '已取消', 统计周: '本周' },
    { 订单: 'e', 明细: '1', 金额: '888.00', 地区: '南', 状态: '已支付', 统计周: '上周' }
];

test('订单周报技能经真实发布、模型统计、受控 Word 下载及来源撤权完成验收', { timeout: 90000 }, () => fixture(async ({ user, model, fact }) => {
    const draft = await models.saveProductionDraft({ user, modelId: model.id, body: {
        expectedVersion: model.version,
        definition: { ...model.definition,
            dimensions: [...model.definition.dimensions, { id: 'status', nodeId: 'fact', fieldKey: 'c_5' }, { id: 'week', nodeId: 'fact', fieldKey: 'c_6' }],
            metrics: [...model.definition.metrics.filter(metric => metric.id !== 'average'), { id: 'details', type: 'count' },
                { id: 'missingAmounts', type: 'count', filters: [{ field: { nodeId: 'fact', fieldKey: 'c_3' }, operator: 'eq', value: '' }] }]
        }
    } });
    const report = await checked(user, draft);
    await jobs.publishModel({ user, modelId: model.id, body: { expectedVersion: draft.version, checkId: report.id, requestKey: crypto.randomUUID() } });
    const reader = await queryOne("INSERT INTO users(username,password_hash,unit) VALUES (?,'hash','QA') RETURNING *", [`bi_skill_${crypto.randomUUID()}`]);
    let version, release, run, reportRun, modelConfig;
    try {
        await execute("UPDATE analysis_datasets SET scope='shared',allowed_units='QA' WHERE id=?", [fact.id]);
        await execute("UPDATE analysis_data_models SET scope='shared',allowed_units='QA' WHERE id=?", [model.id]);
        const names = ['analysis.modelCatalog', 'analysis.modelQuery', 'analysis.modelResult', 'artifact.render', 'analysis.modelReport'];
        const tools = await formatToolList(reader);
        const proposal = prepareSkillImport({ title: '订单异常周报', tools: names, markdown: '# 订单异常周报\n仅统计本周已支付订单，按订单编号去重计数，金额缺失单独列为待复核；引用正式结果的版本与来源清单，生成 Word 报告。' }, tools);
        assert.equal(proposal.preview.valid, true);
        ({ version } = await createSkillVersionFromMarkdown(reader, { markdown: proposal.markdown }));
        assert.equal((await releases.validateSkillVersion(version.id, reader, { strictSpec: true })).passed, true);
        release = await releases.publishSkillVersion(version.id, reader, { scope: 'personal' });
        const selected = await releases.resolvePublishedSkill(version.name, reader);
        modelConfig = await queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,'订单周报验收','https://example.com','report-fixture','active') RETURNING id", [reader.id]);
        run = await createAgentRunFactory()({ user: reader, modelId: modelConfig.id, goal: '按技能生成本周已支付订单的 Word 报告',
            skillId: version.name, skillReference: { releaseId: String(selected.id), version: selected.version, digest: selected.digest }, toolAllowlist: names });
        assert.equal(String(run.metadata.skillReleaseId), String(release.id));
        assert.deepEqual(run.metadata.skillTools, names);
        const availableTools = filterRunToolCatalog(tools, run, reader);
        assert.ok(names.every(name => availableTools.some(tool => tool.name === name)));
        const invoke = (name, input, stepId) => executeToolByName(name, input, reader, availableTools, { run, stepId });
        const catalog = await invoke('analysis.modelCatalog', { modelId: model.id, publishedVersion: 1 }, 'catalog');
        assert.ok(catalog.dimensions.some(item => item.id === 'week'));
        assert.ok(catalog.metrics.some(item => item.id === 'orders'));
        const input = { modelId: model.id, publishedVersion: 1, dimensions: ['region'], metrics: ['amount', 'orders', 'details', 'missingAmounts'],
            filters: [{ dimensionId: 'status', operator: 'eq', value: '已支付' }, { dimensionId: 'week', operator: 'eq', value: '本周' }], requestKey: crypto.randomUUID() };
        assert.equal((await invoke('analysis.modelQuery', input, 'preview')).requiresConfirmation, true);
        const { job } = await invoke('analysis.modelQuery', { ...input, confirmed: true }, 'query');
        await runner.processModelJobs();
        const result = await invoke('analysis.modelResult', { runId: job.id }, 'result');
        assert.equal(result.status, 'succeeded', result.lastError);
        assert.equal(result.result.truncated, false);
        const total = result.result.total.values;
        assert.equal(total.amount.value, '250.00');
        assert.equal(total.orders.value, '3');
        assert.equal(total.details.value, '4');
        assert.equal(total.missingAmounts.value, '1');
        assert.deepEqual(result.result.rows.map(row => row.values.amount.value).sort(), ['200.00', '50.00']);
        await assertAgentKnowledgeCurrent({ run, user: reader });
        const ir = { ir_version: '1', doc_type: 'report', meta: { title: '订单异常周报' }, blocks: [
            { type: 'paragraph', text: '统计范围：本周已支付订单，金额缺失单独复核。' },
            { type: 'table', header: ['实付金额（元）', '去重订单数', '金额缺失明细数'], rows: [[total.amount.value, total.orders.value, total.missingAmounts.value]] },
            { type: 'paragraph', text: `来源：正式模型版本 ${result.publishedVersion}，运行 ${result.id}，来源清单 ${result.manifestId}` }
        ] };
        const rendered = await invoke('artifact.render', { format: 'docx', ir }, 'report');
        const ticket = await renditions.issueDownloadToken(reader, rendered.renditionId);
        assert.ok(ticket);
        const file = await renditions.consumeDownloadToken(reader, ticket.token);
        const { stream } = await renditions.openRenditionContent(file, reader);
        const parts = []; for await (const part of stream) parts.push(part);
        const bytes = Buffer.concat(parts);
        assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), rendered.contentDigest);
        const document = await (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string');
        for (const expected of ['订单异常周报', '250.00', '去重订单数', '金额缺失明细数', result.id, result.manifestId]) assert.ok(document.includes(expected), expected);
        assert.match(document, /<w:t[^>]*>3<\/w:t>/);
        assert.match(document, /<w:t[^>]*>1<\/w:t>/);
        const generated = await invoke('analysis.modelReport', { analysisRunId: result.id, format: 'docx' }, 'model-report');
        const generatedFile = await renditions.getRenditionForUser(generated.renditionId, reader);
        const generatedIr = await renditions.readRenditionIr(generatedFile, reader);
        const metrics = generatedIr.blocks.find(block => block.type === 'table').rows;
        assert.ok(metrics.some(row => row[0] === '实付金额' && row[1] === '250.00'));
        assert.ok(metrics.some(row => row[0] === 'orders' && row[1] === '3'));
        assert.ok(generatedIr.blocks.some(block => block.runs?.some(item => item.text.includes(result.manifestId))));
        // 夹具的技能任务由测试直接驱动，等待下一次来源检查时让出队列。
        await execute("UPDATE agent_runs SET status='needs_input' WHERE id=?", [run.id]);
        const { createAgentRun } = require('../server/services/agent-runtime').runs;
        const { getRunDetailForUser } = require('../server/services/agent-runs');
        const { exportResult } = require('../server/services/workflow-result-export');
        reportRun = await createAgentRun({ user: reader, goal: '交付已核验的正式订单周报', runMode: 'dag', retryLimit: 0,
            dagSpec: { nodes: [
                { id: 'report', tool: 'analysis.modelReport', input: { analysisRunId: result.id, format: 'docx' } },
                { id: 'out', tool: 'workflow.output', dependsOn: ['report'], input: {
                    name: 'report', value: '{{nodes.report.output}}', deliveryFormat: 'docx'
                } }
            ] } });
        let detail;
        const deadline = Date.now() + 60_000;
        const terminal = new Set(['completed', 'cancelled', 'failed', 'error', 'needs_input', 'partial', 'approval_required', 'awaiting_commit']);
        do {
            detail = await getRunDetailForUser(reportRun.id, reader);
            if (terminal.has(detail?.run.status)) break;
            await delay(100);
        } while (Date.now() < deadline);
        assert.equal(detail?.run.status, 'completed', JSON.stringify(detail?.dagNodes.map(node => [node.node_key, node.error_message])));
        const output = detail.dagNodes.find(node => node.node_key === 'out');
        assert.deepEqual(output.delivery, { allowed: true, issue: '', formats: ['docx'] });
        const delivered = await exportResult(reader, reportRun.id, 'out', 'docx');
        const reportBytes = [];
        for await (const part of delivered.stream) reportBytes.push(part);
        const deliveredXml = await (await JSZip.loadAsync(Buffer.concat(reportBytes))).file('word/document.xml').async('string');
        assert.ok(deliveredXml.includes(result.manifestId));
        assert.ok(deliveredXml.includes('250.00'));
        const priorTicket = await renditions.issueDownloadToken(reader, rendered.renditionId);
        await execute("UPDATE analysis_datasets SET scope='personal' WHERE id=?", [fact.id]);
        await assert.rejects(() => invoke('analysis.modelResult', { runId: job.id }, 'result'), { code: 'ANALYSIS_MODEL_SOURCE_UNAVAILABLE' });
        await assert.rejects(() => assertAgentKnowledgeCurrent({ run, user: reader }), { code: 'KNOWLEDGE_SOURCE_UNAVAILABLE' });
        assert.equal(await renditions.issueDownloadToken(reader, rendered.renditionId), null);
        assert.equal(await renditions.issueDownloadToken(reader, generated.renditionId), null);
        await assert.rejects(exportResult(reader, reportRun.id, 'out', 'docx'), { code: 'WORKFLOW_EXPORT_INCOMPLETE' });
        await assert.rejects(() => renditions.consumeDownloadToken(reader, priorTicket.token), { code: 'ARTIFACT_NOT_FOUND' });
        await execute("UPDATE analysis_datasets SET scope='shared',allowed_units='QA' WHERE id=?", [fact.id]);
        assert.ok(await renditions.issueDownloadToken(reader, rendered.renditionId));
        await releases.pauseSkillRelease(release.id, reader);
        await assert.rejects(() => assertAgentKnowledgeCurrent({ run, user: reader }), /撤回/);
        assert.equal(await renditions.issueDownloadToken(reader, rendered.renditionId), null);
    } finally {
        for (const item of [reportRun, run].filter(Boolean)) {
            await execute('DELETE FROM agent_artifact_delivery_events WHERE run_id=?', [item.id]);
            await execute('DELETE FROM agent_artifacts WHERE run_id=?', [item.id]);
            await execute('DELETE FROM agent_runs WHERE id=?', [item.id]);
        }
        if (release) await execute('DELETE FROM agent_skill_releases WHERE id=?', [release.id]);
        if (version) {
            await execute('DELETE FROM agent_skills WHERE name=?', [version.name]);
            await execute('DELETE FROM agent_skill_versions WHERE id=?', [version.id]);
        }
        if (modelConfig) await execute('DELETE FROM models WHERE id=?', [modelConfig.id]);
        await cleanupUser(reader);
    }
}, rows));
