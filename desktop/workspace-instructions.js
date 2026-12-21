'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readWorkspaceFile } = require('./workspace-edits');

// 仓库里的链接和命令不是授权。只读取固定规范入口和从根到目标的 AGENTS.md。
function workspaceInstructions(root, relative, resolvePath, { summary = false } = {}) {
    const requested = resolvePath(root, relative, { forWrite: true });
    const directory = fs.statSync(requested, { throwIfNoEntry: false })?.isDirectory() ? requested : path.dirname(requested);
    const parts = path.relative(root, directory).split(path.sep).filter(Boolean);
    const candidates = ['AGENTS.md', '开发规范.md', 'docs/design/DESIGN.md'];
    for (let i = 1; i <= parts.length; i++) candidates.push(parts.slice(0, i).join('/') + '/AGENTS.md');
    const instructions = [];
    let remaining = summary ? 0 : 24000;
    for (const file of candidates) {
        try {
            const absolute = path.join(root, file);
            if (!fs.existsSync(absolute)) continue;
            const checked = resolvePath(root, file);
            if (path.relative(checked, absolute) || !fs.statSync(checked).isFile()) continue;
            const { digest, content } = readWorkspaceFile(checked, { action: 'workspace.read', path: file, maxBytes: 512 * 1024 });
            const scope = file.endsWith('/AGENTS.md') ? path.posix.dirname(file) : '.';
            const preview = content.slice(0, Math.min(remaining, 8000));
            remaining -= preview.length;
            instructions.push({ path: file, scope, digest, ...(summary ? {} : { content: preview, truncated: preview.length < content.length }) });
        } catch (_) {
            instructions.push({ path: file, scope: file.endsWith('/AGENTS.md') ? path.posix.dirname(file) : '.', unavailable: true });
        }
    }
    return instructions;
}

// 记忆随仓库版本演进，只作为历史依据。独立限制长度，避免挤占规范预览。
function projectMemory(root, resolvePath) {
    const file = 'docs/PIVOT_MEMORY.md';
    const target = path.join(root, file);
    if (!fs.existsSync(target)) return null;
    try {
        const checked = resolvePath(root, file);
        if (path.relative(checked, target) || fs.lstatSync(checked).nlink !== 1) return null;
        const { digest, content } = readWorkspaceFile(checked, { path: file, maxBytes: 512 * 1024 });
        return { path: file, digest, content: content.slice(0, 6000), truncated: content.length > 6000 };
    } catch (_) { return { path: file, unavailable: true }; }
}

module.exports = { workspaceInstructions, projectMemory };
