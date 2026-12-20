'use strict';

const fs = require('node:fs');
const path = require('node:path');

// 只接受协议中的固定检查。所有构建脚本和生成的程序均在同一个断网容器内执行。
const commands = {
    go_test: [['go', 'test', '-count=1', '-v', './...']],
    cargo_test: [['cargo', 'test', '--offline', '--workspace']],
    maven_test: [['mvn', '--offline', '--batch-mode', '-Dmaven.repo.local=/work/maven', 'test']],
    gradle_test: [['gradle', '--offline', '--no-daemon', '--max-workers=1', '--rerun-tasks', 'test']],
    dotnet_test: [['dotnet', 'test', '--nologo', '-p:NuGetAudit=false', '-p:RestoreSources=/work/nuget', '--verbosity', 'normal']],
    cmake_test: [['cmake', '-S', '.', '-B', '/work/build'], ['cmake', '--build', '/work/build', '--parallel', '1'],
        ['ctest', '--test-dir', '/work/build', '--no-tests=error', '--output-on-failure']]
};

function testsRan(command, text, root) {
    switch (command) {
    case 'go_test': return /^--- PASS: /m.test(text);
    case 'cargo_test': return /test result: ok\. [1-9]\d* passed/.test(text);
    case 'maven_test':
        return [...text.matchAll(/Tests run: (\d+), Failures: 0, Errors: 0, Skipped: (\d+)/g)].some(match => +match[1] > +match[2]);
    case 'gradle_test': {
        const folder = path.join(root, 'build/test-results/test');
        if (!fs.existsSync(folder)) return false;
        return fs.readdirSync(folder).filter(name => /^TEST-.*\.xml$/.test(name)).slice(0, 1000).some(name => {
            const file = path.join(folder, name);
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return false;
            const suite = fs.readFileSync(file, 'utf8').match(/<testsuite [^>]+>/)?.[0] || '';
            return Number(suite.match(/\btests="(\d+)"/)?.[1]) > Number(suite.match(/\bskipped="(\d+)"/)?.[1]);
        });
    }
    case 'dotnet_test': return /Passed:\s+[1-9]\d*\b/.test(text);
    case 'cmake_test': return /\b[1-9]\d*\/\d+ Test\s+#\d+: .*Passed/.test(text);
    default: return false;
    }
}

async function runToolchain(command, run, env, root) {
    const caches = { maven_test: 'maven', gradle_test: 'gradle', cargo_test: 'cargo', go_test: 'gomod', dotnet_test: 'nuget' };
    const cache = caches[command];
    if (cache && fs.existsSync('/opt/' + cache)) fs.cpSync('/opt/' + cache, '/work/' + cache, { recursive: true });
    Object.assign(env, {
        TMPDIR: '/work', GOCACHE: '/work/go-cache', GOPATH: '/work/go', GOMODCACHE: '/work/gomod',
        GOPROXY: 'off', GOTOOLCHAIN: 'local', GOMAXPROCS: '2', CARGO_HOME: '/work/cargo',
        CARGO_BUILD_JOBS: '1', GRADLE_USER_HOME: '/work/gradle', JAVA_TOOL_OPTIONS: '-Djava.io.tmpdir=/work',
        NUGET_PACKAGES: '/work/nuget', DOTNET_CLI_HOME: '/work', DOTNET_CLI_TELEMETRY_OPTOUT: '1',
        DOTNET_CLI_UI_LANGUAGE: 'en-US', DOTNET_NOLOGO: '1', DOTNET_PROCESSOR_COUNT: '2'
    });
    let result;
    for (const [program, ...args] of commands[command]) {
        // Debian 的本地仓库包含与发行版匹配的编译和测试插件。项目缓存存在时始终使用项目缓存。
        if (command === 'maven_test' && !fs.existsSync('/opt/maven') && fs.existsSync('/usr/share/maven-repo')) {
            args[2] = '-Dmaven.repo.local=/usr/share/maven-repo';
        }
        result = await run(program, args);
        if (result.exitCode !== 0 || result.timedOut) {
            if (result.raw.includes('ENOENT')) result.raw = '镜像缺少工具链，请重新制备离线镜像。' + program;
            return result;
        }
    }
    if (!testsRan(command, result.raw, root)) {
        result.empty = true;
        result.raw += '\n没有确认到通过的测试用例，请检查测试报告和项目入口。';
    }
    return result;
}

module.exports = { runToolchain, testsRan };
