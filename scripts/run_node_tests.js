const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');
const { resolveTestTempRoot, localTestEnvironment, isolatedStorageEnvironment, assertTestStorage } = require('./test_support/test-environment');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const root = path.resolve(__dirname, '..');
const testsDir = path.join(root, 'tests');
function collectTestFiles(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory() && entry.name !== 'e2e') return collectTestFiles(fullPath);
        return entry.isFile() && entry.name.endsWith('.test.js') ? [path.relative(root, fullPath)] : [];
    });
}
const availableTestFiles = collectTestFiles(testsDir).sort();
// 保留 Node 原生 test 过滤选项，方便在完整 PostgreSQL 隔离装置内稳定复现单个用例。
// 其它参数仍按测试文件名处理，避免静默把拼写错误的文件当作 Node 参数忽略。
const requestedArgs = process.argv.slice(2);
const NODE_TEST_RUNTIME_OPTIONS = new Set(['--experimental-test-coverage']);
const nodeTestOptions = requestedArgs.filter(arg => arg.startsWith('--test-') || NODE_TEST_RUNTIME_OPTIONS.has(arg));
const requestedTestFiles = requestedArgs.filter(arg => !nodeTestOptions.includes(arg));
const testFiles = requestedTestFiles.length
    ? availableTestFiles.filter(file => requestedTestFiles.some(requested => (
        file.replace(/\\/g, '/') === requested.replace(/\\/g, '/') || path.basename(file) === requested
    )))
    : availableTestFiles;

const missingTestFiles = requestedTestFiles.filter(requested => !testFiles.some(file => (
    file.replace(/\\/g, '/') === requested.replace(/\\/g, '/') || path.basename(file) === requested
)));
if (missingTestFiles.length) {
    throw new Error(`以下测试文件未找到：${missingTestFiles.join(', ')}`);
}

if (!testFiles.length) {
    throw new Error(`No matching test files. Available files: ${availableTestFiles.join(', ')}`);
}

const databaseUrl = String(
    process.env.TEST_DATABASE_URL
    || process.env.DATABASE_URL
    || (process.env.CI ? 'postgres://postgres:password@localhost:5432/pivot_test' : '')
).trim();
if (!databaseUrl) {
    throw new Error('PostgreSQL 自动化测试需要配置 TEST_DATABASE_URL 或 DATABASE_URL 环境变量（CI 或本地测试库示例：postgres://postgres:password@localhost:5432/pivot_test）');
}

function normalizeWorkerCount() {
    const configured = Number.parseInt(process.env.PIVOT_NODE_TEST_WORKERS || '1', 10);
    const requested = Number.isFinite(configured) ? configured : 1;
    // 覆盖率阈值需要在同一 Node 进程聚合，分组运行会把百分比分散为多个不等价的报告。
    if (nodeTestOptions.includes('--experimental-test-coverage')) return 1;
    if (requestedTestFiles.length) return 1;
    if (requested > 1) throw new Error('当前测试共用一个 PostgreSQL 数据库，schema 不能隔离 advisory lock。请使用 PIVOT_NODE_TEST_WORKERS=1；并行验收应使用独立数据库。');
    return Math.min(Math.max(requested, 1), 4, testFiles.length || 1);
}

