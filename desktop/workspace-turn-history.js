'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { structuredPatch, formatPatch } = require('diff');
const { writeJsonAtomic } = require('./atomic-json');
const { snapshotRoot, isSensitiveSnapshotFile } = require('./workspace-recovery-snapshot');
const { safeRelativePath, workspaceError } = require('../server/services/local-workspace-connector-tools');

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = message => workspaceError(message, 'LOCAL_WORKSPACE_HISTORY_BLOCKED', 409);
const mismatch = () => fail('版本或文件已变化，请核对本机差异，必要时恢复到副本。');
const same = (a, b) => a?.digest === b?.digest && a?.mode === b?.mode;
const limit = 20 * 1024 * 1024;

function fileState(content, mode) {
    return content === null ? null : { content, mode, digest: hash(content) };
}

function segments(turn) {
    const files = new Map();
    for (const op of turn.operations) for (const item of op.files) {
        if (!files.has(item.path)) files.set(item.path, []);
        const groups = files.get(item.path);
        const last = groups.at(-1);
        if (last && same(last.after, item.before)) last.after = item.after;
        else groups.push({ ...item });
    }
    return files;
}

function describe(turn, details = false) {
    const files = [], patches = [];
    for (const [file, groups] of segments(turn)) {
        const row = { path: file, externalEdits: groups.length > 1, additions: 0, deletions: 0,
            status: groups.length > 1 ? '混合' : same(groups[0].before, groups[0].after) ? '无净变化'
                : !groups[0].before ? '新建' : !groups[0].after ? '删除' : '修改' };
        for (const { before, after } of groups) {
            const patch = structuredPatch(file, file, before?.content ?? '', after?.content ?? '', '', '', { timeout: 350 });
            if (!patch) { row.unknown = true; continue; }
            if (details) patches.push(patch);
            for (const hunk of patch.hunks) for (const line of hunk.lines) {
                if (line.startsWith('+')) row.additions++;
                if (line.startsWith('-')) row.deletions++;
            }
        }
        if (row.unknown) row.additions = row.deletions = null;
        files.push(row);
    }
    return { version: 1, runId: turn.id, name: turn.name, sequence: turn.operations.length, files, undone: !!turn.undone,
        externalEdits: files.some(f => f.externalEdits), renames: turn.operations.flatMap(op => op.renames),
        ...(details ? { patches, diff: patches.map(patch => formatPatch(patch)).join('\n') } : {}) };
}

