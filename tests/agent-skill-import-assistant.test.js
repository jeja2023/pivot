'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { importTools, prepareSkillImport } = require('../server/services/agent-skill-import-assistant');
const { parseSkillSourceMarkdown } = require('../server/services/agent-skill-source');
const catalog = [
    { name: 'rag.search', title: '知识库检索', capabilities: ['knowledge.search'], risk_level: 'low' },
    { name: 'mcp.8.browser.click', title: '点击网页', capabilities: ['network.browser_visit'], approval_required: true },
    { name: 'workspace.read', title: '不可直接调用' }
];

test('外部技能转换保留正文和来源元数据，运行时只使用用户选择的工具', () => {
    const input = { title: '制度摘要', tools: ['rag.search'], markdown: '---\nname: external-skill\ndescription: 查询制度\nallowed-tools: dangerous\nmetadata:\n  version: 2\n---\n\n# 步骤\n按资料回答。' };
    const result = prepareSkillImport(input, catalog);
    assert.equal(result.preview.valid, true);
    assert.match(result.markdown, /按资料回答/);
    const native = parseSkillSourceMarkdown(result.markdown).manifest;
    assert.equal(native['allowed-tools'], undefined); assert.equal(native.metadata, undefined);
    assert.equal(native.importSource.originalFields['allowed-tools'], 'dangerous');
    assert.equal(native.importSource.originalFields.metadata.version, 2);
    assert.deepEqual(native.tools, ['rag.search']);
    assert.match(result.markdown, /knowledge.search/);
    assert.match(result.warnings.join(' '), /脚本、附件、依赖/);
    assert.match(result.warnings.join(' '), /allowed-tools/);
    assert.deepEqual(result.tools.map(tool => tool.name), ['rag.search']);
});

test('原生契约导入不可将非法声明静默替换为空对象', () => {
    const convert = declaration => prepareSkillImport({ title: '原生配方', tools: ['rag.search'],
        markdown: `---\nschemaVersion: 1\n${declaration}\n---\n按指定条件检索。` }, catalog);
    for (const invalid of ['inputs: false', 'outputs: null', 'inputs: []']) {
        assert.throws(() => convert(invalid), { code: 'SKILL_IMPORT_INVALID' });
    }
    assert.equal(convert('outputs: { requiredFormats: docx }').preview.valid, false);
    assert.equal(convert('inputs: { required: [name] }').preview.valid, false);
});

test('导入工具只能来自当前目录，并覆盖声明式工具权限', () => {
    assert.equal(importTools(catalog).some(tool => tool.name === 'workspace.read'), false);
    const result = prepareSkillImport({ title: '网页', markdown: '# 浏览网页', tools: ['mcp.8.browser.click'] }, catalog);
    assert.equal(result.preview.valid, true);
    assert.equal(result.tools[0].approvalRequired, true);
    assert.match(result.markdown, /network.browser_visit/);
    assert.throws(() => prepareSkillImport({ title: '测试', markdown: '# 内容', tools: ['mcp.99.unknown'] }, catalog), /不可用或无权/);
    assert.throws(() => prepareSkillImport({ title: '测试', markdown: '# 内容', tools: [] }, catalog), /请选择/);
});

test('订单报告技能可绑定真实正式模型工具及文档渲染，保持最小能力声明', () => {
    const modelTools = require('../server/services/data-analysis/bi/tools').toolDefinitions();
    const render = require('../server/services/agent-tools-artifacts').getArtifactToolDefinitions().find(tool => tool.name === 'artifact.render');
    const tools = [...modelTools, render];
    const names = tools.map(tool => tool.name);
    const input = { title: '订单分析报告', markdown: '# 工作指引\n查询已发布模型，核对实付金额与订单数后生成报告。', tools: names };
    assert.deepEqual(importTools(tools).map(tool => tool.name), names);
    assert.ok(importTools(modelTools).every(tool => tool.capabilities.length === 1 && tool.capabilities[0] === 'data.dataset.read'));
    const proposal = prepareSkillImport(input, tools);
    assert.equal(proposal.preview.valid, true);
    const manifest = parseSkillSourceMarkdown(proposal.markdown).manifest;
    assert.deepEqual(manifest.tools, names);
    assert.deepEqual([...manifest.capabilities].sort(), ['data.dataset.read', 'document.render']);
    assert.throws(() => prepareSkillImport(input, tools.filter(tool => tool.name !== 'analysis.modelQuery')), /不可用或无权/);
});

test('拒绝空正文、重复键、别名和过大输入', () => {
    for (const markdown of ['---\nname: one\nname: two\n---\n内容', '---\nname: &value hello\n---\n内容', '---\nname: test\n---\n']) {
        assert.throws(() => prepareSkillImport({ title: '测试', markdown, tools: ['rag.search'] }, catalog));
    }
    assert.throws(() => prepareSkillImport({ title: '测试', markdown: 'x'.repeat(300000), tools: ['rag.search'] }, catalog), /过大/);
});
