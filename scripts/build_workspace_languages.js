'use strict';

// 多语言 Worker 的制备入口。构建机可以联网下载工具链，运行机只接收导出并验签后的镜像。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const dockerfile = path.join(root, 'docker', 'capability-workers', 'workspace-runner', 'Languages.Dockerfile');

function usageError(message) {
    const error = new Error(message);
    error.code = 'WORKSPACE_LANGUAGE_BUILD_ARGUMENT_INVALID';
    return error;
}

function parseArgs(argv) {
    const options = { base: 'pivot-workspace-dev:local', dotnet: 'mcr.microsoft.com/dotnet/sdk:8.0-bookworm-slim', prefix: 'pivot-workspace-languages', output: '', target: 'all' };
    for (let index = 0; index < argv.length; index++) {
        const value = argv[index];
        const next = argv[index + 1];
        if (value === '--target' && ['native', 'dotnet', 'all'].includes(next)) { options.target = next; index++; continue; }
        if (value === '--base-image' && next) { options.base = next; index++; continue; }
        if (value === '--tools-image' && next) { options.tools = next; index++; continue; }
        if (value === '--prepared-sdk' && next) { options.prepared = next; index++; continue; }
        if (value === '--dotnet-image' && next) { options.dotnet = next; index++; continue; }
        if (value === '--tag-prefix' && next) { options.prefix = next; index++; continue; }
        if (value === '--output' && next) { options.output = path.resolve(next); index++; continue; }
        if (value === '--offline') { options.offline = true; continue; }
        if (value === '--help') { options.help = true; continue; }
        throw usageError('未知参数：' + value);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/.test(options.prefix)) throw usageError('镜像标签前缀不合法。');
    for (const image of [options.base, options.tools, options.dotnet, options.prepared].filter(Boolean)) {
        if (!/^[a-z0-9][a-zA-Z0-9._:/@-]{0,240}$/.test(image)) throw usageError('镜像引用不合法。');
    }
    if (options.prepared && (options.target === 'native' || argv.includes('--dotnet-image'))) throw usageError('已制备 SDK 与在线 SDK 选择不能同时使用。');
    if (options.offline && (options.tools || options.prepared)) throw usageError('离线复建使用已导入的完整镜像，请勿指定工具链中间层。');
    return options;
}

function docker(args, options = {}) {
    return execFileSync('docker', args, { cwd: root, encoding: 'utf8', stdio: options.stdio || 'pipe', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
}

function imageId(image) {
    const output = docker(['image', 'inspect', image, '--format', '{{.Id}}']).trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(output)) throw usageError('基础镜像不可用或摘要无效：' + image);
    return output;
}

// 不让 Docker 遍历工作树、打包产物与制备机私有目录。仅复制执行协议和显式准备的缓存。
function prepareContext(context) {
    const runner = path.dirname(dockerfile);
    function copy(file) {
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink() || path.relative(file, fs.realpathSync.native(file))) throw usageError('制备输入不能是链接。');
        const target = path.join(context, path.relative(root, file));
        if (stat.isDirectory()) {
            fs.mkdirSync(target, { recursive: true });
            for (const name of fs.readdirSync(file)) copy(path.join(file, name));
        } else {
            if (!stat.isFile() || stat.nlink !== 1) throw usageError('制备输入必须是普通文件。');
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
        }
    }
    for (const name of ['Languages.Dockerfile', 'Languages.Dockerfile.dockerignore', 'runner.js', 'diagnostics.js', 'toolchains.js', 'offline']) {
        copy(path.join(runner, name));
    }
    copy(path.join(root, 'desktop/workspace-templates/App.csproj.txt'));
    copy(path.join(root, 'server/services/workspace-check-commands.js'));
}

