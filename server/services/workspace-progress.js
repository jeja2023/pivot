'use strict';

const { safeTaskText } = require('./chat-task-presentation');
const { recordAgentEvent } = require('./agent-event-log');

function changeSummary(value, runId) {
    if (value?.version !== 1 || value.runId !== runId || !Array.isArray(value.files) || !value.files.length ||
        !/^[\w.-]{1,64}$/.test(value.name)) return null;
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
    const files = value.files.slice(0, 256).map(f => ({ path: safeTaskText(f.path, 240), status: safeTaskText(f.status, 12),
        additions: count(f.additions), deletions: count(f.deletions), externalEdits: f.externalEdits === true }));
    return { name: value.name, files, externalEdits: files.some(f => f.externalEdits) };
}

function notes(stage, result, input, status) {
    const file = safeTaskText(input.path, 180);
    if (stage === 'search' && Array.isArray(result.matches)) {
        const matches = result.matches.map(value => /^([^:\r\n]+):(\d+):/.exec(String(value))).filter(Boolean);
        const references = [...new Set(matches.map(m => safeTaskText(m[1], 160) + ' 第 ' + m[2] + ' 行'))];
        if (references.length) return '定位到' + (result.truncated ? '至少 ' : ' ') + references.length + ' 处匹配，包括' + references.slice(0,2).join('、') + '。';
        if (!result.matches.length) return '本次搜索没有匹配项。';
    }
    if (stage === 'read' && file && result.startLine) return '已读取 ' + file + ' 第 ' + result.startLine + ' 至 ' + result.endLine + ' 行。';
    if (stage === 'investigate' && input.action === 'workspace.inspect') {
        const rules = Array.isArray(result.instructions) && result.instructions.map(rule => safeTaskText(rule?.path, 120)).filter(Boolean).slice(0, 3);
        if (rules?.length) return '已核对项目规范 ' + rules.join('、') + '。';
    }
    if (stage === 'review' && result.truncated) {
        const { shown, total } = result.preview || {};
        const count = Number.isSafeInteger(shown) && Number.isSafeInteger(total) && shown >= 0 && shown <= total
            ? ' ' + shown + '/' + total + ' 个文件' : '';
        return '差异超过安全上限，已按文件分批预览' + count + '。请核对未展示的内容，预览不能用于交付核验。';
    }
    if (stage === 'review' && Array.isArray(result.project?.changes)) return '已核对累计差异，涉及 ' + result.project.changes.length + ' 个路径。' +
        (result.sourceDigest ? '' : '当前版本尚未确认。');
    if (stage === 'test' && status === 'completed') return '本次 ' + input.command + ' 测试通过，仍需核对差异和独立审查。';
    return '';
}

async function recordNext(run, user, name, input, observations, step) {
    const type = name.replace(/^mcp\.0\.workspace\./, '');
    const previous = observations.findLast(item => item.tool?.startsWith('mcp.0.workspace.'));
    const last = previous?.output?.structuredContent || previous?.output;
    const failed = last?.action === 'workspace.test' && last.result?.passed === false;
    let plan = '';
    if (type === 'test') {
        const retry = observations.some(row => {
            const output = row.output?.structuredContent || row.output;
            return output?.action === 'workspace.test' && (row.input?.worktreeName || output.worktreeName) === input.worktreeName &&
                output.result?.command === input.command && !!output.result.postgres === !!input.postgres &&
                JSON.stringify(output.result.args || []) === JSON.stringify(input.args || []);
        });
        plan = (retry ? '接下来按原命令复测 ' : '接下来运行 ') + [input.command, ...(input.args || [])].join(' ') + '。';
    }
    if (type === 'patch' && Array.isArray(input.changes)) plan = '接下来修改 ' + input.changes.slice(0, 3).map(item => item.path).join('、') + '。';
    if (type === 'read' && (failed || last?.action === 'workspace.search')) {
        plan = (failed ? '上次检查未通过，' : '') + '接下来核对 ' + input.path + ' 的实现。';
    }
    if (type === 'inspect' && !previous) plan = '先查看项目规范、当前分支和检查要求。';
    if (!plan) return;
    const revision = run.metadata.taskContract?.revision;
    await recordAgentEvent({ runId: run.id, userId: user.id, type: 'workspace.next', stepIndex: step, turnId: run.id,
        payload: { plan: safeTaskText(plan, 360), revision }, eventKey: 'workspace-next:' + revision + ':' + step + ':' + type });
}

async function recordReceipt(trx, task, input, result) {
    if (!input.workspaceTurnRevision || !input.runId || result.action !== task.tool_name) return;
    const name = task.tool_name.slice('workspace.'.length);
    const stage = ({ patch: 'modify', install: 'install', test: 'test', git_worktree: 'tree', git_diff: 'review',
        read: 'read', search: 'search' })[name] || 'investigate';
    const files = Array.isArray(result.changed) ? result.changed.slice(0, 64).map(item => safeTaskText(item?.path, 240)) : [];
    const command = result.result;
    const checking = ['test','install'].includes(stage);
    const exit = checking && Number.isInteger(command?.exitCode) ? command.exitCode : null;
    const confirmed = command?.version === 2 && command.command === input.command && command.postgres === input.postgres
        && JSON.stringify(command.args) === JSON.stringify(input.args) && /^[a-f0-9]{64}$/.test(command.sourceDigest);
    const status = stage === 'review' && result.truncated ? 'partial' : !checking ? 'completed' : exit === null ? 'uncertain'
        : command.passed !== true || exit !== 0 || command.timedOut ? 'failed' : confirmed ? 'completed' : 'uncertain';
    const operation = checking ? [input.command, ...input.args || [], input.postgres && '独立数据库'].filter(Boolean).join(' ')
        : files.length ? files.join('、') : input.path !== '.' ? input.path : name;
    const tree = input.worktreeName || result.worktreeName || '';
    const base = { runId: input.runId, userId: task.user_id, turnId: input.runId, eventKey: 'connector:' + task.id };
    const turns = require('../repositories/workspace-turns');
    const previous = await turns.previousStage(trx, input.runId, task.user_id);
    const commandKey = checking && require('./agent-verification-policy').digest([stage, tree, input.command, input.args || [], !!input.postgres]);
    const commandAttempt = checking && await turns.commandAttempt(trx, input.runId, task.user_id, commandKey, task.id);
    const prior = previous?.event_type === 'workspace.progress' && previous.payload;
    const same = status === 'completed' && prior?.status === 'completed' && prior.stage === stage &&
        !['tree','test','install'].includes(stage) && prior.tree === tree && prior.revision === input.workspaceTurnRevision;
    const groupId = same && prior.groupId || task.id;
    const payload = { stage, groupId, note: notes(stage, result, input, status), operation: safeTaskText(operation, 600), status, tree, exit, revision: input.workspaceTurnRevision,
        ...(checking ? { commandKey, commandAttempt } : {}), receiptId: task.id, attempt: task.attempt_count, hint: safeTaskText(command?.diagnostic?.hint, 220),
        durationMs: command?.durationMs ?? Math.max(0, Date.now() - Date.parse(task.updated_at)), files };
    const save = (type, data) => recordAgentEvent({ ...base, type, payload: data }, { transactionFn: fn => fn(trx) });
    await save('workspace.progress', payload);
    const summary = stage === 'modify' && changeSummary(result.turnChanges, input.runId);
    if (summary && summary.name === tree) await save('workspace.change_summary', {
        tree, count: summary.files.length, revision: payload.revision, receiptId: task.id, externalEdits: summary.externalEdits
    });
}

module.exports = { recordReceipt, changeSummary, recordNext };
