'use strict';

const fields = {
    allow_public_registration: '开放注册', api_access_enabled: 'API 接入', default_model_id: '默认模型编号',
    memory_threshold: '记忆阈值', rag_score_threshold: '检索相似度阈值', rag_top_k: '检索返回数量',
    rag_candidate_limit: '候选数量', rag_chunk_size: '分片大小', rag_chunk_overlap: '分片重叠',
    rag_embedding_mode: '向量模式', rag_embedding_api_url: '向量服务地址', rag_embedding_api_key: '向量服务密钥',
    rag_embedding_model: '向量模型', rag_rerank_enabled: '重排序', rag_rerank_api_url: '重排序服务地址',
    rag_rerank_api_key: '重排序服务密钥', rag_rerank_model: '重排序模型', rag_rerank_protocol: '重排序协议',
    rag_rerank_candidate_limit: '重排序候选数量', rag_rerank_timeout_ms: '重排序超时（毫秒）',
    status: '状态', role: '角色', scope: '可用范围', enabled: '启用状态', approvalRequired: '需要审批',
    riskLevel: '风险等级', usage: '适用说明', api_key: '接口密钥', url: '接口地址', monitor_url: '监控地址',
    name: '模型名称', model_name: '上游模型', user_agent: '客户端标识', allowed_units: '适用部门',
    daily_token_limit: '每日额度', temperature: '采样温度', max_input_tokens: '输入上限', max_tokens: '输出上限',
    context_window_tokens: '上下文窗口', max_concurrent: '并发上限', supports_vision: '视觉能力', supports_video: '视频能力',
    supports_reasoning: '推理能力', chat_thinking_enabled: '深度思考', thinking_control_mode: '思考控制',
    thinking_effort: '思考强度', tool_call_mode: '工具调用模式', input_price_per_million: '输入单价',
    output_price_per_million: '输出单价', price_currency: '计价币种'
};

const labels = {
    true: '是', false: '否', active: '启用', enabled: '启用', disabled: '停用', global: '全局', personal: '个人',
    admin: '管理员', user: '普通用户', low: '低', medium: '中', high: '高'
};

// 仅展示数字和已知枚举。密钥、地址和自填文本只描述配置状态，不把原值复制到审计或导出。
function display(key, value, updated) {
    if (value == null || value === '') return '未配置';
    if (!/(_key|_url|^url|name|usage|user_agent|allowed_units|_model)$/.test(key)) {
        if (Object.hasOwn(labels, value)) return labels[value];
        if (/^-?\d+(?:\.\d+)?$/.test(String(value))) return String(value);
        if (['http', 'llama_cpp', 'tei', 'auto', 'on', 'off', 'USD', 'CNY', '人民币', '美元'].includes(value)) return value;
    }
    return updated ? '已更新' : '已配置';
}

function describeChanges(entries) {
    return entries.flatMap(({ key, label, previous, value, fallback }) => {
        if (!label && !Object.hasOwn(fields, key)) return [];
        if (String(previous ?? '') === String(value ?? '') && previous !== undefined) return [];
        return [{ label: label || fields[key], before: display(key, previous ?? fallback, false),
            after: display(key, value, Boolean(previous)) }];
    });
}

function compareFields(before, after) {
    return describeChanges(Object.keys(after).map(key => ({ key, previous: before[key], value: after[key] })));
}

function auditChange(logAction, req, action, details, options = {}) {
    return async (trx, before, after) => {
        const meta = { ...options, changes: compareFields(before, after) };
        if (logAction.inTransaction) return logAction.inTransaction(trx, req, action, details, meta);
        return logAction(req, action, details, meta);
    };
}

function settingsAudit(req, logAction, action) {
    return async (trx, entries) => {
        const changes = describeChanges(entries);
        const details = changes.map(item => item.label + '：' + item.before + ' → ' + item.after).join('；');
        const feature = entries.every(item => item.key.startsWith('rag_')) ? '模型配置'
            : entries.every(item => item.key === 'api_access_enabled') ? 'API 接入' : undefined;
        if (logAction.inTransaction) await logAction.inTransaction(trx, req, action, details, { changes, feature });
        else logAction(req, action, details, { changes, feature });
    };
}

module.exports = { compareFields, settingsAudit, auditChange };
