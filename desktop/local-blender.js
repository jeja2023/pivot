'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { blenderGrant, normalizeBlenderTask } = require('../server/services/local-blender-tools');
const { createTemporaryDirectory, clearTemporaryDirectory } = require('./local-interactive-storage');
const { deliverLocalOutput } = require('./local-output');

const MAX_BLENDER_STDERR_BYTES = 8 * 1024;

function executable(file) {
    if (!file || !path.isAbsolute(file) || !/^blender(?:-\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(path.basename(file))) throw new Error('请在本机选择 Blender 可执行文件。');
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('请选择本机安装的 Blender 程序。');
    return [info.dev, info.ino, info.size, info.mtimeMs].join('-');
}

function sanitizeBlenderError(raw, directory) {
    const text = String(raw || '').replaceAll(directory, '<tmp>').replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
        .replace(/\/(?:Users|home|tmp|var|opt)\/[^\s'"]+/g, '<path>').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    const lines = text.split(/\s{2,}/).filter(Boolean);
    const tail = lines.slice(-2).join(' ').slice(0, 240);
    return tail || '';
}

async function chooseBlender(choose, confirm) {
    const result = await choose({ title: '选择本机可信的 Blender 程序（建议 4.5）', properties: ['openFile'] });
    if (result.canceled || !result.filePaths?.length) return null;
    const file = result.filePaths[0];
    const identity = executable(file);
    if (!await confirm('允许使用此 Blender 程序？', file + '\n仅运行 Pivot 内置的场景摘要、参数建模、渲染及导出操作。请确认程序来源可信。')) return null;
    return {
        executable: file, identity, adapterVersion: 2, booleanVersion: 1, activationId: crypto.randomBytes(16).toString('hex'),
        label: 'Blender', grantedAt: new Date().toISOString()
    };
}

function runBackground(file, directory, signal) {
    // 不继承模型凭据、用户启动脚本配置或 Python 模块路径。
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(?:SystemRoot|WINDIR|TEMP|TMP|PATH|LANG|LC_ALL|SystemDrive|ProgramFiles|ProgramData)$/i.test(key)));
    Object.assign(env, { BLENDER_USER_RESOURCES: directory, HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory });
    const args = ['--background', '--factory-startup', '--disable-autoexec', '--offline-mode', '--python-exit-code', '1',
        '--python', path.join(directory, 'runner.py')];
    return new Promise((resolve, reject) => {
        const stderrChunks = [];
        let stderrBytes = 0;
        const child = spawn(file, args, { cwd: directory, env, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], signal, timeout: 120000 });
        child.stderr?.on('data', chunk => {
            if (stderrBytes >= MAX_BLENDER_STDERR_BYTES) return;
            const buf = Buffer.from(chunk);
            const slice = buf.subarray(0, MAX_BLENDER_STDERR_BYTES - stderrBytes);
            stderrChunks.push(slice);
            stderrBytes += slice.length;
        });
        child.once('error', reject);
        child.once('close', code => {
            if (code === 0) return resolve();
            const detail = sanitizeBlenderError(Buffer.concat(stderrChunks).toString('utf8'), directory);
            reject(new Error(detail ? `Blender 未完成操作：${detail}` : 'Blender 未完成操作，请检查版本、文件和参数。'));
        });
    });
}

