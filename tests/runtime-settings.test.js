const test = require('node:test');
const assert = require('node:assert/strict');
const {
    RUNTIME_SETTING_KEYS,
    RUNTIME_SETTING_DEFINITION_BY_KEY,
    resolveRuntimeDefault,
    normalizeRuntimeSettingValue
} = require('../server/services/runtime-settings-defs');

test('运行参数默认值区分内置值和实际命中的环境变量，保留零值', () => {
    const definition = { env: ['PIVOT_TEST_RUNTIME_FIRST', 'PIVOT_TEST_RUNTIME_SECOND'], defaultValue: 3 };
    const previous = definition.env.map(name => process.env[name]);
    try {
        for (const name of definition.env) delete process.env[name];
        assert.deepEqual(resolveRuntimeDefault(definition), { value: 3, env: null });
        process.env.PIVOT_TEST_RUNTIME_SECOND = '0';
        assert.deepEqual(resolveRuntimeDefault(definition), { value: 0, env: definition.env[1] });
        process.env.PIVOT_TEST_RUNTIME_FIRST = '2';
        assert.deepEqual(resolveRuntimeDefault(definition), { value: 2, env: definition.env[0] });
    } finally {
        definition.env.forEach((name, index) => {
            if (previous[index] === undefined) delete process.env[name];
            else process.env[name] = previous[index];
        });
    }
});

test('知识库 OCR 的默认值、开关和整数上限一致，重试次数允许为零', () => {
    for (const [name, expected, max] of [
        ['batch_pages', 10, 100], ['max_pages', 1000, 5000], ['retries', 3, 5], ['concurrency', 2, 8]
    ]) {
        const key = 'knowledge_ocr_' + name;
        const definition = RUNTIME_SETTING_DEFINITION_BY_KEY[key];
        assert.equal(definition.defaultValue, expected);
        assert.equal(normalizeRuntimeSettingValue(key, max).value, max);
        assert.equal(normalizeRuntimeSettingValue(key, 0).value, name === 'retries' ? 0 : undefined);
        for (const invalid of [max + 1, -1, 1.1, '4页', '3.1', [2]]) assert.ok(normalizeRuntimeSettingValue(key, invalid).error);
    }
    assert.equal(normalizeRuntimeSettingValue('knowledge_ocr_auto_continue', 'off').value, 0);
    assert.ok(normalizeRuntimeSettingValue('knowledge_ocr_auto_continue', 2).error);
    const definition = RUNTIME_SETTING_DEFINITION_BY_KEY.knowledge_ocr_concurrency;
    const original = process.env[definition.env];
    try {
        process.env[definition.env] = '900';
        assert.deepEqual(resolveRuntimeDefault(definition), { value: 2, env: null });
    } finally {
        if (original === undefined) delete process.env[definition.env];
        else process.env[definition.env] = original;
    }
});

test('非流式补全超时仅接受范围内的整数毫秒，环境变量缺失或非法时沿用 180 秒', () => {
    const key = RUNTIME_SETTING_KEYS.openaiNonStreamTimeoutMs;
    const definition = RUNTIME_SETTING_DEFINITION_BY_KEY[key];
    const original = process.env[definition.env];
    try {
        for (const value of [1000, 600000, 3600000]) {
            process.env[definition.env] = String(value);
            assert.deepEqual(resolveRuntimeDefault(definition), { value, env: definition.env });
            assert.equal(normalizeRuntimeSettingValue(key, value).value, value);
        }
        for (const invalid of ['', '0', '999', '-600000', '3600001', '1234.5', '300s']) {
            process.env[definition.env] = invalid;
            assert.deepEqual(resolveRuntimeDefault(definition), { value: 180000, env: null });
            assert.ok(normalizeRuntimeSettingValue(key, invalid).error);
        }
    } finally {
        if (original === undefined) delete process.env[definition.env];
        else process.env[definition.env] = original;
    }
});

test('runtime setting bootstrap normalization clamps invalid environment values through the same contract', () => {
    const key = RUNTIME_SETTING_KEYS.maxConcurrentAiRequests;
    assert.equal(normalizeRuntimeSettingValue(key, 0).error !== undefined, true);
    assert.equal(normalizeRuntimeSettingValue(key, 99999).error !== undefined, true);
    assert.equal(normalizeRuntimeSettingValue(key, 8).value, 8);
});