function history({ primary, root, grant, name, owner, env }) {
    const key = hash(JSON.stringify([primary, grant.projectId, grant.activationId, name, owner]));
    const folder = path.join(snapshotRoot(env), 'turns');
    const file = path.join(folder, key + '.json');
    const read = () => {
        if (!fs.existsSync(file)) return { version: 1, key, turns: [] };
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * limit) throw mismatch();
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data.version !== 1 || data.key !== key || !Array.isArray(data.turns)) throw mismatch();
        return data;
    };
    const save = data => {
        if (Buffer.byteLength(JSON.stringify(data, null, 2)) > 4 * limit) throw fail('本机按轮恢复记录已满，本次未写入，请先归档历史。');
        writeJsonAtomic(file, data);
    };
    function begin(input, edits, base, changes) {
        const data = read();
        if (data.pending) throw fail('上次操作中断，请先在本轮变更中核对实际结果。');
        if (!input.runId || !input.workspaceOperation || !owner || !input.workspaceActor || !input.workspaceDevice) throw mismatch();
        let turn = data.turns.find(t => t.id === input.runId);
        if (!turn) {
            turn = { id: input.runId, name, actor: input.workspaceActor, device: input.workspaceDevice, session: input.workspaceSession,
                base, operations: [], started: Date.now() };
            data.turns.push(turn);
        }
        if (turn !== data.turns.at(-1) || turn.undone || turn.actor !== input.workspaceActor || turn.device !== input.workspaceDevice ||
            turn.session !== input.workspaceSession || JSON.stringify(turn.base) !== JSON.stringify(base) ||
            turn.operations.some(op => op.id === input.workspaceOperation)) throw mismatch();
        const op = { id: input.workspaceOperation, revision: input.workspaceTurnRevision,
            renames: changes.filter(c => c.op === 'rename').map(c => ({ from: c.path, to: c.to })),
            files: edits.map(e => ({ path: e.relative, before: e.before, after: fileState(e.after, e.mode) })) };
        turn.operations.push(op);
        if (Buffer.byteLength(JSON.stringify(turn)) > limit || segments(turn).size > 256) {
            throw fail('本轮恢复材料超过 20 MB 或 256 个文件，本次未写入，请分轮修改。');
        }
        // 只在新增操作前清理超过保留期的完整历史，未决记录不可丢弃。
        data.turns = data.turns.filter(t => t === turn || t.started >= Date.now() - 30 * 86400000);
        data.pending = { kind: 'patch', id: op.id };
        save(data);
        return {
            finish() {
                for (const item of op.files) {
                    const actual = require('./workspace-edits').currentVersion(root, item.path);
                    if (item.after?.digest !== actual?.digest) throw mismatch();
                    if (item.after) item.after.mode = actual.mode;
                }
                const summary = describe(turn);
                delete data.pending;
                save(data);
                return summary;
            },
            rollback() {
                turn.operations.pop();
                if (!turn.operations.length) data.turns.pop();
                delete data.pending;
                save(data);
            }
        };
    }

    async function action(input, { task, ensure, confirm, audit, current, base, saved }) {
        const data = read();
        const turn = data.turns.find(t => t.id === task.id);
        if (!turn || turn.session !== task.sessionId || !task.sameActivation || task.owner !== owner ||
            task.actor !== turn.actor || task.device !== turn.device) throw fail('缺少本轮原始版本，请查看累计差异。');
        const view = describe(turn, true);
        const all = [...segments(turn).values()].map(groups => groups[0]);
        const entries = all.filter(item => !same(item.before, item.after));
        const { restoreVersion, currentVersion } = require('./workspace-edits');
        const inspect = entry => currentVersion(root, entry.path);
        const verify = (entry, expected) => { if (!same(inspect(entry), expected)) throw mismatch(); };
        const latest = data.turns.at(-1) === turn;
        const pending = latest && data.pending;
        const original = await base().catch(() => null);
        const guard = !latest || turn.undone ? '仅最近一次尚未撤销的修改可撤销。'
                : view.externalEdits ? '含外部修改，不能原地撤销。'
                    : !entries.length ? '无净变化。'
                        : !task.undoReady || JSON.stringify(original) !== JSON.stringify(turn.base) ||
                            saved.events.some(e => ['confirmed','uncertain'].includes(e.state) && e === saved.events.at(-1) ||
                                ['commit','push','merge','mergeRemote','create'].includes(e.action) && e.state === 'completed' && Date.parse(e.at) >= turn.started)
                            ? '运行、交付状态或基线已变化，请先核对。' : '';
        const states = all.map(entry => {
            try {
                const actual = inspect(entry);
                return same(actual, entry.after) ? '修改后' : same(actual, entry.before) ? '修改前' : '外部修改';
            } catch (_) { return '无法确认'; }
        });
        const preview = hash(JSON.stringify([turn, pending || null, pending ? states : null]));
        const partial = pending?.kind === 'undo' && !guard && states.every(item => ['修改前','修改后'].includes(item)) &&
            entries.some(entry => same(inspect(entry), entry.before)) && entries.some(entry => same(inspect(entry), entry.after));
        const blocked = guard || (pending ? '操作中断，请核对文件版本。' : '') || (states.some(state => state !== '修改后') ? '检测到外部修改，请先查看差异。' : '');
        const paths = all.map((entry, i) => (same(entry.before, entry.after) ? '保留 ' : !entry.before ? '删除 ' : '还原 ') +
            entry.path + '（' + states[i] + '）');
        for (const rename of view.renames) paths.push('改名记录 ' + rename.from + ' → ' + rename.to);
        if (input.action === 'round') return { ...view, preview, paths, blocked, partial: !!partial, interrupted: pending?.kind || '' };
        if (input.preview !== preview) throw mismatch();
        if (input.action === 'copy') {
            if (!await confirm('恢复到独立副本？', '仅复制本轮涉及路径的首次修改前版本，原工作树保持不变。')) return { canceled: true };
            await ensure();
            const directory = path.join(folder, 'copy-' + randomUUID());
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            for (const [relative, groups] of segments(turn)) {
                const before = groups[0].before;
                if (!before) continue;
                if (safeRelativePath(relative) !== relative || isSensitiveSnapshotFile(relative) || hash(before.content) !== before.digest) throw mismatch();
                const target = path.join(directory, relative);
                fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
                fs.writeFileSync(target, before.content, { flag: 'wx', mode: 0o600 });
            }
            await audit('copy', 'completed');
            return { directory };
        }
        if (input.action === 'reconcile' && pending && !partial && task.undoReady && JSON.stringify(original) === JSON.stringify(turn.base)) {
            if (!await confirm('核对中断结果？', paths.join('\n') + '\n仅登记当前状态，不覆盖任何文件。')) return { canceled: true };
            if (!(await ensure()).undoReady || JSON.stringify(await base()) !== JSON.stringify(turn.base)) throw mismatch();
            current();
            const last = turn.operations.at(-1);
            const affected = pending.kind === 'patch' ? last.files : entries;
            if (affected.every(e => same(inspect(e), e.before))) {
                if (pending.kind === 'undo') turn.undone = Date.now();
                else { turn.operations.pop(); if (!turn.operations.length) data.turns.pop(); }
            } else if (!affected.every(e => same(inspect(e), e.after))) throw fail('只完成部分操作，请先恢复到副本，分别核对前后版本。');
            delete data.pending;
            save(data);
            if (turn.undone) await audit('undo', 'completed');
            return { checked: true, undone: !!turn.undone };
        }
        const repair = partial && ['finishUndo', 'cancelUndo'].includes(input.action);
        if (!repair && (input.action !== 'undo' || blocked)) throw fail(blocked || '请重新预览。');
        const cancel = input.action === 'cancelUndo';
        const target = cancel ? 'after' : 'before';
        const source = cancel ? 'before' : 'after';
        const remaining = entries.filter(entry => !same(inspect(entry), entry[target]));
        const title = cancel ? '恢复到撤销前的修改后版本？' : repair ? '继续还原剩余文件？' : '确认撤销本轮？';
        const plan = repair ? remaining.map(entry => (cancel ? '恢复到修改后 ' : '继续还原 ') + entry.path) : paths;
        if (!await confirm(title, [name, ...plan, '原检查、独立审查和交付资格将失效，需重新复测。'].join('\n'))) return { canceled: true };
        await audit('undo', 'confirmed');
        if (!(await ensure()).undoReady || JSON.stringify(await base()) !== JSON.stringify(turn.base)) throw mismatch();
        current();
        for (const [i, entry] of all.entries()) verify(entry, states[i] === '修改后' ? entry.after : entry.before);
        data.pending = { kind: 'undo', id: randomUUID() };
        data.epoch = data.pending.id;
        save(data);
        const done = [];
        try {
            for (const entry of remaining) {
                current();
                verify(entry, entry[source]);
                restoreVersion(root, entry.path, entry[target], entry[source]);
                done.push(entry);
            }
            for (const entry of entries) verify(entry, entry[target]);
            if (!cancel) turn.undone = Date.now();
            delete data.pending;
            save(data);
        } catch (error) {
            for (const entry of done.reverse()) {
                try { verify(entry, entry[target]); restoreVersion(root, entry.path, entry[source], entry[target]); }
                catch (_) { /* 保留日志及两个版本，等待用户核对。 */ }
            }
            await audit('undo', 'uncertain');
            throw fail('撤销未完成，请重新查看本轮差异，核对中断结果或恢复到副本。');
        }
        await audit(cancel ? 'cancelUndo' : 'undo', 'completed');
        return { undone: !cancel, restored: cancel };
    }
    return { begin, action, epoch: () => {
        const data = read();
        return data.pending ? 'pending' : data.epoch || '';
    } };
}

module.exports = { history };
