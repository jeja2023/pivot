const { trackModelRequest } = require('../model-request-monitor');
const { forwardChatCompletion } = require('../model-forwarder');
const { acquireModelCapacity } = require('../model-runtime');
const { auxiliaryTimeoutMs } = require('../model-timeouts');
const { buildChatCompletionsUrl, buildModelHeaders } = require('../model-adapter');
const { buildThinkingControlPayload, recordModelTokenUsage } = require('../models');
const { estimateTokens } = require('../../llm');
const {
    MEMORY_TYPES,
    MIN_MEMORY_CONTENT_CHARS,
    MODEL_EXTRACTION_MAX_OUTPUT_TOKENS,
    MODEL_EXTRACTION_MAX_CANDIDATES,
    MODEL_EXTRACTION_DISABLED,
    clamp,
    normalizeMemoryType,
    normalizeMemoryContent,
    normalizeSourceMessageIds,
    hasSensitiveContent,
    hasUnsafeMemoryInstruction,
    MEMORY_ORIGINS,
    MEMORY_ASSERTED_BY,
    fingerprintMemory,
    contentText
} = require('./memory-utils');
const { classifyMemory } = require('../memory-governance');
const { memoryUserText, isTemporaryInstruction, responsePreferenceKey, applyAutomaticCandidatePolicy, splitResponsePreference, dedupeAutomaticCandidates } = require('./memory-candidate-policy');

const MODEL_EXTRACTION_FAILURE_COOLDOWN_MS = Math.max(
    10000,
    Number.parseInt(process.env.LONG_TERM_MEMORY_LLM_FAILURE_COOLDOWN_MS, 10) || 120000
);
const modelExtractionCooldowns = new Map();

function modelExtractionKey(modelCfg = {}) {
    return String(modelCfg.id || modelCfg.url || modelCfg.model_name || modelCfg.name || 'default');
}

function isModelExtractionCircuitOpen(modelCfg = {}) {
    const key = modelExtractionKey(modelCfg);
    const until = Number(modelExtractionCooldowns.get(key) || 0);
    if (!until) return false;
    if (until <= Date.now()) {
        modelExtractionCooldowns.delete(key);
        return false;
    }
    return true;
}

function markModelExtractionTimeout(modelCfg = {}) {
    modelExtractionCooldowns.set(modelExtractionKey(modelCfg), Date.now() + MODEL_EXTRACTION_FAILURE_COOLDOWN_MS);
}

function clearModelExtractionCooldown(modelCfg = {}) {
    modelExtractionCooldowns.delete(modelExtractionKey(modelCfg));
}

function buildEvidenceExcerpt(sourceText, requestedExcerpt, candidateContent) {
    const source = memoryUserText(sourceText).replace(/\s+/g, ' ').trim();
    const requested = String(requestedExcerpt || '').replace(/\s+/g, ' ').trim();
    const candidate = String(candidateContent || '').replace(/\s+/g, ' ').trim();
    const excerpt = requested && source.includes(requested) && requested.length >= 4 ? requested
        : candidate && source.includes(candidate) ? candidate : '';
    if (!excerpt) return '';
    const sentence = source.split(/(?<=[。！？!?；;])/u).find(part => part.includes(excerpt)) || source;
    if (/[？?]|例如|比如|假设/.test(sentence) || (isTemporaryInstruction(sentence) && !isTemporaryInstruction(excerpt))) return '';
    return excerpt.slice(0, 400);
}

function resolveCandidateEvidence(raw = {}, content = '', context = {}) {
    const sourceMessages = Array.isArray(context.sourceMessages) ? context.sourceMessages : [];
    const byId = new Map(sourceMessages.filter(message => message?.role === 'user').map(message => [Number(message?.id), message]));
    const requested = normalizeSourceMessageIds(
        raw.sourceMessageIds || raw.source_message_ids || raw.evidenceMessageIds || raw.evidence_message_ids
            || raw.sourceMessageId || raw.source_message_id || raw.evidenceMessageId || raw.evidence_message_id
    );
    return requested.filter(id => byId.has(id)).map(messageId => ({
        messageId,
        excerpt: buildEvidenceExcerpt(byId.get(messageId)?.content, raw.evidenceSnippet || raw.evidence_snippet || raw.evidence, content)
    })).filter(item => item.excerpt);
}