async function runBlender({ toolName, input, grant, choose, confirm, check, signal, tempRoot, onOutput }) {
    const { activationId, adapterVersion, booleanVersion, sessionOwner, runId, ...parameters } = input;
    if (!sessionOwner || !runId || !blenderGrant(grant) || activationId !== grant.activationId || adapterVersion !== grant.adapterVersion) {
        throw new Error('Blender 授权已变更，请重新确认。');
    }
    normalizeBlenderTask(toolName, parameters, { ...grant, booleanVersion: grant.booleanVersion === 1 ? booleanVersion : undefined });
    const action = toolName.slice(8);
    const inspect = action === 'inspect';
    const useSource = inspect || action === 'revise';
    let selected, selectedIdentity;
    if (useSource) {
        const result = await choose({ title: inspect ? '选择可信的本机场景，仅检查副本' : '重新选择已核对的源场景，修改将另存副本', properties: ['openFile'], filters: [{ name: 'Blender 场景', extensions: ['blend'] }] });
        if (result.canceled || !result.filePaths?.length) throw new Error('已取消场景检查。');
        selected = result.filePaths[0];
        const stat = fs.lstatSync(selected);
        selectedIdentity = [stat.dev, stat.ino, stat.size, stat.mtimeMs].join('-');
        if (path.extname(selected).toLowerCase() !== '.blend' || !stat.isFile() || stat.size > 128 * 1024 * 1024) {
            throw new Error('请选择不超过 128 MB 的普通 .blend 文件。');
        }
    }
    const title = { revise: '修改指定网格并另存场景副本？', inspect: '向当前任务回传场景、对象、材质和相机摘要？', create: '新建独立 Blender 文件？',
        render: '渲染 PNG 预览？', export: '导出新模型？' }[action];
    const detail = [selected, ...Object.entries(parameters).map(([key, value]) => {
        const label = { shape: '形状', dimensions: '尺寸', color: '颜色', roughness: '粗糙度', metallic: '金属度',
            location: '位置', rotation: '旋转角度', parts: '附加物体', view: '视角', lighting: '灯光', format: '格式',
            cutters: '圆柱布尔工具', objectName: '网格', sourceDigest: '原场景摘要' }[key];
        return label + '　' + JSON.stringify(value);
    })].filter(Boolean).join('\n');
    if (!await confirm(title, detail)) throw new Error('已取消 Blender 操作。');
    await check();
    if (executable(grant.executable) !== grant.identity) throw new Error('Blender 程序已变化，请重新授权。');
    const directory = await createTemporaryDirectory(tempRoot, 'model');
    try {
        let sourceDigest;
        if (useSource) {
            const verifyFile = () => {
                const stat = fs.lstatSync(selected);
                if (!stat.isFile() || [stat.dev, stat.ino, stat.size, stat.mtimeMs].join('-') !== selectedIdentity) {
                    throw new Error('用户选定的场景已发生变化，请重新核对。');
                }
            };
            verifyFile();
            await fs.promises.copyFile(selected, path.join(directory, 'input.blend'), fs.constants.COPYFILE_EXCL);
            verifyFile();
            const hash = crypto.createHash('sha256');
            for await (const chunk of fs.createReadStream(path.join(directory, 'input.blend'))) hash.update(chunk);
            sourceDigest = hash.digest('hex');
            if (!inspect && parameters.sourceDigest !== sourceDigest) throw new Error('原场景与检查时的内容不同，请重新检查并审批。');
        }
        await check();
        signal?.throwIfAborted();
        fs.writeFileSync(path.join(directory, 'runner.py'), fs.readFileSync(path.join(__dirname, 'blender-runner.py')), { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'request.json'), JSON.stringify({ action, ...parameters }), { flag: 'wx', mode: 0o600 });
        await runBackground(grant.executable, directory, signal);
        await check();
        const report = path.join(directory, 'result.json');
        if (fs.statSync(report).size > 128 * 1024) throw new Error('场景摘要过大。');
        const result = JSON.parse(fs.readFileSync(report, 'utf8'));
        if (inspect) return { ...result, sourceDigest };
        const format = action === 'render' ? 'png' : action === 'export' ? parameters.format : 'blend';
        const content = path.join(directory, 'output.' + format);
        const info = fs.lstatSync(content);
        if (result.format !== format || !info.isFile() || !info.size || info.size > 64 * 1024 * 1024) throw new Error('生成文件无效。');
        const output = await deliverLocalOutput({ filename: 'Pivot-' + (parameters.shape || 'revised') + '.' + format, choose, check, onOutput,
            source: await fs.promises.readFile(content), maxBytes: 64 * 1024 * 1024 });
        const { format: _format, lighting: _lighting, view: _view, ...recipe } = parameters;
        const digest = crypto.createHash('sha256').update(JSON.stringify(recipe, [...new Set([...Object.keys(recipe),
            'shape', 'dimensions', 'rotation', 'location', 'color', 'roughness', 'metallic', 'cutters', 'operation', 'diameter', 'x', 'y'])].sort())).digest('hex');
        return { ...result, modelParameterDigest: digest, output };
    } finally {
        await clearTemporaryDirectory(directory).catch(() => console.warn('本机建模临时目录将在下次启动时重新清理。'));
    }
}

module.exports = { chooseBlender, executable, runBlender, sanitizeBlenderError };
