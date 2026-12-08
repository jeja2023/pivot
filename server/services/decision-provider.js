'use strict';

/*
 * 业务动作决策的通用契约接口。
 * 仅在已通过 Pivot 权限检查的候选动作中进行选择与打分。
 */
const crypto = require('crypto');

const MAX_ACTIONS = 32;
const MAX_DESCRIPTION_LENGTH = 400;
const ACTION_ID_RE = /^[a-z][a-z0-9._:-]{0,95}$/;

function safeText(value, maxLength = 160) {
    return String(value ?? '')
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLength);
}

function normalizeActionId(value) {
    const actionId = safeText(value, 96).toLowerCase();
    return ACTION_ID_RE.test(actionId) ? actionId : '';
}

function normalizeCandidates(value = []) {
    const seen = new Set();
    const input = Array.isArray(value) ? value : [];
    return input.flatMap(item => {
        const id = normalizeActionId(item?.id || item?.actionId);
        if (!id || seen.has(id)) return [];
        seen.add(id);
        return [{
            id,
            type: safeText(item?.type || 'business_action', 64) || 'business_action',
            description: safeText(item?.description || item?.label || id, MAX_DESCRIPTION_LENGTH),
            source: safeText(item?.source || item?.generationMethod || 'policy_filtered', 80) || 'policy_filtered',
            risk: ['low', 'medium', 'high'].includes(String(item?.risk || '').toLowerCase())
                ? String(item.risk).toLowerCase()
                : 'low',
            requiresApproval: item?.requiresApproval === true,
            allowed: item?.allowed !== false
        }];
    }).slice(0, MAX_ACTIONS);
}

function sanitizeDecisionContext(context = {}) {
    const candidates = normalizeCandidates(context.candidates || context.allowedActions);
    const task = context.taskState && typeof context.taskState === 'object' ? context.taskState
        : context.requestState && typeof context.requestState === 'object' ? context.requestState : {};
    const toolIntent = task.toolIntent && typeof task.toolIntent === 'object' ? task.toolIntent : {};
    return {
        contractVersion: 1,
        decisionId: safeText(context.decisionId || '', 128),
        scenario: safeText(context.scenario || 'unknown', 80) || 'unknown',
        language: ['zh', 'en', 'unknown'].includes(String(context.language || '').toLowerCase())
            ? String(context.language).toLowerCase()
            : 'unknown',
        tenantId: Number.isSafeInteger(Number(context.tenantId)) && Number(context.tenantId) > 0 ? Number(context.tenantId) : null,
        requestState: {
            taskHash: safeText(task.hash || task.taskHash || context.taskHash || '', 128),
            status: safeText(task.status || 'active', 32),
            evidenceNeeds: Array.isArray(task.evidenceNeeds) ? task.evidenceNeeds.map(item => safeText(item, 80)).filter(Boolean).slice(0, 8) : [],
            requestedCapabilities: Array.isArray(toolIntent.requestedCapabilities || task.requestedCapabilities)
                ? (toolIntent.requestedCapabilities || task.requestedCapabilities).map(item => safeText(item, 80)).filter(Boolean).slice(0, 8)
                : [],
            constraintCount: Math.max(0, Math.min(Number(task.constraintCount ?? task.constraints?.length ?? 0) || 0, 32)),
            entityCount: Math.max(0, Math.min(Number(task.entityCount ?? task.entities?.length ?? 0) || 0, 32))
        },
        candidates: candidates.map(({ id, type, description, source, risk, requiresApproval, allowed }) => ({
            id, type, description, source, risk, requiresApproval, allowed
        }))
    };
}

function redactRoutingText(value = '') {
    return String(value || '')
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/(?:sk-|pk-|Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/giu, '[SECRET]')
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, '[EMAIL]')
        .replace(/(?:\+?86[-\s]?)?1[3-9]\d{9}/gu, '[PHONE]')
        .replace(/\b(?:\d{15}|\d{17}[0-9Xx])\b/gu, '[ID]')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, '[IP]')
        .replace(/[A-Za-z]:\\[^\s,，。；;]{1,240}|\/(?:[^\s/]+\/){1,12}[^\s,，。；;]*/gu, '[PATH]')
        .replace(/\b\d{7,}\b/gu, '[NUMBER]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 512);
}

function createDecisionId(prefix = 'decision') {
    return (safeText(prefix, 32) || 'decision') + '_' + crypto.randomUUID();
}

module.exports = { createDecisionId, normalizeActionId, redactRoutingText, sanitizeDecisionContext };
