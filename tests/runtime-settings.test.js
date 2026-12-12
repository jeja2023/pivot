const test = require('node:test');
const assert = require('node:assert/strict');
const {
    RUNTIME_SETTING_KEYS,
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

test('runtime setting bootstrap normalization clamps invalid environment values through the same contract', () => {
    const key = RUNTIME_SETTING_KEYS.maxConcurrentAiRequests;
    assert.equal(normalizeRuntimeSettingValue(key, 0).error !== undefined, true);
    assert.equal(normalizeRuntimeSettingValue(key, 99999).error !== undefined, true);
    assert.equal(normalizeRuntimeSettingValue(key, 8).value, 8);
});