function build(target, tag, options, previous, context) {
    // 断网时只刷新执行器和已审核缓存，不引用联网下载步骤。先检查本地标签，避免缺失时尝试远端解析。
    const tools = options.offline ? previous : options.tools || 'tools';
    const args = ['build', '--provenance=false', '--progress=plain', '--target', options.offline ? 'native' : target,
        '--build-arg', 'BASE_IMAGE=' + options.base, '--build-arg', 'TOOLCHAIN_IMAGE=' + tools, '--build-arg', 'DOTNET_IMAGE=' + options.dotnet,
        '-f', path.join(context, path.relative(root, dockerfile)), '-t', tag, context];
    if (options.prepared) args.splice(1, 0, '--build-arg', 'SDK_SOURCE=' + options.prepared);
    if (options.offline || options.tools && (target === 'native' || options.prepared)) args.splice(1, 0, '--network=none', '--pull=false');
    docker(args, { stdio: 'inherit' });
    const id = imageId(tag);
    const probes = { node: ['node', '--version'], python: ['python3', '--version'], go: ['go', 'version'],
        cargo: ['cargo', '--version'], rustc: ['rustc', '--version'], cmake: ['cmake', '--version'],
        java: ['javac', '-version'], maven: ['mvn', '-v'], gradle: ['gradle', '--version'] };
    if (target === 'dotnet') probes.dotnet = ['dotnet', '--version'];
    const check = `const versions = {};
        for (const [name, [program, ...args]] of Object.entries(${JSON.stringify(probes)})) {
            const text = require('node:child_process').execFileSync(program, args, {encoding:'utf8'}).trim();
            versions[name] = require('node:util').stripVTControlCharacters(text).split(/\\r?\\n/).find(line => /\\d/.test(line));
            if (!versions[name]) process.exit(1);
        }
        console.log(JSON.stringify(versions));`;
    const versions = JSON.parse(docker(['run', '--rm', '--pull=never', '--network=none', '--read-only', '--user=65532:65532',
        '--cap-drop=ALL', '--security-opt=no-new-privileges', '--tmpfs=/tmp:rw,nosuid,nodev,size=128m', '--memory=1g',
        '--cpus=1', '--pids-limit=192', '--entrypoint=node', id, '-e', check]));
    return { id, versions };
}

function main(argv) {
    const options = parseArgs(argv);
    if (options.help) {
        console.log('多语言镜像制备 node scripts/build_workspace_languages.js [--target native|dotnet|all] [--base-image IMAGE] [--tools-image IMAGE] [--dotnet-image IMAGE | --prepared-sdk IMAGE] [--tag-prefix PREFIX] [--output DIR] [--offline]');
        return;
    }
    if (!fs.existsSync(dockerfile)) throw usageError('缺少多语言 Worker Dockerfile。');
    const targets = options.target === 'all' ? ['native', 'dotnet'] : [options.target];
    const file = options.output && path.join(options.output, 'workspace-language-build.json');
    if (file && fs.existsSync(file)) throw usageError('输出目录已有制备记录，请选择新目录。');
    const result = { offline: Boolean(options.offline), versions: {}, inputs: {} };
    if (!options.offline) result.inputs.base = imageId(options.tools || options.base);
    else for (const target of targets) result.inputs[target] = imageId(options.prefix + ':' + target);
    if (options.prepared) result.inputs.sdk = imageId(options.prepared);
    const context = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-language-build-'));
    try {
        prepareContext(context);
        for (const target of targets) {
            const previous = options.prefix + ':' + target;
            const tag = options.offline ? previous + '-offline' : previous;
            const { id, versions } = build(target, tag, options, previous, context);
            result[target + 'Image'] = tag;
            result[target + 'Id'] = id;
            result.versions[target] = versions;
        }
    } finally { fs.rmSync(context, { recursive: true, force: true, maxRetries: 3 }); }
    result.builtAt = new Date().toISOString();
    if (options.output) {
        fs.mkdirSync(options.output, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    }
    console.log(JSON.stringify(result));
}

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) {
        console.error('多语言 Worker 制备失败，请核对构建参数、本地镜像和下载源。', error.code === 'WORKSPACE_LANGUAGE_BUILD_ARGUMENT_INVALID' ? error.message : error.code || error.name);
        process.exitCode = 1;
    }
}

module.exports = { parseArgs };

