'use strict';

const path = require('node:path');
const { withIsolatedPostgres } = require('./test_support/isolated_postgres');
process.env.E2E_PPT_TEMPLATE_EVIDENCE_DIR = path.resolve('artifacts/ppt-template-catalog-acceptance/browser');
process.env.PIVOT_E2E_WEBSERVER_TIMEOUT_MS ||= '180000';
withIsolatedPostgres(process.execPath, ['scripts/run_e2e_tests.js', 'tests/e2e/presentation-template-catalog.spec.js'], { settings: ['max_locks_per_transaction = 512'] })
    .then(code => { process.exitCode = code; }).catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
