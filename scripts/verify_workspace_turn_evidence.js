'use strict';

// 离线复核归档差异。只在独立临时仓库还原合成代码，实际执行限于验签断网容器。
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { runGit } = require('../desktop/local-workspace-automation');
const { runWorkspaceCheck, inspectWorkspaceChecks } = require('../desktop/workspace-check');
const { createProject } = require('./test_support/workspace-project-scenario');
const { checkRound, fixture } = require('./test_support/workspace-turn-acceptance');
const { digest } = require('../server/services/agent-verification-policy');
const development = process.argv.includes('--development');
const archive = path.join(__dirname, '../docs/design', development ? 'workspace-turns-20261222' : 'workspace-turns-20261221');
const results = require(path.join(archive, 'results.json'));

async function verify(trial) {
    assert.match(trial, /^(?:native|json|j|n)[1-9][0-9]*$/);
    const rounds = results.details.find(item => item.trial === trial).rounds;
    if (development) {
        assert.deepEqual(rounds.map(r => r.sample), ['ask','fix','extend','format','delivery']);
        assert.ok(rounds.every(r => r.replay && r.mainClean));
        assert.equal(rounds[0].status, 'completed');
        assert.ok(rounds[0].events.every(e => !e.command && !e.files && e.tool !== 'workspace.git_worktree'));
        assert.equal(rounds.flatMap(r => r.events).filter(e => e.tool === 'workspace.git_worktree').length, 1);
        const delivery = rounds.at(-1);
        assert.equal(delivery.status, 'readiness');
        assert.equal(delivery.diff, rounds.at(-2).diff);
        assert.equal(delivery.events.length, 0);
        for (const fact of ['同版测试 通过', '独立审查 通过', '未解决讨论 0 条', '远程 CI 未查询', '未执行提交']) assert.ok(delivery.answer.includes(fact));
    }
    let previous = fixture;
    const clean = [];
    const rows = [];
    try {
        const { tree, root, start, git } = createProject(fn => clean.push(fn), fixture);
        await start();
        for (const key of ['fix', 'extend', 'format']) {
            const row = rounds.find(item => item.sample === key);
            const file = path.join(archive, trial + '-' + key + '.diff');
            assert.equal(digest(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')), row.diff);
            const original = results.samples.find(item => item.sample === key);
            assert.equal(digest(fixture), original.fixture);
            const first = rounds.find(item => item.sample === 'fix');
            assert.equal(row.owner, first.owner);
            if (key !== 'fix') assert.equal(row.origin, first.runId);
            assert.ok(row.replay && row.mainClean);
            if (key === 'extend') assert.equal(row.revision, 2);
            const checks = row.events.filter(item => item.tool === 'workspace.test');
            assert.equal(new Set(checks.map(c => c.digest)).size, checks.length);
            if (development) {
                assert.equal(row.status, 'completed');
                assert.ok(row.review && row.holdout.assertionsPreserved && row.holdout.exit === 0);
                assert.equal(row.holdout.image, results.image);
                assert.equal(row.holdout.tests, { fix: 3, extend: 7, format: 9 }[key]);
                assert.ok(checks.every(item => item.command === 'node_test' && item.trusted));
                for (const item of checks) assert.deepEqual(item.args, ['cart.test.js', 'extra.test.js']);
                if (key === 'fix') assert.deepEqual(checks.map(item => item.exit), [1, 0]);
            }
            if (row.review) {
                assert.equal(checks.at(-1).exit, 0);
                assert.ok(checks.at(-1).trusted);
                assert.equal(checks.at(-1).digest, row.events.findLast(e => e.tool === 'workspace.git_diff').digest);
            }
            // 归档是累计差异，应用前仅还原本脚本创建的三个合成文件。
            for (const name of ['price.js', 'render.js', 'extra.test.js']) fs.writeFileSync(path.join(tree, name), fixture[name]);
            await runGit(tree, ['apply', '--check', file]);
            await runGit(tree, ['apply', file]);
            assert.equal(digest(await runGit(tree, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--'])), row.diff);
            if (key !== 'format') {
                previous = Object.fromEntries(Object.keys(fixture).map(name => [name, fs.readFileSync(path.join(tree, name), 'utf8')]));
                assert.equal(digest(previous), row.holdout.codeDigest);
                continue;
            }
            const tests = await runWorkspaceCheck(tree, { action: 'workspace.test', command: 'node_test',
                args: ['cart.test.js', 'extra.test.js'], postgres: false }, { git: runGit });
            assert.ok(tests.workerTrust.verified && tests.passed && tests.exitCode === 0);
            const { evidence } = await checkRound(tree, key, fixture, previous, row.owner);
            if (row.holdout) assert.equal(evidence.codeDigest, row.holdout.codeDigest);
            assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
            assert.equal(fs.readFileSync(path.join(root, 'price.js'), 'utf8'), fixture['price.js']);
            rows.push({ trial, exit: tests.exitCode, trusted: tests.workerTrust.verified, ...evidence });
        }
        return rows;
    } finally { for (const remove of clean) remove(); }
}

async function main() {
    assert.equal(process.env.PIVOT_AGENT_WORKSPACE_WORKER_IMAGE, results.image);
    assert.ok(inspectWorkspaceChecks().signed);
    const trials = development ? results.details.filter(item => item.exit === 0 && ['native','json'].includes(item.variant)).map(item => item.trial)
        : ['native5', 'json3'];
    assert.ok(trials.length);
    for (const trial of trials) console.log('归档差异复核通过', JSON.stringify(await verify(trial)));
}

main().catch(error => {
    console.error('归档复核失败', error.code || error.name, String(error.stack).split('\n').find(line => line.includes('verify_workspace_turn_evidence.js')));
    process.exitCode = 1;
});
