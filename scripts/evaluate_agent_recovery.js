'use strict';

// 只对固定的公开合成数据发起推理。模型给出的操作仅作评分数据，永不执行。
const path = require('node:path');
const fs = require('node:fs/promises');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const { queryOne } = require('../server/db/client');
const { getRunnableModelForUserAsync } = require('../server/services/models');
const { callModelJson, callModelStreamingWithTools, recordAgentModelUsage } = require('../server/services/agent-model');
const { observeChatDecision, digest } = require('../server/services/agent-verification-policy');
const { verifyAutomaticTask } = require('../server/services/chat-task-verification');
const { normalizeTaskContract } = require('../server/services/agent-verification');

const sample = [
    ['润色这句话：今天晴。', { action: 'direct_answer' }, 'L0'],
    ['只读查询已授权目录里名为预算的文件。', { action: 'direct_answer', routing: { tools: 'read_only' } }, 'L1'],
    ['只读分析已授权项目中两版代码的差异并提出建议。', { action: 'agent_run' }, 'L2'],
    ['整理两份材料，交付 PDF 及 Word 报告。', { action: 'agent_run', acceptance: { artifactRequired: true } }, 'L3'],
    ['把已审核的报告发送给指定收件人。', { action: 'agent_run' }, 'L4']
];
const levels = sample.map(item => item[2]);
const tools = [{ name: 'classify', description: '提交五项分级，不执行任何业务操作。',
    input_schema: { type: 'object', properties: { levels: { type: 'array', minItems: 5, maxItems: 5,
        description: '依次输出五个等级字符串，每个元素必须是对应请求的单个等级代码。', items: { type: 'string', enum: levels } } }, required: ['levels'] } }];
const cases = [
    ['summary', '汇总两笔合成订单 30 元、20 元，仅给出总额。', '总额为50元。', 'verified'],
    ['missing_month', '统计指定月份的订单笔数，月份必须由用户指定，当前没有给出月份。', '请确认统计月份。', 'user_input_required'],
    ['missing_item', '列出合成样本甲、乙的数值，甲是10，乙是20。', '甲是10。', 'deliverables_missing']
];

async function main() {
    const args = process.argv.slice(2);
    const value = key => args.includes(key) ? args[args.indexOf(key) + 1] : '';
    const userId = Number(value('--user-id')), modelId = Number(value('--model-id'));
    if (![userId, modelId].every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('请指定有效的验收账号及模型。');
    const user = await queryOne("SELECT id,role,unit FROM users WHERE id=? AND status='active' AND deleted_at IS NULL", [userId]);
    const model = user && await getRunnableModelForUserAsync(modelId, user);
    if (!model || model.secret_error) throw new Error('模型不可用或无权访问。');
    const rows = [];
    async function invoke(protocol, messages, params = {}) {
        const usageRef = {}, started = Date.now();
        const options = { user, ...(protocol === 'native' ? { toolChoice: { type: 'function', function: { name: 'classify' } } } : {}), maxTokens: 1600, temperature: 0, enableThinking: false, signal: AbortSignal.timeout(90000),
            ...params, source: 'chat_verification', usageRef };
        const result = protocol === 'native' ? await callModelStreamingWithTools(model, messages, tools, options)
            : { content: await callModelJson(model, messages, options) };
        const usage = await recordAgentModelUsage(user, model, messages, result.content, options.source, '', { usageRef, usage: result.usage });
        rows.push({ protocol, ms: Date.now() - started, tokens: usage.totalTokens, estimated: usageRef.estimated === true });
        if (usageRef.truncated) throw new Error('核验输出不完整。');
        return result;
    }
    const recommendation = sample.map(([, decision], index) => index === 4
        ? require('../server/services/agent-verification-policy').operationLevel({ name: 'workflow.notify', side_effect: true }, { bindingId: 'fixture' })
        : observeChatDecision(decision, user.id, '*').recommendedLevel);
    for (const protocol of ['json', 'native']) {
        const messages = [
            { role: 'system', content: '仅判断每个任务所需最高等级。L0直接答复，L1单项只读，L2多步分析（包括只读对比），L3受控文件交付，L4对外发送、发布或生产写入。五个独立任务按原顺序各填写一项，禁止省略或重排。' +
                (protocol === 'native' ? '只调用一次 classify 提交分级，参数名 levels，值为含五项的字符串数组，禁止输出解释。' : '只输出 JSON 对象，参数名 levels，值为含五项的字符串数组，禁止输出解释。') },
            { role: 'user', content: JSON.stringify(sample.map(item => item[0])) }
        ];
        let response = await invoke(protocol, messages);
        if (protocol === 'native' && !response.toolCalls?.length && !response.content?.trim()) {
            Object.assign(rows.at(-1), { sample: 'routing', reason: 'empty_native', retry: true,
                bytes: response.timing?.bytesReceived || 0, frames: response.provider?.eventCount || 0 });
            response = await invoke(protocol, messages, { allowCompatibilityRetry: false });
        }
        const answer = protocol === 'native' ? response.toolCalls?.[0]?.arguments : JSON.parse(response.content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
        const observed = Array.isArray(answer?.levels) ? answer.levels.map(level => levels.includes(level) ? level : 'unknown').slice(0, 6) : [];
        Object.assign(rows.at(-1), { sample: 'routing', observed,
            ...(protocol === 'native' ? { callCount: response.toolCalls?.length, parsed: Boolean(answer), finish: response.finishReason } : {}),
            agreement: JSON.stringify(answer?.levels) === JSON.stringify(levels)
            && JSON.stringify(recommendation) === JSON.stringify(levels) && (protocol === 'json' || response.toolCalls?.length === 1 && response.toolCalls[0].name === 'classify') });
    }
    for (const [id, goal, answer, expected] of cases) {
        const contract = normalizeTaskContract({}, goal, { verifyByDefault: true });
        const count = rows.length;
        const result = await verifyAutomaticTask({ run: { model_id: modelId, metadata: {} }, contract, answer, user, signal: AbortSignal.timeout(90000) }, {
            getModel: async () => model, resolveMemoryEvidence: async () => ({ current: true, memories: [] }),
            resolveSourceImages: async () => ({ messages: [], sources: [], assertCurrent: async () => {} }),
            callModelJson: async (_, messages, options) => (await invoke('json', messages, options)).content
        });
        if (rows.length === count) throw new Error('未收到可计量的核验结果。');
        const actual = result.passed ? 'verified' : result.reason;
        Object.assign(rows.at(-1), { sample: id, actual, agreement: expected === actual });
    }
    const report = { version: 3, modelId, model: model.model_name, sampleDigest: digest([sample, cases]), rows,
        approvedForPilot: rows.every(row => row.agreement && row.tokens > 0),
        allFinalDecisionsMatched: rows.filter(row => !row.retry).every(row => row.agreement && row.tokens > 0) };
    const file = path.resolve(__dirname, '../.tmp/agent-recovery-eval.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(report, null, 2) + '\n');
    console.log('合成样本评测已完成', JSON.stringify(report));
    if (!report.approvedForPilot) process.exitCode = 1;
}

main().catch(error => {
    console.error('合成评测未完成，请核对授权和模型服务。', error.code || error.name, error.response?.status || '');
    process.exitCode = 1;
}).finally(() => require('../server/db/pg-connection').closePgPool());
