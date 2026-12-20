'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { writeJsonAtomic } = require('./atomic-json');

function notesStore(folder, grant, name, owner) {
    const id = createHash('sha256').update(JSON.stringify([grant.projectId, name, owner])).digest('hex');
    const file = path.join(folder, 'workspace-reviews', id + '.json');
    function read() {
        if (!fs.existsSync(file)) return { threads: [], events: [] };
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(saved.threads) || !Array.isArray(saved.events)) throw new Error('审查记录不可用，请核对本机备份。');
        return saved;
    }
    function event(action, state, snapshot) {
        const saved = read();
        saved.events = [...saved.events.slice(-199), { action, state, at: new Date().toISOString(), head: snapshot.head, committed: snapshot.committed,
            sourceDigest: snapshot.sourceDigest, diffDigest: snapshot.diffDigest } ];
        writeJsonAtomic(file, saved);
    }
    function change(input, snapshot) {
        const saved = read();
        const at = new Date().toISOString();
        let thread = saved.threads.find(t => t.id === input.threadId);
        if (input.action === 'comment' && !input.threadId) {
            if (saved.threads.length >= 200 || !snapshot.changes.some(change => change.path === input.path)
                || !Number.isSafeInteger(input.line) || input.line < 1 || input.line > 2000000 || !['old', 'new'].includes(input.side)) {
                throw new Error('请在当前差异中选择有效行，单棵工作树最多保存 200 条讨论。');
            }
            thread = { id: randomUUID(), path: input.path, line: input.line, side: input.side, diffDigest: snapshot.diffDigest,
                resolved: false, entries: [] };
            saved.threads.push(thread);
        }
        if (!thread || thread.entries.length >= 100) throw new Error('讨论已变化或超过容量，请刷新后核对。');
        if (input.action === 'comment') {
            if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1000) throw new Error('请填写 1 至 1000 字的审查意见。');
            thread.entries.push({ at, text: input.text.trim() });
            thread.resolved = false;
        } else {
            thread.resolved = input.action === 'resolveThread';
            thread.entries.push({ at, text: thread.resolved ? '已解决' : '重新打开' });
        }
        writeJsonAtomic(file, saved);
        return saved;
    }
    return { read, event, change };
}

module.exports = { notesStore };
