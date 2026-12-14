'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const JSZip = require('jszip');
const XLSX = require('@e965/xlsx');
const { queryOne, execute } = require('../server/db/client');
const { analyzeDatasetReport, resolveReportWindow } = require('../server/services/data-analysis/report-rules');
const { importDataset } = require('../server/services/data-analysis/datasets');
const { cleanupUser } = require('../scripts/test_support/bi_modeling');
const { formatToolList } = require('../server/services/agent-tool-catalog');
const { prepareSkillImport } = require('../server/services/agent-skill-import-assistant');
const { createSkillVersionFromMarkdown, createSkillDraftFromRun, previewSkillSource } = require('../server/services/agent-skill-authoring');
const releases = require('../server/services/agent-releases');
const { createAgentRunFactory } = require('../server/services/agent-runtime/run-creation');
const { schedules, runs } = require('../server/services/agent-runtime');
const { executeToolByName } = require('../server/services/agent-tool-runtime');
const { validateSkillInputs, withSkillFormats } = require('../server/services/agent-skill-contract');
const { verifyAutomaticTask } = require('../server/services/chat-task-verification');
const { issueDownloadToken, openRenditionContent, consumeDownloadToken } = require('../server/services/agent-artifact-renditions');

const markdown = fs.readFileSync(path.join(__dirname, '../docs/examples/data-analysis/数据规则核查技能/SKILL.md'), 'utf8');
const tool = 'analysis.datasetReport';

test('原生报告配方按清单校验参数类型、未知字段与文件格式', async () => {
    const preview = previewSkillSource(markdown);
    assert.equal(preview.valid, true, preview.errors.join('、'));
    const schema = preview.manifest.inputs;
    assert.throws(() => validateSkillInputs(schema, {}), { code: 'AGENT_SKILL_INPUT_INVALID' });
    assert.throws(() => validateSkillInputs(schema, { datasetId: 1 }), { code: 'AGENT_SKILL_INPUT_INVALID' });
    assert.throws(() => validateSkillInputs({ type: 'object', properties: {} }, { undeclared: 'x' }), /不是契约允许/);
    const contract = withSkillFormats({ acceptance: { requiredFormats: ['pdf'], artifactRequired: false } }, ['docx']);
    assert.deepEqual(contract.acceptance.requiredFormats, ['docx', 'pdf']);
    const result = await verifyAutomaticTask({ run: { id: 'fixture' }, user: { id: 1 }, contract, answer: '报告已生成' },
        { readyRunArtifacts: async () => [{ format: 'pdf' }], getModel: async () => null });
    assert.equal(result.reason, 'artifact_format_missing');
});

test('技能预览区分描述式旧字段与错误的结构化声明，拒绝无法满足的约束', () => {
    const { buildSkillSourceMarkdown } = require('../server/services/agent-skill-source');
    const base = previewSkillSource(markdown).manifest;
    const preview = (inputs, outputs = {}) => previewSkillSource(buildSkillSourceMarkdown({ ...base, inputs, outputs }, '核对报表。'));
    assert.equal(preview({ goal: { type: 'string' } }, { answer: { type: 'string' } }).valid, true);
    assert.equal(preview({ properties: { key: { type: 'string' } }, required: ['key'] }).valid, false);
    assert.equal(preview({}, { requiredFormats: 'docx' }).valid, false);
    for (const field of [
        { type: 'integer', minimum: 2, maximum: 1 }, { type: 'integer', minimum: 1.1, maximum: 1.8 },
        { type: 'number', minimum: '2' }, { type: 'boolean', minLength: 1 },
        { type: 'string', minLength: -1 }, { type: 'string', minLength: 2, maxLength: 1 },
        { type: 'string', enum: ['a', 'ab'], minLength: 2 }
    ]) assert.equal(preview({ type: 'object', properties: { key: field } }).valid, false, JSON.stringify(field));
});

test('计划按北京时间选择最近完整周或月，起止跨年且排除当前未结束期间', () => {
    const created = new Date('2026-12-31T16:01:00Z');
    assert.deepEqual(resolveReportWindow({ periodMode: 'previous_month' }, created), { previousStart: '2026-11-01', start: '2026-12-01', end: '2027-01-01' });
    assert.deepEqual(resolveReportWindow({ periodMode: 'previous_week' }, created), { previousStart: '2026-12-14', start: '2026-12-21', end: '2026-12-28' });
    assert.throws(() => resolveReportWindow({ periodMode: 'previous_week', start: '2026-12-01' }, created), { code: 'ANALYSIS_REPORT_INPUT_INVALID' });
});

