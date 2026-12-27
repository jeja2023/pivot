'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('A1: server/db/client.js 零反向依赖 server/services 且通过钩子与基础设施层解耦', () => {
    const clientSource = read('server/db/client.js');
    assert.doesNotMatch(clientSource, /require\(['"][^'"]*services\//);
    assert.match(clientSource, /function registerDbHooks\(/);
    assert.match(clientSource, /require\('\.\.\/request-context'\)/);
    assert.match(clientSource, /require\('\.\.\/repositories\/analysis-security-journal'\)/);

    const requestContextFacade = read('server/services/request-context.js');
    assert.match(requestContextFacade, /require\('\.\.\/request-context'\)/);

    const archCheck = read('scripts/check_architecture_boundaries.js');
    assert.match(archCheck, /server\/db\/client\.js 不得反向依赖 server\/services/);

    const observability = read('server/services/observability.js');
    assert.match(observability, /registerDbHooks\(\{ recordSlowSql \}\)/);

    const securityJournal = read('server/services/data-analysis/bi/security-journal.js');
    assert.match(securityJournal, /registerDbHooks\(\{ securityJournal:/);
});

test('A1: request-context 门面与基础设施模块共享同一 AsyncLocalStorage 上下文', () => {
    const coreCtx = require('../server/request-context');
    const facadeCtx = require('../server/services/request-context');
    assert.equal(coreCtx.getRequestContext, facadeCtx.getRequestContext);
    coreCtx.runWithRequestContext({ requestId: 'req-a1', userId: 7 }, () => {
        assert.equal(facadeCtx.getRequestId(), 'req-a1');
        assert.equal(facadeCtx.getRequestContext().userId, 7);
    });
});
