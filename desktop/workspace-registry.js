'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { TOOLCHAIN_TESTS } = require('../server/services/workspace-check-commands');
const { workspaceProfile } = require('./workspace-profile');
const { initializeProject } = require('./workspace-starters');

const requiredTests = ['npm_test', 'node_test', 'python_pytest', 'playwright_test', ...TOOLCHAIN_TESTS];
const identifier = () => crypto.randomBytes(16).toString('hex');

// 兼容旧客户端单授权结构。非当前项目只留存本机，连接器心跳只上报当前项目。
function registry(store) {
    const active = store.grants.local_workspace;
    if (active?.path && !active.projectId) {
        active.projectId = crypto.createHash('sha256').update(JSON.stringify([active.path, active.grantedAt])).digest('hex').slice(0, 32);
        active.activationId = active.projectId;
    }
    return [...(active?.path ? [active] : []), ...(store.workspaceProjects || [])];
}

function projectEnvironment(grant, packaged = false) {
    return grant?.image || packaged ? { ...process.env, ...(packaged ? { NODE_ENV: 'production' } : {}),
        PIVOT_CAPABILITY_WORKER_SIGNATURE_REQUIRED: 'true',
        ...(grant?.image ? { PIVOT_AGENT_WORKSPACE_WORKER_IMAGE: grant.image } : {}) } : process.env;
}

function projectList(store, packaged) {
    const active = store.grants.local_workspace;
    let profile;
    if (active?.path) {
        try {
            profile = workspaceProfile(active.path, active);
            profile.checks = require('./workspace-check').inspectWorkspaceChecks(projectEnvironment(active, packaged));
        }
        catch (_) { /* 离线或已移动的项目仍然允许移除登记。 */ }
    }
    return { requiredTests, projects: registry(store).map(item => ({
        id: item.projectId, label: item.label || path.basename(item.path), active: item === active,
        treeCount: Object.keys(item.managedWorktrees || {}).length,
        ...(item === active ? { profile, image: item.image || '', requiredTest: item.requiredTest || '', gitProvider: item.gitProvider || 'none' } : {})
    })) };
}

function projectSettings(options, profile = null) {
    const image = options.image || '', requiredTest = options.requiredTest || '';
    if (typeof image !== 'string' || image && !/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('请填写完整的 sha256 镜像 ID，或留空使用设备默认镜像。');
    if (requiredTest && !requiredTests.includes(requiredTest)) throw new Error('请选择支持的必测命令。');
    if (requiredTest && profile?.supportedTests?.length && !profile.supportedTests.includes(requiredTest)) {
        throw new Error('当前项目未识别出“' + requiredTest + '”所需的工程清单，请先选择匹配的必测命令。');
    }
    return { image, requiredTest };
}

async function chooseProject(options, { readStore, choose, confirm }) {
    const action = options.action ?? 'register';
    const store = readStore(), all = registry(store);
    const previous = all.find(item => item.projectId === options.projectId);
    if (!['register', 'create', 'switch', 'configure', 'forget'].includes(action)) throw new Error('不支持的项目操作。');
    const git = require('./local-workspace-automation').runGit;
    let root, existing;
    if (['switch', 'configure', 'forget'].includes(action)) {
        if (!previous || action === 'configure' && previous !== store.grants.local_workspace) throw new Error('项目登记已变化，请刷新后重试。');
        existing = previous;
        root = existing.path;
        if (action === 'forget') {
            if (!await confirm('移除项目登记', root + '\n将移除授权和工作树登记，磁盘上的仓库与分支仍会保留。')) return null;
            return { forget: existing.projectId };
        }
        const profile = workspaceProfile(root, existing);
        const settings = action === 'configure' ? projectSettings(options, profile) : existing;
        const github = action === 'configure' ? options.gitProvider : existing.gitProvider;
        if (github && !['none', 'github_cli', 'gitlab_cli'].includes(github)) throw new Error('请核对远程服务授权。');
        if (!await confirm(action === 'switch' ? '切换当前项目' : '更新项目检查配置',
            root + '\n镜像 ' + (settings.image || '设备默认') + '\n必测命令 ' + (settings.requiredTest || '按任务选择')
            + '\n远程交付 ' + (github === 'github_cli' ? 'GitHub CLI' : github === 'gitlab_cli' ? 'GitLab CLI' : '未授权')
            + '。远程查询、推送和合并请求均需另行确认。')) return null;
    } else {
        const create = action === 'create';
        const result = await choose({ title: create ? '选择新工程的空目录' : '选择本机 Git 代码工作区', properties: ['openDirectory', 'createDirectory'] });
        if (result.canceled || !result.filePaths?.[0]) return null;
        root = fs.realpathSync.native(result.filePaths[0]);
        existing = all.find(item => !path.relative(item.path, root));
        if (!existing && all.length >= 64) throw new Error('已登记 64 个项目，请先移除不再使用的项目。');
        if (existing && create) throw new Error('该目录已有项目登记，请选择其他空目录。');
        if (create && !await initializeProject(root, options.template, confirm, git)) return null;
    }
    try {
        if (path.relative(root, fs.realpathSync.native(root)) || !fs.existsSync(path.join(root, '.git'))
            || (await git(root, ['rev-parse', '--show-prefix'])).trim()) throw new Error();
        await git(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    } catch (_) { throw new Error('请选择已有提交的 Git 工作区根目录，或从空目录新建工程。'); }
    const now = new Date().toISOString();
    return { ...existing, resourceKind: 'git_workspace', label: path.basename(root) || '本机 Git 工作区', path: root,
        provider: 'desktop', deviceName: os.hostname(), projectId: existing?.projectId || identifier(), activationId: identifier(),
        gitProvider: action === 'switch' ? existing.gitProvider : action === 'configure' || !store.grants.local_workspace
            ? (['github_cli', 'gitlab_cli'].includes(options.gitProvider) ? options.gitProvider : 'none') : (existing?.gitProvider || 'none'),
        ...(action === 'configure' ? projectSettings(options, workspaceProfile(root, existing)) : {}),
        managedWorktrees: existing?.managedWorktrees || {}, grantedAt: existing?.grantedAt || now, updatedAt: now };
}

function saveProject(store, grant) {
    const all = registry(store);
    const id = grant.forget || grant.projectId;
    const previous = all.find(item => item.projectId === id);
    if (grant.forget) {
        if (store.grants.local_workspace?.projectId === id) delete store.grants.local_workspace;
    } else {
        if (!previous && all.length >= 64) throw new Error('项目数量已达上限。');
        if (previous) grant.managedWorktrees = previous.managedWorktrees;
        store.grants.local_workspace = grant;
    }
    store.workspaceProjects = all.filter(item => item.projectId !== id && item !== store.grants.local_workspace);
}

module.exports = { registry, projectList, projectSettings, projectEnvironment, chooseProject, saveProject };
