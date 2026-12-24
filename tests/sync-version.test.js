'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const run = require('node:util').promisify(execFile);

test('版本同步兼容仅有徽标和同时保留页脚的 README', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-version-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const script = path.join(root, 'scripts', 'sync_version.js');
    await fs.mkdir(path.dirname(script));
    await fs.copyFile(path.resolve(__dirname, '../scripts/sync_version.js'), script);
    await fs.writeFile(path.join(root, 'CHANGELOG.md'), '## [v1.2.3] - 2026-12-24\n');
    await fs.writeFile(path.join(root, 'package.json'), '{}');
    await fs.writeFile(path.join(root, 'package-lock.json'), '{"packages":{"":{}}}');
    const readme = path.join(root, 'README.md');
    for (const footer of ['', '\n**当前版本** v1.2.2']) {
        const source = '![版本](badge/%E7%89%88%E6%9C%AC-1.2.2-blue)' + footer;
        await fs.writeFile(readme, source);
        await run(process.execPath, [script]);
        assert.equal(await fs.readFile(readme, 'utf8'), source.replaceAll('1.2.2', '1.2.3'));
    }
});