test('Excel 表格使用实际导入并生成可读取的 PDF 报告', { timeout: 90000 }, async t => {
    if (!require('../server/services/document-rendering').listRendererStatus().some(item => item.format === 'pdf' && item.available)) {
        t.skip('当前环境缺少 PDF 渲染所需字体。');
        return;
    }
    const user = await queryOne("INSERT INTO users(username,password_hash,unit) VALUES (?,'hash','QA') RETURNING *", [`xlsx_report_${crypto.randomUUID()}`]);
    const upload = path.join(process.env.DATA_DIR, `report-${crypto.randomUUID()}.xlsx`);
    let run, failure;
    try {
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
            ['日期', '金额', '编号'], ['2026-11-30', '0.00', 'a'], [new Date(2026, 11, 1, 10), '0.10', 'b'], ['2026-12-02', '0.20', 'c']
        ], { dateNF: 'yyyy-mm-dd hh:mm:ss' }), '订单');
        XLSX.writeFile(book, upload);
        const dataset = await importDataset({ user, file: { originalname: '订单.xlsx', path: upload } });
        assert.equal(Number(dataset.rowCount), 3);
        const input = { datasetId: dataset.id, dateField: '日期', amountField: '金额', keyFields: ['编号'],
            previousStart: '2026-11-24', start: '2026-12-01', end: '2026-12-08', currency: 'CNY', highAmount: '1', variationPercent: '30', format: 'pdf' };
        const result = await analyzeDatasetReport(user, input);
        assert.equal(result.current.amount, '0.300000000000');
        assert.equal(result.unknownDateRows, '0');
        assert.deepEqual(result.change, { value: null, flagged: false });
        run = await createAgentRunFactory()({ user, goal: '导出 Excel 数据核查 PDF', runMode: 'dag',
            dagSpec: { nodes: [{ id: 'report', tool, input }] } });
        const catalog = await formatToolList(user);
        const rendered = await executeToolByName(tool, input, user, catalog, { run, stepId: 'pdf-report' });
        const file = await consumeDownloadToken(user, (await issueDownloadToken(user, rendered.renditionId)).token);
        const { stream } = await openRenditionContent(file, user);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        assert.equal(Buffer.concat(chunks).subarray(0, 5).toString('ascii'), '%PDF-');
        await executeToolByName(tool, { ...input, format: 'docx' }, user, catalog, { run, stepId: 'docx-report' });
        assert.equal(run.metadata.analysisReportSources.length, 1);
    } catch (error) { failure = error; throw error; }
    finally {
        if (run) {
            await execute('DELETE FROM agent_artifact_delivery_events WHERE run_id=?', [run.id]);
            await execute('DELETE FROM agent_artifacts WHERE run_id=?', [run.id]);
            await execute('DELETE FROM agent_runs WHERE id=?', [run.id]);
        }
        await fs.promises.rm(upload, { force: true });
        try { await cleanupUser(user); } catch (error) { if (!failure) throw error; }
    }
});

