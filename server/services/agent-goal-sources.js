'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { isPathInside } = require('./builtin-mcp-common');

const DATABASE_TOOL = 'db.run_readonly_query';

function unavailable(message) {
    return Object.assign(new Error(message), { status: 400, code: 'GOAL_SOURCE_UNAVAILABLE' });
}

async function resolveGoalFileRoots(user) {
    const envRoots = (process.env.AGENT_GOAL_FILE_ROOTS || process.env.AGENT_REPORT_ROOTS || '')
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
        .map(root => path.resolve(root));
    let reportRoots = [];
    if (user?.id) {
        try {
            reportRoots = await require('./agent-triggers').listAuthorizedReportRoots(user.id);
        } catch (_err) {
            reportRoots = [];
        }
    }
    // 统一复用工具库已授权服务器报表目录，并保留环境变量目录作为兼容来源。
    return [...new Set([...reportRoots, ...envRoots])];
}

async function goalDirectory(directory, user = null) {
    const roots = await resolveGoalFileRoots(user);
    if (!roots.length) throw unavailable('请先在工具库配置服务器报表目录或配置可监听的服务器目录。');
    const matches = new Set();
    for (const root of roots) {
        const target = path.resolve(root, directory);
        if (!isPathInside(path.resolve(root), target)) continue;
        try {
            const [base, actual] = await Promise.all([fs.realpath(root), fs.realpath(target)]);
            if (isPathInside(base, actual) && (await fs.stat(actual)).isDirectory()) matches.add(actual);
        } catch (error) {
            if (error.code !== 'ENOENT') throw unavailable('监听目录暂时无法读取，请检查服务器目录。');
        }
    }
    if (matches.size !== 1) throw unavailable(matches.size ? '多个受控目录下有同名子目录，请填写完整目录。' : '监听目录不存在或不在受控范围，请重新选择目录。');
    return [...matches][0];
}

async function databaseTools(connectionId, user) {
    if (!connectionId) throw unavailable('请选择可用的数据库连接。');
    const list = await require('./agent-tool-catalog').formatToolList(user, {
        toolPolicy: 'all', toolAllowlist: ['mcp.' + connectionId + '.' + DATABASE_TOOL]
    });
    const tool = list.find(item => item.databaseTool && item.name === DATABASE_TOOL &&
        item.databaseConnections?.some(connection => String(connection.connectionId) === String(connectionId)));
    if (!tool) throw unavailable('该连接没有可用的只读查询工具，请检查连接及工具目录。');
    return [tool];
}

async function assertGoalSource(trigger, user, resolveTools = databaseTools) {
    if (trigger.type === 'file') await goalDirectory(trigger.directory, user);
    if (trigger.type === 'database') {
        if (!trigger.connectionId.trim()) throw unavailable('请选择可用的数据库连接。');
        await resolveTools(trigger.connectionId, user);
    }
}

async function runSourceQuery(connectionId, sql, user, source = 'goal') {
    const tools = await databaseTools(connectionId, user);
    return require('./agent-tool-runtime').executeToolByName(DATABASE_TOOL, { connectionId, sql }, user, tools, {
        source, run: { tool_policy: 'all', tool_allowlist: [DATABASE_TOOL], approval_policy: 'safe_mcp_auto' }
    });
}

module.exports = { goalDirectory, databaseTools, assertGoalSource, runSourceQuery };
