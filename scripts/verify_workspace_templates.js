'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runGit } = require('../desktop/local-workspace-automation');
const { initializeProject } = require('../desktop/workspace-starters');
const { workspaceProfile } = require('../desktop/workspace-profile');
const { runWorkspaceCheck, inspectWorkspaceChecks } = require('../desktop/workspace-check');

const commands = { node: 'npm_test', python: 'python_pytest', java: 'gradle_test', maven: 'maven_test',
    go: 'go_test', rust: 'cargo_test', cpp: 'cmake_test', dotnet: 'dotnet_test' };

function acceptReceipt(name, result, development, expectedImage) {
    return result?.command === commands[name] && result?.image === expectedImage && result?.passed === true
        && result.phase === 'test' && result.exitCode === 0 && result.timedOut === false
        && /^[a-f0-9]{64}$/.test(result.sourceDigest)
        && (development || result.workerTrust?.verified === true && !result.workerTrust.development);
}

async function main(templates) {
    if (templates.includes('--help')) {
        console.log('工程模板验收 node scripts/verify_workspace_templates.js [--development] [node] [python] [go] [rust] [cpp] [java] [maven] [dotnet]');
        return;
    }
    const development = templates.includes('--development');
    templates = templates.filter(name => name !== '--development');
    if (!templates.length) templates = Object.keys(commands).filter(name => name !== 'dotnet');
    if (templates.some(name => !Object.hasOwn(commands, name))) throw new Error('请指定受支持的工程模板。');
    if (!development) process.env.PIVOT_CAPABILITY_WORKER_SIGNATURE_REQUIRED = 'true';
    const status = inspectWorkspaceChecks();
    if (!status.configured) throw new Error(status.message);
    if (!development && (!status.signed || status.development)) throw new Error('正式验收需要发布签名，演练请显式指定 --development。');
    const expectedImage = process.env.PIVOT_AGENT_WORKSPACE_WORKER_IMAGE.trim();
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-template-')));
    try {
        for (const name of new Set(templates)) {
            const root = path.join(folder, name);
            const command = commands[name];
            try {
                fs.mkdirSync(root);
                await initializeProject(root, name, async () => true, runGit);
                if (!workspaceProfile(root).suggestedTests.includes(command)) throw new Error('模板与测试建议不一致。');
                const result = await runWorkspaceCheck(root, { action: 'workspace.test', command }, { git: runGit });
                const passed = acceptReceipt(name, result, development, expectedImage);
                console.log(JSON.stringify({ template: name, command, image: result.image, sourceDigest: result.sourceDigest,
                    development, passed, signed: result.workerTrust.verified, developmentSignature: Boolean(result.workerTrust.development),
                    exitCode: result.exitCode, durationMs: result.durationMs, diagnostic: result.diagnostic,
                    ...(!passed ? { output: result.output?.slice(-1200) } : {}) }));
                if (!passed) process.exitCode = 1;
            } catch (error) {
                console.log(JSON.stringify({ template: name, command, image: expectedImage, development, passed: false,
                    error: error.code || 'WORKSPACE_TEMPLATE_FAILED' }));
                process.exitCode = 1;
            }
        }
    } finally { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 4 }); }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
    console.error('工程模板检查失败，请核对模板名称、Git 和离线镜像。', error.code || error.message);
    process.exitCode = 1;
});

module.exports = { acceptReceipt };