test('表格技能经正式入队、全表精确核查、报告下载、撤权和无敏感内容草稿闭环', { timeout: 90000 }, async () => {
    const user = await queryOne("INSERT INTO users(username,password_hash,unit) VALUES (?,'hash','QA') RETURNING *", [`rule_report_${crypto.randomUUID()}`]);
    let skill, release, run, workflowRun, model, schedule, failure;
    const upload = path.join(process.env.DATA_DIR, `report-${crypto.randomUUID()}.csv`);
    try {
        await fs.promises.writeFile(upload, [
            '日期,金额,订单', '2026-11-25,100.00,p', '2026-12-01,200.25,a', '2026-12-02,49.75,b',
            '2026-12-02,999.00,c', '2026-12-03,999.00,c', '2026-12-04,,d', '错误值,999.00,e', '2026-12-08,999.00,f'
        ].join('\n'), 'utf8');
        const dataset = await importDataset({ user, name: '验收订单表', file: { originalname: '验收订单表.csv', path: upload } });
        const catalog = await formatToolList(user);
        const imported = prepareSkillImport({ markdown, fileName: 'SKILL.md', tools: [tool] }, catalog);
        assert.equal(imported.preview.valid, true, imported.preview.errors.join('、'));
        assert.deepEqual(previewSkillSource(imported.markdown).manifest.outputs.requiredFormats, ['docx']);
        ({ version: skill } = await createSkillVersionFromMarkdown(user, { markdown: imported.markdown }));
        assert.equal((await releases.validateSkillVersion(skill.id, user)).passed, true);
        release = await releases.publishSkillVersion(skill.id, user, { scope: 'personal' });
        model = await queryOne("INSERT INTO models(user_id,name,url,model_name,status) VALUES (?,'报表夹具','https://example.com','report-fixture','active') RETURNING id", [user.id]);
        const createRun = createAgentRunFactory();
        const setup = { user, skillId: skill.name, modelId: model.id, goal: '生成本期统计报告。', title: '敏感业务名称不应进入草稿' };
        await assert.rejects(createRun(setup), { code: 'AGENT_SKILL_INPUT_INVALID' });
        const skillInputs = { datasetId: dataset.id, dateField: '日期', amountField: '金额', recordKey: '订单',
            periodMode: 'fixed', previousStart: '2026-11-24', start: '2026-12-01', end: '2026-12-08', currency: 'CNY', highAmount: '150', variationPercent: '30' };
        run = await createRun({ ...setup, skillInputs, metadata: { analysisReportSources: [{ kind: 'fake' }] } });
        assert.deepEqual(run.metadata.skillInputs, skillInputs);
        assert.deepEqual(run.metadata.taskContract.acceptance.requiredFormats, ['docx']);
        assert.equal(run.metadata.analysisReportSources, undefined);
        const plan = { name: '固定参数报告计划', goal: setup.goal, modelId: model.id, skillId: skill.name, frequency: 'manual',
            skillReference: { releaseId: String(release.id), version: skill.version, digest: release.digest || run.metadata.skillDigest } };
        await assert.rejects(schedules.createAgentSchedule(user, plan), { code: 'AGENT_SKILL_INPUT_INVALID' });
        schedule = await schedules.createAgentSchedule(user, { ...plan, skillInputs });
        assert.deepEqual(require('../server/services/agent-validators').parseJsonObject(schedule.run_config).skillInputs, skillInputs);
        const { recordKey, ...params } = skillInputs;
        const input = { ...params, keyFields: [recordKey], format: 'docx' };
        const call = values => executeToolByName(tool, values, user, catalog, { run, stepId: 'report' });
        await assert.rejects(call({ ...input, variationPercent: '31' }), { code: 'ANALYSIS_REPORT_INPUT_INVALID' });
        const actual = await analyzeDatasetReport(user, input);
        assert.equal(actual.current.included, '2');
        assert.equal(actual.current.rows, '5');
        assert.equal(actual.current.duplicate, '2');
        assert.equal(actual.current.missing_amount, '1');
        assert.deepEqual(actual.change, { value: '150.00', flagged: true });
        assert.deepEqual(actual.evidence.map(row => row.source_row), ['2', '4', '5', '6', '7']);
        const rendered = await call(input);
        const ticket = await issueDownloadToken(user, rendered.renditionId);
        const file = await consumeDownloadToken(user, ticket.token);
        const { stream } = await openRenditionContent(file, user);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const text = await (await JSZip.loadAsync(Buffer.concat(chunks))).file('word/document.xml').async('string');
        for (const expected of ['250.00', '150.00%', '重复键', dataset.id]) assert.ok(text.includes(expected), expected);
        workflowRun = await createRun({ user, goal: '执行固定规则数据集报告', runMode: 'dag', dagSpec: {
            nodes: [{ id: 'report', tool, input }, { id: 'output', tool: 'workflow.output', dependsOn: ['report'],
                input: { name: 'report', value: '{{nodes.report.output}}' } }]
        } });
        await runs.runAgent(workflowRun.id, user);
        const completed = await queryOne('SELECT status,error_message FROM agent_runs WHERE id=?', [workflowRun.id]);
        assert.equal(completed.status, 'completed', completed.error_message);
        assert.ok(await queryOne("SELECT id FROM agent_artifact_renditions WHERE run_id=? AND format='docx' AND status='ready'", [workflowRun.id]));
        const oldTicket = await issueDownloadToken(user, rendered.renditionId);
        await execute('UPDATE analysis_datasets SET source_version=source_version+1 WHERE id=?', [dataset.id]);
        await assert.rejects(() => consumeDownloadToken(user, oldTicket.token), { code: 'ARTIFACT_NOT_FOUND' });
        await assert.rejects(() => call(input), /版本已变化/);
        await execute("UPDATE agent_runs SET status='completed' WHERE id=?", [run.id]);
        await execute("INSERT INTO agent_steps(run_id,step_index,type,title,tool_name,status) VALUES (?,1,'tool','成功',?,'success'),(?,2,'tool','待执行','agent.code','pending')", [run.id, tool, run.id]);
        const draft = await createSkillDraftFromRun(user, run.id);
        assert.deepEqual(draft.manifest.tools, [tool]);
        assert.doesNotMatch(draft.markdown, /敏感业务名称|验收订单表/);
    } catch (error) { failure = error; throw error; }
    finally {
        if (schedule) await execute('DELETE FROM agent_schedules WHERE id=? AND user_id=?', [schedule.id, user.id]);
        for (const task of [run, workflowRun].filter(Boolean)) {
            await execute('DELETE FROM agent_artifact_delivery_events WHERE run_id=?', [task.id]);
            await execute('DELETE FROM agent_artifacts WHERE run_id=?', [task.id]);
            await execute('DELETE FROM agent_runs WHERE id=?', [task.id]);
        }
        if (release) await execute('DELETE FROM agent_skill_releases WHERE id=?', [release.id]);
        if (skill) {
            await execute('DELETE FROM agent_skills WHERE name=?', [skill.name]);
            await execute('DELETE FROM agent_skill_versions WHERE id=?', [skill.id]);
        }
        if (model) await execute('DELETE FROM models WHERE id=?', [model.id]);
        await fs.promises.rm(upload, { force: true });
        try { await cleanupUser(user); } catch (error) { if (!failure) throw error; }
    }
});
