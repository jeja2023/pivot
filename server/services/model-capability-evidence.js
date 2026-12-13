const { createHash } = require('node:crypto');
const { usesAgentResponses } = require('./agent-responses-protocol');
const { normalizeToolCallMode } = require('./model-tool-call-capabilities');
const { CAPABILITY_LABELS } = require('../../client/chat/dag-definition');

const CAPABILITY_VERSIONS = { chinese_qa: 1, json_output: 1, tool_arguments: 1, multi_step_planning: 2 };
const DAY = 24 * 60 * 60 * 1000;

function protocol(model) { return usesAgentResponses(model) ? 'responses' : 'chat_completions'; }

function fingerprint(model, capability) {
    const values = [model.id, model.user_id, model.url, model.model_name || model.name, model.user_agent || '', protocol(model),
        Number(model.temperature ?? 0), Number(model.max_tokens || 0), Number(model.max_input_tokens || 0),
        Number(model.context_window_tokens || 0), model.thinking_control_mode || '', Number(model.chat_thinking_enabled || 0), model.thinking_effort || ''];
    if (capability === 'tool_arguments') values.push(normalizeToolCallMode(model.tool_call_mode));
    const revision = model.capability_evidence?.deploymentRevision;
    if (revision) values.push(revision);
    return createHash('sha256').update(JSON.stringify([CAPABILITY_VERSIONS[capability], capability, ...values])).digest('hex');
}

function evidenceRecord(model, capability, result, checkedAt) {
    return { version: CAPABILITY_VERSIONS[capability], modality: 'text', protocol: protocol(model), fingerprint: fingerprint(model, capability),
        checkedAt: new Date(checkedAt).toISOString(), expiresAt: new Date(checkedAt + 30 * DAY).toISOString(), ...result };
}

function capabilityEvidence(model, now = Date.now()) {
    const verifiedCapabilities = [];
    const items = Object.entries(CAPABILITY_LABELS).map(([capability, label]) => {
        const row = model.capability_evidence?.[capability];
        const version = CAPABILITY_VERSIONS[capability];
        let status = row?.status || 'unverified';
        if (row && (row.version !== version || row.fingerprint !== fingerprint(model, capability) || !(Date.parse(row.expiresAt) > now))) status = 'stale';
        if (status === 'passed') verifiedCapabilities.push(capability);
        return { capability, label, status, version: row?.version ?? version, modality: 'text', protocol: row?.protocol ?? protocol(model),
            scenario: capability === 'multi_step_planning' ? '数据汇总与完整性核验' : '基础文本处理',
            checkedAt: row?.checkedAt || null, expiresAt: row?.expiresAt || null,
            reason: status === 'stale' ? '模型配置已变化或证据已到期，请重新验证。' : row?.reason || '' };
    });
    return { verifiedCapabilities, items };
}

module.exports = { capabilityEvidence, evidenceRecord, fingerprint };
