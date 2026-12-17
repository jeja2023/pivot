'use strict';

const { getRuntimeSettingValue, RUNTIME_SETTING_KEYS } = require('./runtime-settings');

function auxiliaryTimeoutMs() {
    return getRuntimeSettingValue(RUNTIME_SETTING_KEYS.modelAuxiliaryTimeoutMs);
}

function localModelTimeout(error, timeoutMs) {
    if (error?.response || error?.syscall || !['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code)) return false;
    const elapsed = error.modelTimeoutMs || Number(/^timeout of (\d+)ms exceeded$/i.exec(error.message || '')?.[1]);
    return Boolean(elapsed && (timeoutMs === undefined || elapsed === timeoutMs));
}

module.exports = { auxiliaryTimeoutMs, localModelTimeout };
