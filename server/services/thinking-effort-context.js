'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { normalizeThinkingEffortOverride } = require('./models');

const thinkingEffortStore = new AsyncLocalStorage();

function getScopedThinkingEffort() {
    return thinkingEffortStore.getStore() || '';
}

function runWithThinkingEffort(effort, fn) {
    const normalized = normalizeThinkingEffortOverride(effort);
    if (!normalized) return fn();
    return thinkingEffortStore.run(normalized, fn);
}

function thinkingEffortMiddleware(req, _res, next) {
    const raw = req?.body?.thinkingEffort;
    const normalized = typeof raw === 'string' ? normalizeThinkingEffortOverride(raw) : '';
    if (!normalized) return next();
    return thinkingEffortStore.run(normalized, () => next());
}

module.exports = {
    getScopedThinkingEffort,
    runWithThinkingEffort,
    thinkingEffortMiddleware
};