function normalizeExtractorCandidates(rawCandidates = [], context = {}) {
    const sourceSessionId = context.sessionId || null;
    const byKey = new Map();
    (Array.isArray(rawCandidates) ? rawCandidates : []).forEach(raw => {
        if (!raw || typeof raw !== 'object') return;
        const content = normalizeMemoryContent(raw.content || raw.memory || raw.text || raw.value || '');
        if (content.length < MIN_MEMORY_CONTENT_CHARS || hasSensitiveContent(content) || hasUnsafeMemoryInstruction(content)) return;
        const sourceEvidence = resolveCandidateEvidence(raw, content, context);
        // 没有明确用户消息引用的模型事实只是断言，不具备可追溯来源，不能自动入库。
        if (sourceEvidence.length === 0) return;
        const requestedType = normalizeMemoryType(raw.type || raw.category);
        const candidate = applyAutomaticCandidatePolicy(buildCandidate({
            type: requestedType,
            governanceClass: classifyMemory({ type: requestedType, category: raw.category, content }),
            content,
            salience: clamp(raw.salience ?? raw.importance, 0, 1, 0.55),
            confidence: clamp(raw.confidence, 0, 1, 0.7),
            sourceSessionId,
            sourceMessageIds: sourceEvidence.map(item => item.messageId),
            sourceEvidence,
            origin: MEMORY_ORIGINS.automatic,
            assertedBy: MEMORY_ASSERTED_BY.user,
            factKey: raw.factKey || raw.fact_key || ''
        }), sourceEvidence.map(item => item.excerpt).join('\n'), { ...context,
            scopeEvidence: (context.sourceMessages || []).filter(message => sourceEvidence.some(item => item.messageId === Number(message.id)))
                .map(message => memoryUserText(message.content)).join('\n') });
        if (!candidate) return;
        const key = fingerprintMemory(candidate.type, candidate.content);
        const existing = byKey.get(key);
        if (!existing || candidate.salience > existing.salience) byKey.set(key, candidate);
    });
    const candidates = Array.from(byKey.values()).flatMap(candidate => {
        const parts = candidate.type === MEMORY_TYPES.preference ? splitResponsePreference(candidate.content) : [candidate.content];
        return parts.map(content => ({ ...candidate, content, factKey: candidate.type === MEMORY_TYPES.preference ? responsePreferenceKey(content) || candidate.factKey : candidate.factKey }));
    });
    return dedupeAutomaticCandidates(candidates).slice(0, MODEL_EXTRACTION_MAX_CANDIDATES);
}

function parseExtractorJsonResult(text) {
    const raw = String(text || '').trim()
        .replace(/^```(?:json)?/i, '')
        .replace(/```$/i, '')
        .trim();
    const attempts = [raw];
    const firstObject = raw.indexOf('{');
    const lastObject = raw.lastIndexOf('}');
    if (firstObject !== -1 && lastObject > firstObject) attempts.push(raw.slice(firstObject, lastObject + 1));
    const firstArray = raw.indexOf('[');
    const lastArray = raw.lastIndexOf(']');
    if (firstArray !== -1 && lastArray > firstArray) attempts.push(raw.slice(firstArray, lastArray + 1));

    for (const attempt of attempts) {
        try {
            const parsed = JSON.parse(attempt);
            if (Array.isArray(parsed)) return { candidates: parsed, valid: true };
            if (Array.isArray(parsed?.memories)) return { candidates: parsed.memories, valid: true };
            if (Array.isArray(parsed?.candidates)) return { candidates: parsed.candidates, valid: true };
        } catch (_err) {
            // 尝试下一个宽松 JSON 边界提取
        }
    }
    return { candidates: [], valid: false };
}

function parseExtractorJson(text) {
    return parseExtractorJsonResult(text).candidates;
}

function extractModelMessageText(data) {
    const message = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.output_text;
    return contentText(message);
}

function reportedTokenCount(usage, keys = []) {
    for (const key of keys) {
        const value = Number(usage?.[key]);
        if (Number.isFinite(value) && value >= 0) return Math.floor(value);
    }
    return null;
}

async function recordMemoryExtractionUsage(userId, modelCfg, messages, responseData) {
    if (!Number.isSafeInteger(Number(userId)) || !Number.isSafeInteger(Number(modelCfg?.id))) return;
    const usage = responseData?.usage || {};
    const inputTokens = reportedTokenCount(usage, ['input_tokens', 'prompt_tokens', 'inputTokens'])
        ?? estimateTokens(JSON.stringify(buildExtractorMessages(messages)));
    const outputText = extractModelMessageText(responseData);
    const outputTokens = reportedTokenCount(usage, ['output_tokens', 'completion_tokens', 'outputTokens'])
        ?? estimateTokens(outputText);
    const totalTokens = reportedTokenCount(usage, ['total_tokens', 'totalTokens']) ?? inputTokens + outputTokens;
    await recordModelTokenUsage(userId, modelCfg.id, totalTokens, 'memory_extraction', inputTokens, outputTokens);
}

