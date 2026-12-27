const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const yaml = require('js-yaml');

const root = path.resolve(__dirname, '..');
const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
const { on, concurrency, jobs } = yaml.load(ci);
const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');

test('持续集成固定外部动作提交和数据库服务镜像摘要', () => {
    for (const job of Object.values(jobs)) {
        for (const step of job.steps) {
            if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
        }
        if (job.services?.postgres) assert.match(job.services.postgres.image, /^pgvector\/pgvector:pg16@sha256:[a-f0-9]{64}$/);
    }
});

test('日常 CI 只跑生产版本与浏览器冒烟，夜间和发布使用完整矩阵与完整 E2E', () => {
    assert.deepEqual(on.push, { branches: ['main'], tags: ['v*'] });
    assert.deepEqual(on.pull_request.branches, ['main']);
    assert.equal(on.schedule[0].cron, '17 18 * * *');
    assert.ok(Object.hasOwn(on, 'workflow_dispatch'));

    const release = "github.event_name == 'workflow_dispatch' || github.ref_type == 'tag'";
    const full = "github.event_name == 'schedule' || " + release;
    const verify = jobs.verify;
    const browser = jobs['browser-e2e'];
    const versions = verify.strategy.matrix['node-version'];
    const matrix = versions.match(/^\$\{\{ fromJSON\(\((.+)\) && '([^']+)' \|\| '([^']+)'\) \}\}$/);
    assert.ok(matrix, '应按触发场景选择 Node 版本列表');
    assert.equal(matrix[1], full);
    assert.deepEqual(JSON.parse(matrix[2]), ['20.19.0', '22.23.4', '24']);
    assert.deepEqual(JSON.parse(matrix[3]), ['22.23.4']);
    assert.equal(browser.env.FULL_E2E, '${{ ' + full + ' }}');
    assert.deepEqual(browser.steps.filter(step => step.run?.startsWith('npm run test:e2e')).map(step => [step.run, step.if]), [
        ['npm run test:e2e -- smoke.spec.js', "env.FULL_E2E != 'true'"],
        ['npm run test:e2e', "env.FULL_E2E == 'true'"]
    ]);
    assert.equal(verify.env.RELEASE_CHECK, '${{ ' + release + ' }}');
});

test('静态检查和覆盖率只在 Node 22 运行，发布时独立执行 Agent 专项', () => {
    const verify = jobs.verify;
    const benchmark = verify.steps.find(step => step.run?.startsWith('npm run benchmark:data-analysis'));
    assert.match(benchmark.if, /schedule.*RELEASE_CHECK/);
    assert.match(benchmark.run, /20000,200000/);
    const checks = verify.steps.filter(step => /^npm run (?:audit:policy|check\b|lint|typecheck)/.test(step.run));
    assert.ok(checks.length > 0);
    for (const step of checks) assert.equal(step.if, "matrix.node-version == '22.23.4'", step.run);
    assert.deepEqual(verify.steps.filter(step => step.run?.startsWith('npm run test:')).map(step => [step.run, step.if]), [
        ['npm run test:all', "matrix.node-version != '22.23.4'"],
        ['npm run test:agent:release-gates', "matrix.node-version == '22.23.4' && env.RELEASE_CHECK == 'true'"],
        ['npm run test:agent:quality', "matrix.node-version == '22.23.4' && env.RELEASE_CHECK == 'true'"],
        ['npm run test:coverage', "matrix.node-version == '22.23.4'"]
    ]);
});

test('同一分支或 PR 的新提交取消旧回归，保留独立的夜间与发布验收', () => {
    assert.equal(concurrency.group, '${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}');
    assert.equal(concurrency['cancel-in-progress'],
        "${{ github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref_type == 'branch') }}");
});

test('日常和发布 CI 保留 Docker 基础阶段和 Windows 桌面冒烟包', () => {
    assert.equal(jobs['container-build'].if, "github.event_name != 'schedule'");
    assert.equal(jobs['desktop-windows'].if, "github.event_name != 'schedule'");
    assert.match(ci, /docker build --pull --target runtime-base -t pivot:ci/);
    assert.match(ci, /if docker build --pull=false -t pivot:ci-production \. > font-check\.log 2>&1; then/);
    assert.match(ci, /grep -F '公文字体包校验失败：缺少' font-check\.log/);
    assert.match(ci, /npm run pack:win/);
});

test('生产主 Compose 直接启用 GPU，无需额外覆盖文件', () => {
    assert.match(compose, /^\s*gpus:\s*all\s*$/m);
    assert.match(compose, /NVIDIA_DRIVER_CAPABILITIES:\s*compute,utility/);
    assert.match(compose, /^    init: true\s*$/m);
    assert.match(compose, /stop_grace_period:\s*20s/);
});

test('声明的各运行系列最低版本满足锁定直接依赖的 Node 要求', () => {
    const semver=require('semver');
    const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
    const lock=JSON.parse(fs.readFileSync(path.join(root,'package-lock.json'),'utf8'));
    assert.equal(lock.packages[''].engines.node,pkg.engines.node);
    assert.equal(semver.satisfies('20.9.0',pkg.engines.node),false);
    for(const version of ['20.19.0','22.23.4','24.0.0']){
        assert.ok(semver.satisfies(version,pkg.engines.node));
        for(const name of Object.keys(pkg.dependencies)){
            const required=lock.packages['node_modules/'+name]?.engines?.node;
            if(required)assert.ok(semver.satisfies(version,required),`${name} 要求 ${required}，声明最低版本 ${version} 不兼容`);
        }
    }
});
