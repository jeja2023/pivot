'use strict';

const { readTypedEnv } = require('../config/env-registry');
const { normalizeActionId, sanitizeDecisionContext } = require('./decision-provider');
const { getDecisionPreferenceWithinBudget } = require('./decision-preferences');

async function resolveRoutingDecision(input, deps = {}) {
    const { scenario, taskState, tenantId, userId, candidates, fallbackActionId,
        actionScores = {}, baselineVersion = 'routing-rules-v1', signal, env = process.env } = input;

    signal?.throwIfAborted();
    const context = sanitizeDecisionContext({ scenario, tenantId, taskState, candidates });
    const mode = readTypedEnv('PIVOT_DECISION_PROVIDER_MODE', env) === 'disabled' ? 'disabled' : 'rules';
    const allowed = context.candidates.filter(candidate => candidate.allowed && !candidate.requiresApproval);
    const canUsePreference = mode === 'rules' && readTypedEnv('PIVOT_DECISION_PREFERENCES_ENABLED', env) && allowed.length > 1;
    const preference = canUsePreference
        ? await getDecisionPreferenceWithinBudget({ userId, tenantId, scenario },
            readTypedEnv('PIVOT_DECISION_PREFERENCE_TIMEOUT_MS', env), deps.getDecisionPreference)
        : null;
    signal?.throwIfAborted();
    const fallback = allowed.find(candidate => candidate.id === normalizeActionId(fallbackActionId))?.id || '';
    const preferred = allowed.find(candidate => candidate.id === normalizeActionId(preference?.actionId));
    const scores = Object.fromEntries(allowed.map(({ id }) => [id, {
        confidence: Math.max(0, Math.min(1, Number(actionScores[id]) || 0)), support: Number(id === fallback)
    }]));
    const suggested = allowed.slice().sort((a, b) => scores[b.id].confidence - scores[a.id].confidence
        || scores[b.id].support - scores[a.id].support || a.id.localeCompare(b.id))[0]?.id || '';
    const selectedActionId = preferred?.id || fallback;
    const suggestedActionId = preferred?.id || suggested;
    const policy = {
        policyVersion: baselineVersion, mode, selectedActionId, suggestedActionId, fallbackActionId: fallback,
        confidence: preferred ? 1 : scores[suggestedActionId]?.confidence || 0, threshold: 0, scores,
        reasonCode: preferred ? 'explicit_preference' : mode === 'disabled' ? 'policy_disabled' : 'routing_rules',
        preferenceId: preferred ? String(preference.id || '').slice(0, 128) : '', applied: Boolean(preferred)
    };
    return { context, policy, selectedActionId };
}

module.exports = { resolveRoutingDecision };
