'use strict';

const fs = require('fs');
const path = require('path');
const { createWorkspaceJail, runSandboxedProcess } = require('./agent-sandbox');
const { scanSkillPackageEntries } = require('./agent-skill-supply-chain');
const { capabilitiesCoverTool } = require('./agent-capability-registry');
const { isRegisteredToolName, resolveRegisteredToolCapabilities } = require('./agent-tool-capabilities');

const MAX_SCANNED_PACKAGE_FILES = 256;
const MAX_SCANNED_FILE_BYTES = 2 * 1024 * 1024;

async function scanInstalledPackage(packageRoot, manifest) {
    const root = String(packageRoot || '').trim();
    if (!root) return scanSkillPackageEntries([], manifest);
    if (path.basename(path.dirname(root)) === 'sha256' && /^[a-f0-9]{64}$/.test(path.basename(root))) {
        const { supplyChain } = await require('./agent-skill-resources').readInstalledSkillResources(root, {
            root: path.dirname(path.dirname(path.resolve(root))), versionManifest: manifest
        });
        return supplyChain;
    }
    const entries = [];
    const scanVersionDirectory = async (directory, prefix = '') => {
        if (entries.length >= MAX_SCANNED_PACKAGE_FILES) return;
        for (const item of await fs.promises.readdir(directory, { withFileTypes: true })) {
            if (entries.length >= MAX_SCANNED_PACKAGE_FILES) return;
            const absolute = path.join(directory, item.name); const relative = prefix ? `${prefix}/${item.name}` : item.name;
            if (item.isSymbolicLink()) { entries.push({ name: relative, data: Buffer.alloc(0), externalFileAttributes: 0xA1FF0000 }); continue; }
            if (item.isDirectory()) { await scanVersionDirectory(absolute, relative); continue; }
            if (!item.isFile()) continue;
            const stat = await fs.promises.stat(absolute); const data = stat.size <= MAX_SCANNED_FILE_BYTES ? await fs.promises.readFile(absolute) : Buffer.alloc(0);
            entries.push({ name: relative, data, compressedSize: stat.size, uncompressedSize: stat.size, externalFileAttributes: 0 });
        }
    };
    await scanVersionDirectory(root); return scanSkillPackageEntries(entries, manifest);
}

function runDeclarativeSkillChecks(checked) {
    const errors = []; const toolAssertions = [];
    checked.tools.forEach(name => {
        if (!isRegisteredToolName(name)) { errors.push(`技能声明的工具未在平台登记：${name}`); toolAssertions.push({ tool: name, registered: false, covered: false }); return; }
        const required = resolveRegisteredToolCapabilities(name); const covered = capabilitiesCoverTool(checked.capabilities, required);
        if (!covered) errors.push(`技能声明的能力未覆盖工具 ${name} 所需能力（${required.join('、')}）。`);
        toolAssertions.push({ tool: name, registered: true, covered, requiredCapabilities: required });
    });
    const manifest = checked.manifest || {};
    ['inputs', 'outputs'].forEach(field => { if (manifest[field] !== undefined && (!manifest[field] || typeof manifest[field] !== 'object' || Array.isArray(manifest[field]))) errors.push(`manifest.${field} 必须是对象。`); });
    if (Array.isArray(manifest.tests) || Array.isArray(manifest.regressionTests)) errors.push('manifest.tests 中的可执行脚本已被禁止，请改用平台声明式验证。');
    return { passed: errors.length === 0, mode: 'platform-declarative', scriptsExecuted: false, skipReason: '隔离执行环境未启用，包内脚本一律不执行（落地方案 v1.2 阶段 0.9）。', toolAssertions, errors };
}

async function sandboxValidateSkill({ version, manifest, packageRoot = '', user, options = {} }) {
    const hasPackage = packageRoot && await fs.promises.stat(packageRoot).then(stat => stat.isDirectory());
    const jail = createWorkspaceJail(options.workspaceRoot || path.join(process.env.DATA_DIR || path.join(__dirname, '../../data'), 'agent-release-sandbox'), `skill-${version.id}`);
    const staged = jail.resolve(hasPackage ? 'package' : 'declaration');
    await fs.promises.mkdir(staged, { recursive: true, mode: 0o700 });
    if (hasPackage) {
        await fs.promises.cp(packageRoot, staged, { recursive: true, force: false, errorOnExist: false });
    } else {
        await Promise.all([
            fs.promises.writeFile(path.join(staged, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 }),
            fs.promises.writeFile(path.join(staged, 'SKILL.md'), String(version.instructions_md || ''), { mode: 0o600 })
        ]);
    }
    const staticScript = ['const fs=require("fs");', 'const p=process.argv[1];', 'if(!fs.existsSync(p)) process.exit(2);', 'const s=fs.statSync(p);', 'if(!s.isDirectory()) process.exit(3);', 'process.stdout.write(JSON.stringify({ok:true,files:fs.readdirSync(p).length}));'].join('');
    const result = await runSandboxedProcess(process.execPath, ['-e', staticScript, staged], { jail, strictIsolation: options.strictIsolation ?? (process.env.PIVOT_AGENT_STRICT_ISOLATION === '1' || process.env.PIVOT_AGENT_STRICT_ISOLATION === 'true'), networkDisabled: true, timeoutMs: Math.min(Math.max(Number(options.timeoutMs) || 30000, 1000), 120000), inheritEnv: false, user });
    return { passed: result.code === 0, mode: 'isolated-static-sandbox', sideEffects: false, packageScriptsExecuted: false, result: { code: result.code, stdout: result.stdout.slice(0, 4000), stderr: result.stderr.slice(0, 4000), isolation: result.isolation } };
}

module.exports = { runDeclarativeSkillChecks, sandboxValidateSkill, scanInstalledPackage };
