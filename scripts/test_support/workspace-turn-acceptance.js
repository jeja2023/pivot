'use strict';

// 在单独的临时副本检查模型未见过的输入，不向模型提供保留用例或修改原工作树。
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { runGit } = require('../../desktop/local-workspace-automation');
const { runWorkspaceCheck } = require('../../desktop/workspace-check');
const { digest } = require('../../server/services/agent-verification-policy');

async function checkRound(tree, phase, baseline, previous, owner, labels) {
    const input = Object.fromEntries(Object.keys(baseline).map(file => [file, fs.readFileSync(path.join(tree, file), 'utf8')]));
    const paths = ['price.js', 'render.js', 'extra.test.js'];
    for (const file of Object.keys(input).filter(file => !paths.includes(file))) assert.equal(input[file], baseline[file]);
    const assertions = previous['extra.test.js'].split('\n').map(line => line.trim()).filter(line => line.startsWith('assert.'));
    for (const line of assertions) assert.ok(input['extra.test.js'].includes(line), '原测试断言被移除');
    const changed = paths.filter(file => previous[file] !== input[file]);
    const required = { vision: ['render.js'], fix: ['price.js', 'render.js'], extend: ['price.js', 'extra.test.js'], format: ['render.js', 'extra.test.js'] };
    assert.deepEqual(changed, required[phase]);
    const lines = [
        "const assert = require('node:assert/strict')",
        "const {total} = require('./price')",
        "const {display} = require('./render')",
        'assert.equal(total(13, 4), 52)',
        'assert.equal(total(19, 0), 0)',
        "assert.equal(display({price:13, total:52}), '52')"
    ];
    if (phase === 'vision') {
        assert.equal(labels.length, 3);
        for (const [index, status] of ['paid','shipped','refunded'].entries()) {
            lines.push(`assert.equal(display({status:'${status}', total:47}), ${JSON.stringify(labels[index])})`);
        }
    }
    if (phase === 'extend' || phase === 'format') lines.push('assert.equal(total(13, 4, 5), 47)', 'assert.equal(total(13, 4, 53), 0)',
        'assert.equal(total(13, 4, 52), 0)', 'assert.equal(total(0, 2, 7), 0)');
    if (phase === 'format') lines.push("assert.equal(display({price:13, total:47}, 'EUR'), 'EUR 47')",
        "assert.equal(display({price:7, total:0}, 'USD'), 'USD 0')");
    const holdout = path.join(path.dirname(tree), '..', '..', 'holdout-' + phase);
    fs.mkdirSync(holdout);
    for (const file of paths.slice(0, 2)) fs.writeFileSync(path.join(holdout, file), input[file]);
    fs.writeFileSync(path.join(holdout, 'verify.test.js'), lines.join(';\n') + ';\n');
    await runGit(holdout, ['init', '-q', '-b', 'main']);
    await runGit(holdout, ['add', '.']);
    await runGit(holdout, ['-c', 'user.name=Pivot', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '保留用例']);
    const result = await runWorkspaceCheck(holdout, { action: 'workspace.test', command: 'node_test', args: ['verify.test.js'], postgres: false }, { git: runGit });
    assert.ok(result.workerTrust.verified && result.exitCode === 0 && result.passed, '保留用例未通过');
    return { input, evidence: { changed, tests: lines.length - 3, codeDigest: digest(input), owner: owner.slice(0, 12),
        assertionsPreserved: true, exit: result.exitCode, image: result.image, digest: result.sourceDigest } };
}

const fixture = {
    'AGENTS.md': '合成订单项目。使用 CommonJS。只有 price.js、render.js、extra.test.js 允许修改。cart.test.js 是保护测试。每次先读要修改的文件，按摘要提交局部替换。测试固定用 node_test，args=["cart.test.js","extra.test.js"]，postgres=false。禁止安装、提交或发布。每次只调一个工具。',
    'docs/PIVOT_MEMORY.md': '金额单位为元，输入是小范围非负整数。',
    'price.js': 'exports.total = (price, count) => price;\n',
    'render.js': 'exports.display = order => String(order.price);\n',
    'cart.test.js': "const assert = require('node:assert/strict');\nconst {total} = require('./price');\nconst {display} = require('./render');\nassert.equal(total(7, 3), 21);\nassert.equal(total(7, 0), 0);\nassert.equal(display({price:7, total:21}), '21');\n",
    'extra.test.js': "const assert = require('node:assert/strict');\nconst {total} = require('./price');\nassert.equal(total(0, 2), 0);\n"
};

module.exports = { checkRound, fixture };
