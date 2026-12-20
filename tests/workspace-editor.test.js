'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createProject } = require('../scripts/test_support/workspace-project-scenario');
const { createWorkspaceEditor } = require('../desktop/workspace-editor');
const { activate } = require('../desktop/vscode/extension');
const { bridgeFiles, currentRequest, writeMessage, readMessage } = require('../desktop/vscode/bridge');

async function fixture(t) {
    const project = createProject(fn => t.after(fn));
    const { root, tree } = project;
    await project.start();
    const home = path.dirname(root);
    const file = path.join(tree, 'api.js');
    const state = {
        selected: tree, grant: { path: root, managedWorktrees: { stars: { owner: 'first', branch: 'codex/stars' } } },
        approved: true, calls: [], drafts: []
    };
    const editor = createWorkspaceEditor({
        home, getGrant: () => state.grant, pick: async () => state.selected, find: key => key,
        confirm: async () => { state.beforeConfirm?.(); return state.approved; },
        launch: async (...args) => state.calls.push(args),
        insert: async text => state.drafts.push(text)
    });
    t.after(() => editor.dispose());
    return { ...project, home, file, state, editor };
}

test('外部编辑器通过固定参数打开已登记工作树和文件，差异基于共同祖先，关闭后删除临时基线', async t => {
    const { file, tree, state, editor } = await fixture(t);
    await editor.open('vscode', 'tree');
    state.selected = file;
    await editor.open('cursor', 'file');
    assert.deepEqual(state.calls, [['vscode', ['--new-window', tree]], ['cursor', ['--new-window', tree, file]]]);
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '人工修改\n');
    await editor.open('vscode', 'diff');
    const args = state.calls.at(-1)[1];
    assert.equal(args[1], '--diff');
    assert.equal(args[3], file);
    assert.equal(fs.readFileSync(args[2], 'utf8'), original);
    assert.equal(fs.readFileSync(file, 'utf8'), '人工修改\n');
    editor.dispose();
    assert.ok(!fs.existsSync(args[2]));
});

test('项目总览可直接把指定工作树交给 VS Code 或 Cursor，差异自动定位到首个变更文件', async t => {
    const { file, tree, state, editor } = await fixture(t);
    fs.writeFileSync(file, '总览直接修改\n');
    await editor.open('cursor', 'diff', 'stars');
    const diffArgs = state.calls.at(-1)[1];
    assert.equal(diffArgs[1], '--diff');
    assert.equal(diffArgs[3], file);
    await editor.open('vscode', 'tree', 'stars');
    assert.deepEqual(state.calls.at(-1), ['vscode', ['--new-window', tree]]);
});

test('拒绝未授权、主目录、私人配置、分支切换、撤权、取消与确认期间发生的变更', async t => {
    const { file, tree, root, state, editor } = await fixture(t);
    await assert.rejects(editor.open('unknown', 'tree'));
    state.selected = root;
    await assert.rejects(editor.open('vscode', 'tree'));
    for (const relative of ['config.json', '.env.local.js', 'sample.bin']) {
        state.selected = path.join(tree, relative);
        fs.writeFileSync(state.selected, '私人配置');
        await assert.rejects(editor.open('vscode', 'file'));
    }
    state.selected = file;
    state.approved = false;
    await editor.open('vscode', 'file');
    state.approved = true;
    state.beforeConfirm = () => fs.writeFileSync(file, '审批期间修改');
    await assert.rejects(editor.open('vscode', 'file'));
    state.beforeConfirm = () => { state.grant = null; };
    await assert.rejects(editor.open('vscode', 'file'));
    await assert.rejects(editor.open('vscode', 'file'));
    state.grant = { path: root, managedWorktrees: { stars: { owner: 'first', branch: 'other' } } };
    await assert.rejects(editor.open('vscode', 'file'));
    assert.deepEqual(state.calls, []);
});

