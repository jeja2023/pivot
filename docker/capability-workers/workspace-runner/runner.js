#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { runToolchain } = require('./toolchains');
const { TOOLCHAIN_TESTS, normalizeCheckCommand } = require('./workspace-check-commands');
const { diagnose, sanitize } = require('./diagnostics');

const root = '/work/project';
const started = Date.now();
const budgetMs = 105000;
const env = {
    PATH: process.env.PATH, HOME: '/tmp', CI: 'true', LANG: 'C.UTF-8', NODE_ENV: 'test',
    PIVOT_CHROMIUM_PATH: '/usr/bin/chromium', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    npm_config_offline: 'true', npm_config_cache: '/opt/npm', npm_config_logs_dir: '/tmp/npm-logs',
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
    PYTHONPATH: '/work/python', PIP_NO_INDEX: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1'
};

function run(program, args) {
    const remaining = budgetMs - (Date.now() - started);
    if (remaining < 1) return Promise.resolve({ exitCode: null, timedOut: true, raw: '' });
    return new Promise(resolve => {
        const child = spawn(program, args, { cwd: root, env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
        let timedOut = false, raw = '', truncated = false;
        const timer = setTimeout(() => {
            timedOut = true;
            try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { child.kill('SIGKILL'); }
        }, remaining);
        for (const stream of [child.stdout, child.stderr]) {
            stream.setEncoding('utf8');
            stream.on('data', chunk => {
                raw += chunk;
                if (raw.length > 64000) {
                    raw = raw.slice(0, 16000) + '\n…\n' + raw.slice(-46000);
                    truncated = true;
                }
            });
        }
        child.on('error', error => { raw += '\n' + error.code; });
        child.on('close', exitCode => {
            clearTimeout(timer);
            resolve({ exitCode, timedOut, raw, truncated });
        });
    });
}

function install(command) {
    if (command === 'pip_requirements') {
        return run('python3', ['-m', 'pip', '--isolated', 'install', '--no-index', '--only-binary=:all:',
            '--find-links=/opt/wheels', '--target=/work/python', '-r', 'requirements.txt']);
    }
    return run('npm', [command === 'npm_ci' ? 'ci' : 'install', '--offline', '--ignore-scripts', '--include=dev']);
}

async function database() {
    const data = '/work/pgdata';
    const options = '-k /work -h 127.0.0.1 -c shared_buffers=16MB -c max_connections=24';
    for (const [name, args] of [
        ['initdb', ['-D', data, '-U', 'postgres', '--no-locale', '-E', 'UTF8', '-A', 'trust', '--no-sync']],
        ['pg_ctl', ['-D', data, '-l', '/work/postgres.log', '-o', options, '-w', 'start']],
        ['createdb', ['-h', '127.0.0.1', '-U', 'postgres', 'pivot_test']]
    ]) {
        const result = await run(name, args);
        if (result.exitCode !== 0 || result.timedOut) return result;
    }
    env.DATABASE_URL = env.TEST_DATABASE_URL = 'postgresql://postgres@127.0.0.1:5432/pivot_test';
    Object.assign(env, { PGHOST: '127.0.0.1', PGPORT: '5432', PGUSER: 'postgres', PGDATABASE: 'pivot_test' });
    return null;
}

function test({ command, args }) {
    if (TOOLCHAIN_TESTS.includes(command)) return runToolchain(command, run, env, root);
    if (command === 'npm_test') return run('npm', ['test']);
    if (command === 'npm_run') return run('npm', ['run', args[0]]);
    if (command === 'node_test') return run('node', ['--test', ...args]);
    if (command === 'python_pytest') return run('python3', ['-m', 'pytest', '-q', ...args]);

    // 项目可使用自己的锁定版本。没有本地测试框架时，使用镜像内的版本。
    const local = root + '/node_modules/@playwright/test/cli.js';
    const cli = fs.existsSync(local) ? local : '/opt/check/node_modules/@playwright/test/cli.js';
    fs.symlinkSync('/opt/check/node_modules', '/work/node_modules');
    const config = {
        testDir: root, outputDir: '/work/results', workers: 1, forbidOnly: true, reporter: 'list',
        use: { browserName: 'chromium', headless: true, launchOptions: { executablePath: env.PIVOT_CHROMIUM_PATH } }
    };
    fs.writeFileSync('/work/playwright.config.cjs', 'module.exports = ' + JSON.stringify(config));
    return run('node', [cli, 'test', '--config=/work/playwright.config.cjs', ...args.map(file => file.replaceAll('.', '\\.') + '$')]);
}

async function main() {
    const request = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (request.version !== 2) throw new Error('请升级工作区执行协议。');
    const input = normalizeCheckCommand(request.action, request);
    const installations = [];
    const finish = (phase, result) => {
        const { raw, timedOut, exitCode } = result;
        const clean = sanitize(raw).trim();
        const empty = result.empty || exitCode === 0 && phase === 'test' && (/(?:^|\n)(?:#|ℹ) (?:tests|pass) 0\s*(?:\n|$)/m.test(clean)
            || (input.command === 'playwright_test' && !/\b[1-9]\d* passed\b/.test(clean)));
        const passed = exitCode === 0 && !timedOut && !empty;
        const output = clean.length <= 5000 ? clean : clean.slice(0, 1200) + '\n…\n' + clean.slice(-3700);
        process.stdout.write(JSON.stringify({
            version: 2, ...input, phase, installations, passed, exitCode, timedOut,
            durationMs: Date.now() - started, truncated: Boolean(result.truncated || clean.length > 5000),
            ...(!passed ? { diagnostic: diagnose(phase, empty ? '未执行任何有效测试，请检查用例和筛选条件。' : raw, timedOut) } : {}),
            output
        }));
    };
    fs.cpSync('/workspace', root, { recursive: true });
    const python = input.command === 'python_pytest';
    const exists = name => fs.existsSync(root + '/' + name);
    const dependency = TOOLCHAIN_TESTS.includes(input.command) ? null : python ? (exists('requirements.txt') ? 'pip_requirements' : null)
        : exists('package-lock.json') || exists('npm-shrinkwrap.json') ? 'npm_ci' : exists('package.json') ? 'npm_install' : null;
    const onlyInstall = request.action === 'workspace.install';
    if (onlyInstall || dependency) {
        const command = onlyInstall ? input.command : dependency;
        const result = await install(command);
        installations.push({ command, exitCode: result.exitCode });
        if (onlyInstall || result.exitCode !== 0 || result.timedOut) return finish('install', result);
    }
    if (input.postgres) {
        const failure = await database();
        if (failure) return finish('database', failure);
    }
    finish('test', await test(input));
}

main().catch(() => {
    process.stderr.write('无法准备离线检查，请核对镜像版本、项目文件与资源上限。');
    process.exitCode = 1;
});
