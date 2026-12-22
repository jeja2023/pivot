'use strict';
const { projectMcpOutput, truncateJsonStrings } = require('./agent-tool-output-context');
const { isDeepStrictEqual } = require('node:util');
const { canonicalJson } = require('./canonical-json');

// 本机连接器同时返回 JSON 文本与结构化结果。只有两者完全相同才省去文本副本。
// 保留每次调用的时间、状态、参数和错误，重复的完整输出指向首次出现的记录。
function workspaceEvidence(output, index, seen, instructions) {
    const value = output?.structuredContent;
    if (!value?.workspaceDeviceId || !/^workspace\./.test(value.action) || output.isError || output.error) return output;
    if (output.content?.length === 1 && output.content[0]?.type === 'text' && Object.keys(output.content[0]).length === 2) {
        try {
            if (isDeepStrictEqual(JSON.parse(output.content[0].text), value)) {
                const { content: _copy, ...rest } = output;
                output = rest;
            }
        } catch (_) { /* 非 JSON 或不同内容仍须交给核验模型。 */ }
    }
    const key = canonicalJson(output);
    if (seen.has(key)) return { action: value.action, worktreeName: value.worktreeName,
        identicalOutputAt: seen.get(key), message: '完整输出与指定序号的观察相同，序号从 1 开始。' };
    seen.set(key, index + 1);
    if (Array.isArray(value.instructions)) {
        const refs = value.instructions.map(item => {
            if (!item?.content || !item.digest || !item.path) return item;
            const instruction = canonicalJson(item);
            if (!instructions.has(instruction)) {
                instructions.set(instruction, index + 1);
                return item;
            }
            const { content: _text, ...metadata } = item;
            return { ...metadata, identicalInstructionAt: instructions.get(instruction) };
        });
        return { ...output, structuredContent: { ...value, instructions: refs } };
    }
    return output;
}

function inputPreview(value) {
    const preview = truncateJsonStrings(require('./agent-traces').redactTraceValue(value), 500);
    return JSON.stringify(preview).length > 4000
        ? { omitted: true, message: '参数过大，未完整展示；不得据此推断执行成功。' } : preview;
}

function verificationObservations(observations, { fullOutput = false } = {}) {
    const seen = new Map(), instructions = new Map();
    return observations.map((item, index) => {
        const tool = item.tool || item.toolName || item.name;
        let output = Object.hasOwn(item, 'output') ? item.output : tool
            ? { executed: false, message: '没有工具输出，不能据此判定执行完成。' } : item;
        if (tool === 'tools.describe' || tool === 'tools.search' || output?.executed === false && output?.type === 'tool_contract_required') output = { executed: false, kind: tool,
            message: '只发现或读取了工具契约，不是业务执行或交付证据。' };
        else if (output?.type === 'tools_batch_read' && Array.isArray(output.results)) output = { ...output,
            results: output.results.map(result => ({ toolName: result.toolName, output: projectMcpOutput(result.output) })) };
        else output = projectMcpOutput(output);
        if (fullOutput && (tool === 'tools.execute' || /^mcp\.0\.workspace\./.test(tool))) output = workspaceEvidence(output, index, seen, instructions);
        if (['agent_wait', 'agent_join'].includes(output?.type)) {
            output = { ...output };
            for (const key of ['children', 'results', 'failures']) if (Array.isArray(output[key])) {
                output[key] = output[key].map(({ metadata: _metadata, ...child }) => child);
            }
        }
        return { tool, ...(item.evidenceId ? { evidenceId: item.evidenceId, sourceRunId: item.sourceRunId, operationKey: item.operationKey, observedAt: item.observedAt, status: item.status } : {}), ...(!['tools.search', 'tools.describe'].includes(tool) && item.input != null ? { inputPreview: inputPreview(item.input) } : {}),
            ...(item.error ? { error: String(item.error).slice(0, 500) } : {}), output: fullOutput ? output : truncateJsonStrings(output, 500) };
    });
}

// 规划时的摘要不能充当完整交付证据；读取原文仍检查当前账号和对象完整性。
async function resolveVerificationObservations(observations, user, deps = {}) {
    const cas = require('./agent-artifact-cas');
    let tenant;
    let bytes = 0;
    const resolved = [];
    for (const item of observations) {
        let output = item.output;
        if (require('./agent-working-memory-artifacts').isWorkingMemoryOutputPartial(output)) {
            if (!output.rawOutputRef) throw Object.assign(new Error('核验证据缺少完整原文引用。'), { code: 'VERIFICATION_EVIDENCE_INCOMPLETE' });
            tenant ||= await (deps.tenant || require('./agent-tenant-context').assertTenantContext)(user);
            const params = { ref: output.rawOutputRef, userId: user.id, tenantId: tenant.tenantId };
            const object = await (deps.stat || cas.statObject)(params);
            if (!object || object.owner_user_id !== Number(user.id) || object.kind !== 'workmem_output' || object.content_digest !== output.rawOutputDigest) throw Object.assign(new Error('核验原文引用已失效或无权访问。'), { code: 'VERIFICATION_EVIDENCE_INCOMPLETE' });
            bytes += Number(object.byte_size);
            if (!Number.isFinite(bytes) || bytes > 32 * 1024 * 1024) throw Object.assign(new Error('核验原文超过本次读取容量。'), { code: 'VERIFICATION_CONTEXT_LIMIT' });
            const { buffer } = await (deps.read || cas.readBuffer)(params);
            output = JSON.parse(buffer.toString('utf8'));

        }
        resolved.push({ ...item, output });
    }
    return verificationObservations(resolved, { fullOutput: true });
}

// 只压缩相同工具逐字相同的大段回执。时间、状态、操作标识、失败和每次调用的顺序都保留。
function referenceRepeatedOutputs(items) {
    const first = new Map();
    return items.map((item, index) => {
        if (!item.tool || item.error || item.output == null) return item;
        const value = JSON.stringify(item.output);
        if (value.length < 512) return item;
        const key = JSON.stringify([item.tool, value]);
        if (!first.has(key)) {
            first.set(key, index + 1);
            return item;
        }
        return { ...item, output: { identicalOutputAt: first.get(key), message: '本次完整输出与该序号的输出完全相同，序号从 1 开始。' } };
    });
}

module.exports = { workspaceEvidence, referenceRepeatedOutputs, verificationObservations, resolveVerificationObservations };
