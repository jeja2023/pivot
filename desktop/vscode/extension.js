'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { bridgeFiles, currentRequest, digest, localFile, writeMessage } = require('./bridge');

function activate(context, vscode = require('vscode'), home) {
    const { commands, window, workspace, Uri } = vscode;
    function command(name, run) {
        context.subscriptions.push(commands.registerCommand(name, async () => {
            try {
                const folders = workspace.workspaceFolders;
                if (!workspace.isTrusted || folders?.length !== 1 || folders[0].uri.scheme !== 'file') {
                    return window.showWarningMessage('请在受信任的本机窗口中只打开一个 Pivot 任务工作树。');
                }
                const root = fs.realpathSync.native(folders[0].uri.fsPath);
                const files = bridgeFiles(root, home);
                const request = currentRequest(files);
                const editor = /cursor/i.test(vscode.env?.appName || '') ? 'cursor' : 'vscode';
                if ((request.editor || 'vscode') !== editor) return window.showWarningMessage('请在 Pivot 中为当前编辑器重新开启协作。');
                return await run(root, files, request);
            } catch (_) {
                return window.showErrorMessage('未找到有效协作记录或文件已变化。请从 Pivot 桌面端重新开启协作。');
            }
        }));
    }

    command('pivot.openChanges', async (root, files, request) => {
        const items = request.changes.filter(change => ['A', 'M'].includes(change.status)).map(change => ({
            label: change.path, description: change.status === 'A' ? '新增' : '修改'
        }));
        if (!items.length) return window.showInformationMessage('开启协作时没有可打开的变更文件。');
        const item = await window.showQuickPick(items, { placeHolder: '选择 Pivot 交接时的变更文件' });
        if (!item || currentRequest(files).id !== request.id) return;
        const target = localFile(root, item.label);
        await window.showTextDocument(Uri.file(target));
    });

    command('pivot.returnLocation', async (root, files, request) => {
        const editor = window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== 'file' || editor.document.isDirty) {
            return window.showWarningMessage('请先保存当前工作树中的文件，再交回位置。');
        }
        const relative = path.relative(root, editor.document.uri.fsPath).split(path.sep).join('/');
        const file = localFile(root, relative);
        const start = editor.selection.start.line + 1;
        const end = Math.max(start, editor.selection.end.line + Number(editor.selection.end.character > 0));
        if (end - start >= 2000) return window.showWarningMessage('一次最多交回 2,000 行位置，请缩小选区。');
        const hash = digest(fs.readFileSync(file));
        const ok = await window.showInformationMessage('将 ' + relative + ' 第 ' + start + ' 至 ' + end + ' 行的位置和文件摘要交回本机 Pivot？不传送正文。', { modal: true }, '交回位置');
        if (ok !== '交回位置' || currentRequest(files).id !== request.id) return;
        if (editor.document.isDirty || digest(fs.readFileSync(localFile(root, relative))) !== hash) {
            return window.showWarningMessage('文件已变化，请保存并重新交回位置。');
        }
        writeMessage(files.reply, { id: request.id, editor: request.editor || 'vscode', path: relative, start, end, hash });
        await window.showInformationMessage('已交回位置。在 Pivot 的「客户端 → 外部编辑器」中选择当前编辑器的接收定位命令。');
    });
}

module.exports = { activate };
