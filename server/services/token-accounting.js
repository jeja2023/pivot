function toSafeTokenCount(value) {
    return Math.max(Number.parseInt(value, 10) || 0, 0);
}

function normalizeTokenUsage({ inputTokens = 0, outputTokens = 0, totalTokens = 0 } = {}) {
    const input = toSafeTokenCount(inputTokens);
    let output = toSafeTokenCount(outputTokens);
    let total = toSafeTokenCount(totalTokens);

    if (total <= 0) total = input + output;
    if (total < input + output) total = input + output;
    if (output < total - input) output = total - input;

    return {
        inputTokens: input,
        outputTokens: output,
        totalTokens: input + output
    };
}

// 制作任务和日额度共用同一份用量。仅在确有输入与回复时判定双零异常，单侧零值原样保留。
function resolveGenerationUsage(ref, estimates, { failed = false } = {}) {
    const usage = ref?.usage || {};
    const count = value => (typeof value === 'number' || typeof value === 'string' && /^\d+$/u.test(value.trim()))
        && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
    let input = count(usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? ref?.inputTokens);
    let output = count(usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? ref?.outputTokens);
    let total = count(usage.total_tokens ?? usage.totalTokens ?? ref?.totalTokens);
    if (failed) return { inputTokens: input, outputTokens: output, inputEstimated: false, outputEstimated: false,
        totalTokens: Math.max(total || 0, (input || 0) + (output || 0)) };
    const zeroReport = estimates.inputTokens > 0 && estimates.outputTokens > 0
        && (input === 0 && output === 0 || total === 0 && !input && !output);
    if (zeroReport) {
        input = output = null;
        if (!total) total = null;
    }
    const inputEstimated = input === null, outputEstimated = output === null;
    if (total > 0) {
        if (input === null && output === null) {
            const sum = estimates.inputTokens + estimates.outputTokens;
            input = sum ? Math.round(total * (estimates.inputTokens / sum)) : 0;
        }
        if (input === null && total >= output) input = total - output;
        if (output === null && total >= input) output = total - input;
    }
    const tokens = normalizeTokenUsage({ inputTokens: input ?? estimates.inputTokens,
        outputTokens: output ?? estimates.outputTokens, totalTokens: total });
    return { ...tokens, inputEstimated, outputEstimated: outputEstimated || tokens.outputTokens !== output,
        ...(zeroReport ? { zeroReport: true } : {}) };
}

function estimateEmbeddingTokens(inputs, estimateTokens) {
    const list = Array.isArray(inputs) ? inputs : [inputs];
    return list.reduce((sum, item) => sum + estimateTokens(
        Array.isArray(item) ? item.join(' ') : String(item || '')
    ), 0);
}

module.exports = {
    estimateEmbeddingTokens,
    normalizeTokenUsage,
    resolveGenerationUsage,
    toSafeTokenCount
};