function createWorkerEnvironment(workerIndex) {
    const testRoot = fs.mkdtempSync(path.join(resolveTestTempRoot(), `pivot-node-tests-${workerIndex}-`));
    const testSchema = `pivot_test_${process.pid}_${workerIndex}_${Date.now().toString(36)}`;
    const securityKey = path.join(testRoot, 'security-journal.key');
    fs.writeFileSync(securityKey, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    return {
        testRoot,
        env: {
            ...localTestEnvironment(),
            TEMP: testRoot,
            TMP: testRoot,
            TMPDIR: testRoot,
            TZ: 'Asia/Shanghai',
            PG_TIMEZONE: 'Asia/Shanghai',
            DATA_DIR: path.join(testRoot, 'data'),
            AGENT_SKILL_ROOT: path.join(testRoot, 'skill-packages'),
            PIVOT_UPLOAD_DIR: path.join(testRoot, 'uploads'),
            PIVOT_ANALYSIS_DIR: path.join(testRoot, 'analysis'),
            DATA_ANALYSIS_SECURITY_JOURNAL_DIR: path.join(testRoot, 'independent-security'),
            DATA_ANALYSIS_SECURITY_KEY_FILE: securityKey,
            LOG_DIR: path.join(testRoot, 'logs'),
            DEFAULT_ADMIN_PASSWORD: '',
            JWT_SECRET: 'pivot-node-tests-jwt-secret-012345678901234567890123',
            DATA_ENCRYPTION_KEY: 'pivot-node-tests-data-secret-012345678901234567890123',
            DATABASE_URL: databaseUrl,
            PG_TEST_SCHEMA: testSchema,
            PG_IDLE_TIMEOUT_MS: '100',
            PIVOT_TEST_PG_SYNC: 'true',
            PIVOT_DB_WRITE_QUEUE_DISABLED: 'false',
            ...isolatedStorageEnvironment(testRoot, testSchema)
        }
    };
}

function runSetup(args, env) {
    const result = cp.spawnSync(process.execPath, [path.join(root, 'scripts', 'setup_pg_test_db.js'), ...args], {
        cwd: root,
        env,
        stdio: 'inherit',
        shell: false
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        const error = new Error(args.includes('--cleanup') ? 'PostgreSQL 测试 schema 清理失败' : 'PostgreSQL 测试 schema 创建失败');
        error.exitCode = Number.isInteger(result.status) ? result.status : 1;
        throw error;
    }
}

function runNodeTestProcess(files, env) {
    return new Promise((resolve, reject) => {
        const child = cp.spawn(process.execPath, [
            '--require',
            path.join(root, 'scripts', 'test_support', 'register_db_hooks.js'),
            '--test',
            // 文件外层需容纳容量与物理恢复用例；各用例自己的业务时限仍独立生效。
            '--test-timeout=2400000',
            '--test-concurrency=1',
            '--test-reporter=spec',
            ...nodeTestOptions,
            ...files
        ], {
            cwd: root,
            env,
            stdio: 'inherit',
            shell: false
        });
        child.once('error', reject);
        child.once('exit', code => resolve(Number.isInteger(code) ? code : 1));
    });
}

async function runTestGroup(files, workerIndex) {
    const { testRoot, env } = createWorkerEnvironment(workerIndex);
    let status = 1;
    try {
        runSetup([], env);
        status = await runNodeTestProcess(files, env);
    } catch (error) {
        console.error(error.stack || error.message);
        status = error.exitCode || 1;
    } finally {
        try {
            runSetup(['--cleanup'], env);
        } catch (error) {
            console.error(error.stack || error.message);
            if (status === 0) status = error.exitCode || 1;
        }
        fs.rmSync(testRoot, { recursive: true, force: true });
    }
    return status;
}

function splitTestGroups(files, workerCount) {
    const groups = Array.from({ length: workerCount }, () => []);
    files.forEach((file, index) => groups[index % workerCount].push(file));
    return groups.filter(group => group.length);
}

async function main() {
    const workerCount = normalizeWorkerCount();
    const tempRoot = resolveTestTempRoot();
    if (!requestedTestFiles.length || testFiles.some(file => /bi-modeling-|data-analysis/.test(file))) assertTestStorage(tempRoot);
    console.log(`测试环境：Node ${process.version}，临时目录 ${tempRoot}，单库串行，分析执行器 ${localTestEnvironment().DATA_ANALYSIS_MODEL_RUNTIME}。`);
    const isolated = testFiles.filter(file => /bi-modeling-(?:security-journal|physical-restore|faults|runtime-faults|readiness|capacity|catalog|load)\.test\.js$/.test(file));
    const regular = testFiles.filter(file => !isolated.includes(file));
    // 故障注入会改变谱系或捕获保护；容量目录还会积累大量安全记录，均以独立 schema 验收。
    if (!nodeTestOptions.includes('--experimental-test-coverage') && isolated.length) {
        const results = [];
        if (regular.length) results.push(await runTestGroup(regular, 1));
        for (let index = 0; index < isolated.length; index++) results.push(await runTestGroup([isolated[index]], index + 2));
        return results.some(status => status !== 0) ? 1 : 0;
    }
    const groups = splitTestGroups(testFiles, workerCount);
    if (groups.length > 1) console.log(`Node 测试将使用 ${groups.length} 个隔离 PostgreSQL schema 并行分组执行。`);
    const results = await Promise.all(groups.map((files, index) => runTestGroup(files, index + 1)));
    return results.some(status => status !== 0) ? 1 : 0;
}

main()
    .then(status => { process.exitCode = status; })
    .catch(error => {
        console.error(error.stack || error.message);
        process.exitCode = 1;
    });