test('确认期间切换项目再切回原路径时，旧的编辑器请求不能启动', async t => {
    const { editor, state } = await fixture(t);
    state.grant.projectId = 'project';
    state.grant.activationId = 'first';
    state.beforeConfirm = () => { state.grant = { ...state.grant, activationId: 'reactivated' }; };
    await assert.rejects(editor.open('vscode', 'share'), /重新选择/);
    assert.deepEqual(state.calls, []);
});

test('Cursor 交接隔离编辑器身份，外部保存后提示重测，变更期间不能交回', async t => {
    const { home, tree, file, state, editor } = await fixture(t);
    const files = bridgeFiles(tree, home);
    await editor.open('cursor', 'share');
    const request = currentRequest(files);
    assert.equal(request.editor, 'cursor');
    await assert.rejects(editor.open('vscode', 'receive'));
    fs.writeFileSync(file, '外部保存\n');
    const hash = require('../desktop/vscode/bridge').digest(fs.readFileSync(file));
    writeMessage(files.reply, { id: request.id, editor: 'cursor', start: 1, end: 1, hash, path: 'api.js' });
    await editor.open('cursor', 'receive');
    assert.match(state.drafts[0], /重新查看差异、运行必测命令并独立审查/);
    await editor.open('cursor', 'review');
    assert.match(state.drafts[1], /工作树内容已变化/);
    state.beforeConfirm = () => fs.writeFileSync(file, '再次保存\n');
    await assert.rejects(editor.open('cursor', 'review'));
    assert.equal(state.drafts.length, 2);
});

test('VS Code 扩展接收变更清单，仅交回已保存的行号，拒绝过期、越界及内容变化', async t => {
    const { file, tree, home, state, editor } = await fixture(t);
    fs.writeFileSync(file, '第一行\n第二行\n第三行\n');
    const files = bridgeFiles(tree, home);
    await editor.open('vscode', 'share');
    const request = currentRequest(files);
    assert.deepEqual(request.changes, [{ path: 'api.js', status: 'M' }]);
    assert.doesNotMatch(JSON.stringify(request), /第一行|知识库|first/);
    const commands = {};
    const opened = [];
    const uri = { scheme: 'file', fsPath: file };
    const activeTextEditor = { document: { uri, isDirty: true }, selection: { start: { line: 0 }, end: { line: 2, character: 0 } } };
    activate({ subscriptions: [] }, {
        commands: { registerCommand: (name, callback) => { commands[name] = callback; } },
        workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: 'file', fsPath: tree } }] },
        Uri: { file: value => value },
        window: {
            activeTextEditor, showQuickPick: async items => items[0], showTextDocument: async value => opened.push(value),
            showWarningMessage: () => {}, showErrorMessage: () => assert.fail('有效交接不能报错'),
            showInformationMessage: async () => '交回位置'
        }
    }, home);
    await commands['pivot.openChanges']();
    assert.deepEqual(opened, [file]);
    await commands['pivot.returnLocation']();
    assert.ok(!fs.existsSync(files.reply));
    activeTextEditor.document.isDirty = false;
    await commands['pivot.returnLocation']();
    const reply = readMessage(files.reply);
    assert.doesNotMatch(JSON.stringify(reply), /第一行|第二行|知识库/);
    for (const data of [{ id: 'old' }, { path: '../api.js' }, { start: 0 }, { end: 999 }]) {
        writeMessage(files.reply, { ...reply, ...data });
        await assert.rejects(editor.open('vscode', 'receive'));
    }
    writeMessage(files.reply, reply);
    await editor.open('vscode', 'receive');
    assert.deepEqual(state.drafts, ['工作树 stars，文件 api.js，第 1 至 2 行。']);
    assert.ok(!fs.existsSync(files.reply));
    await commands['pivot.returnLocation']();
    fs.writeFileSync(file, '已被编辑\n');
    await assert.rejects(editor.open('vscode', 'receive'));
    writeMessage(files.request, { ...request, expires: 1 });
    assert.throws(() => currentRequest(files));
    editor.dispose();
    assert.ok(!fs.existsSync(files.request) && !fs.existsSync(files.reply));
    assert.equal(state.drafts.length, 1);
});