function isModelExtractionTimeoutError(error) {
    const code = String(error?.code || '').toUpperCase();
    const message = String(error?.message || error || '').toLowerCase();
    return ['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(code)
        || /timeout|timed out|超时/.test(message);
}

function buildExtractorMessages(messages = []) {
    const source = messages
        // 助手回答可能包含推测；自动提取的稳定事实必须以用户实际声明为依据。
        .filter(message => message?.role === 'user')
        .map(message => {
            const text = memoryUserText(message.content).slice(0, 4000);
            return `[message_id:${message.id} role:${message.role}]\n${text}`;
        })
        .join('\n\n');
    return [
        {
            role: 'system',
            content: [
                'Extract durable long-term memory candidates from the conversation.',
                'Return only JSON with this shape: {"memories":[{"type":"preference|fact|decision|episode","category":"preference|fact|temporary","factKey":"stable-subject:attribute","content":"...","sourceMessageIds":[123],"evidenceSnippet":"exact quote from that message","salience":0.0,"confidence":0.0}]}',
                'Keep only stable user preferences, project/task facts, long-term decisions, or useful historical episodes.',
                'Do not turn one-off requests, questions, hypothetical examples, quoted material or attachment contents into personal facts. A correction replaces the same stable attribute; use a consistent factKey.',
                'Each preference candidate captures exactly one attribute. Split language, order, verbosity and format preferences into separate candidates.',
                'Do not include secrets, tokens, passwords, private keys, payment card numbers, phone numbers, government IDs, or transient chit-chat.',
                'Every candidate must cite one or more message_id values shown below and an exact supporting quote. Use concise standalone content. Return at most 8 memories.'
            ].join('\n')
        },
        {
            role: 'user',
            content: source || 'No source messages.'
        }
    ];
}

async function extractMemoryCandidatesWithModel(messages = [], context = {}) {
    const sourceMessages = messages.filter(message => message?.role === 'user' && memoryUserText(message.content));
    if (!sourceMessages.length) return { candidates: [], completed: true, reason: 'no_user_evidence' };
    if (MODEL_EXTRACTION_DISABLED || !context.modelCfg?.url) return { candidates: [], completed: false, reason: 'disabled_or_unavailable' };
    const modelCfg = context.modelCfg;
    const url = buildChatCompletionsUrl(modelCfg.url);
    const timeout = auxiliaryTimeoutMs();
    const deadline = AbortSignal.timeout(timeout);
    const monitored = trackModelRequest(modelCfg, { user: context.user, source: 'memory', taskId: context.sessionId,
        signal: context.signal ? AbortSignal.any([context.signal, deadline]) : deadline });
    const { signal } = monitored;
    let res, releaseCapacity;
    try {
        releaseCapacity = await acquireModelCapacity(modelCfg, { signal, queueClass: monitored.queueClass });
        res = await forwardChatCompletion({
            modelCfg,
            user: context.user || null,
            url,
            headers: buildModelHeaders(modelCfg, { acceptJson: true }),
            signal,
            data: {
                model: modelCfg.model_name || modelCfg.name || modelCfg.model || 'memory-extractor',
                messages: buildExtractorMessages(sourceMessages),
                temperature: 0,
                stream: false,
                max_tokens: MODEL_EXTRACTION_MAX_OUTPUT_TOKENS,
                response_format: { type: 'json_object' },
                // 抽取要求严格 JSON，思维链会挤占有限的输出预算并把 JSON 截断。
                ...buildThinkingControlPayload(modelCfg)
            }
        });
    } catch (error) {
        if (deadline.aborted && !context.signal?.aborted) throw Object.assign(new Error('长期记忆模型抽取超时。'), { code: 'ECONNABORTED' });
        throw error;
    } finally { monitored.finish(); releaseCapacity?.(); }
    const parsed = parseExtractorJsonResult(extractModelMessageText(res.data));
    await recordMemoryExtractionUsage(context.user?.id, modelCfg, messages, res.data);
    return {
        candidates: normalizeExtractorCandidates(parsed.candidates, {
            sessionId: context.sessionId,
            projectId: context.projectId,
            sourceMessages: messages.filter(message => message?.role === 'user')
        }),
        completed: parsed.valid,
        reason: parsed.valid ? '' : 'invalid_response'
    };
}

function buildCandidate({ type, governanceClass = '', retentionMode = '', factKey = '', scope = 'user', scopeReference = '', projectId = '', expiresAt = null, content, salience, confidence, sourceSessionId, sourceMessageIds, sourceEvidence = [], origin = MEMORY_ORIGINS.automatic, assertedBy = MEMORY_ASSERTED_BY.user }) {
    const normalizedType = normalizeMemoryType(type);
    const temporary = normalizedType === MEMORY_TYPES.episode;
    return {
        type: normalizedType,
        governanceClass,
        retentionMode,
        factKey,
        // 历史片段在来源会话内有用，但不能静默升级为跨会话的用户事实。
        scope: temporary ? 'session' : scope,
        scopeReference: temporary ? String(sourceSessionId || scopeReference || '').slice(0, 160) : scopeReference,
        projectId,
        expiresAt,
        content: normalizeMemoryContent(content),
        salience,
        confidence,
        sourceSessionId,
        sourceMessageIds,
        sourceEvidence,
        origin,
        assertedBy
    };
}

function splitMeaningfulLines(text) {
    return String(text || '')
        .split(/[\r\n。！!；;]+|(?<=[?？])/u)
        .map(line => line.trim())
        .filter(line => line.length >= MIN_MEMORY_CONTENT_CHARS)
        .slice(0, 20);
}

function classifyLine(line) {
    const text = String(line || '').trim();
    if (!text || hasSensitiveContent(text) || hasUnsafeMemoryInstruction(text)) return null;
    if (/[？?]|(?:是不是|是否|如何|怎么|例如|假设|比如)|\b(?:what if|for example|how do)\b/i.test(text)) return null;
    if (isTemporaryInstruction(text)) return { type: MEMORY_TYPES.episode, salience: 0.4, confidence: 0.65 };
    if (responsePreferenceKey(text) && /以后|今后|每次|默认|习惯|偏好|喜欢|prefer|always|from now on/i.test(text)) {
        return { type: MEMORY_TYPES.preference, salience: 0.8, confidence: 0.8 };
    }
    if (/(我|本人|用户).{0,8}(喜欢|偏好|习惯|希望|倾向|不喜欢|不要|默认|优先|更喜欢)/.test(text)
        || /(prefer|preference|like|dislike|default|always|never)/i.test(text)) {
        return { type: MEMORY_TYPES.preference, salience: 0.78, confidence: 0.72 };
    }
    if (/(决定|约定|确认|以后|长期|固定|统一|最终|不再|保持|采用)/.test(text)
        || /(decided|decision|agreed|keep using|standardize)/i.test(text)) {
        return { type: MEMORY_TYPES.decision, salience: 0.86, confidence: 0.7 };
    }
    if (/(项目|任务|系统|模块|接口|数据库|表|字段|版本|部署|环境|模型|用户|团队|客户|需求).{0,80}(是|为|叫|使用|采用|位于|属于|负责|需要|已经|正在)/.test(text)
        || /(project|task|module|database|api|service|version|uses|requires|located)/i.test(text)) {
        return { type: MEMORY_TYPES.fact, salience: 0.68, confidence: 0.68 };
    }
    if (text.length >= 24 && /(今天|刚才|上次|这轮|之前|已经|完成|修复|新增|讨论|提到)/.test(text)) {
        return { type: MEMORY_TYPES.episode, salience: 0.48, confidence: 0.52 };
    }
    return null;
}

function extractMemoryCandidatesFromMessages(messages = [], context = {}) {
    const sourceSessionId = context.sessionId || messages.find(message => message.session_id)?.session_id || null;
    const candidates = [];
    messages
        .filter(message => message?.role === 'user')
        .forEach(message => {
            splitMeaningfulLines(memoryUserText(message.content)).forEach(line => {
                const classification = classifyLine(line);
                if (!classification) return;
                const candidate = applyAutomaticCandidatePolicy(buildCandidate({
                    ...classification,
                    content: line,
                    sourceSessionId,
                    sourceMessageIds: [message.id],
                    sourceEvidence: [{ messageId: message.id, excerpt: line }],
                    origin: MEMORY_ORIGINS.automatic,
                    assertedBy: MEMORY_ASSERTED_BY.user
                }), line, { ...context, sessionId: sourceSessionId, scopeEvidence: memoryUserText(message.content) });
                if (!candidate) return;
                const parts = candidate.type === MEMORY_TYPES.preference ? splitResponsePreference(candidate.content) : [candidate.content];
                parts.forEach(content => candidates.push({ ...candidate, content,
                    factKey: candidate.type === MEMORY_TYPES.preference ? responsePreferenceKey(content) || candidate.factKey : candidate.factKey }));
            });
        });

    return dedupeAutomaticCandidates(candidates);
}

module.exports = {
    normalizeExtractorCandidates,
    parseExtractorJson,
    extractModelMessageText,
    isModelExtractionTimeoutError,
    isModelExtractionCircuitOpen,
    markModelExtractionTimeout,
    clearModelExtractionCooldown,
    buildExtractorMessages,
    extractMemoryCandidatesWithModel,
    buildCandidate,
    splitMeaningfulLines,
    classifyLine,
    extractMemoryCandidatesFromMessages
};
