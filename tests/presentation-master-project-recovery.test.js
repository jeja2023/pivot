'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { drive } = require('../server/services/presentations/master/driver');
const { legacyPageProgress } = require('../server/services/presentations/master/authoring-pages');
const { projectFiles, designFromSpec } = require('../server/services/presentations/master/outline-layout');
const { withProjectValidation, recoverProjectSpecs } = require('../server/services/presentations/master/project-preparation');
const { normalizeStage } = require('../server/services/presentations/master/review-plan');
const { checkpointProgressView } = require('../server/services/presentations/master/checkpoint-progress');
const { isInspection } = require('../server/services/presentations/master/inspection-progress');

const project = 'pivot_authoring_fixture';
const pages = ['开场', '问题', '设计', '技术', '机制', '进展', '成效', '安排'].map((title, index) =>
    ({ page: index + 1, title, keyPoints: ['结论及执行安排'], values: [], points: ['结论及执行安排'] }));
const canonical = projectFiles({ title: '演讲验收', template: { name: '咨询决策' }, pages }, designFromSpec(''));
const original = { 'design_spec.md': canonical['design_spec.md'].replaceAll('- **Relationships**: none\n', ''),
    'spec_lock.md': canonical['spec_lock.md'].replace('- body: 28', '- body: 28 px').replace('- title: 44', '- title: 44px') };
const digest = text => createHash('sha256').update(text).digest('hex');
const hooks = { ensureCurrent: async () => {}, checkpoint: async () => {}, signal: new AbortController().signal };

function stateFor() {
    return { managedProject: project, bootstrapped: true, steps: 0, usedTokens: 0, engine: { tools: ['project', 'check_svg', 'text_measure'] },
        request: { operation: 'generate', profile: 'default', draftFirst: true, requireOutlineContent: true, pageCount: 8, maxSteps: 80, tokenBudget: 0 },
        review: { version: 1, approvals: { design: { basis: 'automatic', plan: { summary: '演讲', project, pages } } } },
        messages: [{ role: 'system', content: '制作演讲' }] };
}

test('八页规范在写入时补结构字段并规范字号，随后按当前摘要复检', () => {
    const state = stateFor();
    const turn = withProjectValidation(state, { actions: Object.entries(original).map(([name, text]) =>
        ({ action: 'write', path: project + '/' + name, text })) });
    assert.deepEqual(turn.actions.slice(0, 2).map(action => action.text), Object.values(canonical));
    assert.deepEqual(turn.actions[2], { action: 'run', tool: 'project', args: ['validate', project] });
    const preserved = canonical['design_spec.md'].replace('- **Relationships**: none', '- **Relationships**: parent 2');
    const untouched = withProjectValidation(state, { actions: [{ action: 'write', path: project + '/design_spec.md', text: preserved }] });
    assert.equal(untouched.actions[0].text, preserved);
});

test('旧检查点修复当前快照且拒绝摘要变化的规范，每个失败摘要只查读一次', async () => {
    const state = stateFor();
    const files = Object.fromEntries(Object.entries(original).map(([name, text]) => [name, digest(text)]));
    state.projectPreparation = { files, validation: { signature: Object.values(files).join(':'), exitCode: 1,
        details: ['design_spec.md 的 Slide 01 缺少 Relationships', 'spec_lock.md typography 中的 title 取值或格式不符合规范'] } };
    const read = async ({ path }) => {
        const name = path.split('/').at(-1);
        return { path, offset: 0, nextOffset: null, text: original[name] + (name === 'spec_lock.md' ? '\n' : '') };
    };
    const repair = await recoverProjectSpecs(state, read);
    assert.deepEqual(repair.actions.map(action => action.action), ['write', 'run']);
    assert.equal(repair.actions[0].text, canonical['design_spec.md']);
    assert.equal(state.projectPreparation.savedRepairSignature, undefined);
    state.projectPreparation.savedRepairSignature = repair.projectRepairSignature;
    assert.equal(await recoverProjectSpecs(state, () => assert.fail('重复读相同失败摘要')), null);
});

test('连续读新指引不能把规范失败拖到首张上限，逐页显示项目阻断', async () => {
    const state = stateFor();
    const files = { 'design_spec.md': 'a'.repeat(64), 'spec_lock.md': 'b'.repeat(64) };
    state.projectPreparation = { files, validation: { signature: Object.values(files).join(':'), exitCode: 1,
        details: ['spec_lock.md communication 中的 consumption_mode 取值或格式不符合规范'] } };
    let calls = 0;
    await assert.rejects(drive({ id: 1 }, 'fixture', state, hooks, {
        resolveModel: async () => ({ context_window_tokens: 256000 }),
        callModel: async () => ({ actions: [{ action: 'read_runtime', path: [
            'SKILL.md', 'references/executor-base.md', 'references/design-spec.md', 'references/visual-styles.md'
        ][calls++] }] }),
        execute: async (_user, _id, action) => ({ path: action.path, text: action.path, offset: 0, nextOffset: null })
    }), failure => failure.code === 'PPT_MASTER_PROJECT_SPEC_REVIEW_REQUIRED' && failure.message.includes('consumption_mode'));
    assert.equal(calls, 4);
    assert.equal(isInspection({ action: 'run', tool: 'text_measure', args: ['calibrate', project, '--outline'] }), true);
    const progress = legacyPageProgress(state);
    assert.equal(progress[0].projectBlocked, true);
    assert.match(progress[0].failures[0].message, /尚未检查本页 SVG/u);
    assert.equal(progress.slice(1).every(page => page.status === 'unknown'), true);
});

test('新自主制作拒绝只有标题的页并保存独立正文要点，分批错误返回绝对页码', async () => {
    const state = stateFor();
    const input = { stage: 'design', plan: { summary: '宣讲', project, pages } };
    const { plan } = await normalizeStage(input, state);
    state.review.approvals.design.plan = plan;
    assert.deepEqual(checkpointProgressView(state).plans[0].pages[4].keyPoints, ['结论及执行安排']);
    await assert.rejects(normalizeStage({ ...input, plan: { ...input.plan, pages: [{ title: '机制', values: [] }] } }, state,
        undefined, { partial: true, pageOffset: 4 }), /第 5 页缺少正文要点/u);
    await assert.rejects(normalizeStage({ ...input, plan: { ...input.plan, pages: [{ title: '机制', values: [], keyPoints: ['覆盖200人'] }] } }, state,
        undefined, { partial: true }), /附原文依据/u);
});
