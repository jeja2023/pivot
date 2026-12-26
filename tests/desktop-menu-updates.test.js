'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../client/chat/desktop-menu.js'), 'utf8');
const coreSource = fs.readFileSync(path.join(__dirname, '../client/chat/pivot-core.js'), 'utf8');
const updateErrorsSource = fs.readFileSync(path.join(__dirname, '../client/common/desktop-update-errors.js'), 'utf8');

function createMenuHarness({ initialState, checkResult, serverConfig, localToolsMenu } = {}) {
    function element() {
        const classes = new Set();
        const listeners = new Map();
        return {
            children: [], dataset: {}, style: {}, attributes: {},
            classList: {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                contains: name => classes.has(name)
            },
            addEventListener: (name, callback) => listeners.set(name, callback),
            dispatch: (name, event) => listeners.get(name)?.(event),
            appendChild(child) { this.children.push(child); },
            replaceChildren() { this.children = []; },
            setAttribute(name, value) { this.attributes[name] = value; },
            getBoundingClientRect: () => ({ left: 8, bottom: 40 })
        };
    }
    const toasts = [];
    const menu = element();
    const triggers = {
        file: element(),
        edit: element(),
        view: element(),
        help: element()
    };
    Object.entries(triggers).forEach(([name, el]) => {
        el.dataset.desktopMenu = name;
    });
    const body = element();
    menu.querySelector = (selector) => {
        const match = /^\[data-desktop-menu="([^"]+)"\]$/.exec(String(selector || ''));
        return match ? triggers[match[1]] || null : null;
    };
    let updateListener;
    let keydownListener;
    let installs = 0;
    const windowActions = [];
    const desktopApi = {
        localToolsMenu,
        async windowAction(action) { windowActions.push(action); return true; },
        onUpdateEvent(callback) { updateListener = callback; },
        async installUpdate() { installs += 1; },
        async checkForUpdates() { return checkResult; }
    };
    if (initialState) desktopApi.getUpdateStatus = () => initialState;
    if (serverConfig) desktopApi.getServerConfig = () => Promise.resolve(serverConfig);
    const context = vm.createContext({
        window: { pivotDesktop: desktopApi, innerWidth: 1280, innerHeight: 800, addEventListener() {} },
        document: {
            documentElement: element(),
            body,
            getElementById: () => menu,
            createElement: element,
            createElementNS: (_ns, tag) => element(tag),
            addEventListener(name, callback) {
                if (name === 'keydown') keydownListener = callback;
            }
        },
        showToast: (message, type) => toasts.push({ message, type }),
        console
    });
    vm.runInContext(coreSource, context);
    context.Pivot = context.window.Pivot;
    vm.runInContext(updateErrorsSource, context);
    vm.runInContext(source, context);
    const click = target => ({ target: { closest: () => target }, preventDefault() {}, stopPropagation() {} });
    return {
        toasts,
        windowActions,
        invoke(item) { body.children[0].dispatch('click', click(item)); },
        brand: triggers.help,
        triggers,
        menu,
        body,
        open(name) { menu.dispatch('click', click(triggers[name])); },
        hover(name) { menu.dispatch('mouseover', click(triggers[name])); },
        keydown(key) { keydownListener?.({ key, preventDefault() {} }); },
        clickBrand() { menu.dispatch('click', click(triggers.file)); },
        emit: state => updateListener({ enabled: true, updateInfo: { version: '0.7.148' }, ...state }),
        updateAction() {
            menu.dispatch('click', click(triggers.help));
            const popover = body.children[0];
            const action = popover.children.find(child => child.dataset.desktopAction === 'check-updates');
            return { popover, action };
        },
        installFromMenu() {
            const { popover, action } = this.updateAction();
            assert.equal(action.children[0].textContent, '重启并安装更新');
            popover.dispatch('click', click(action));
        },
        installed: () => installs
    };
}

test('桌面菜单使用真实模块注册表初始化，支持文件/编辑/视图/帮助切换与收起', () => {
    const menu = createMenuHarness();
    const popover = menu.body.children[0];
    assert.equal(menu.menu.hidden, false);
    menu.open('file');
    assert.equal(menu.triggers.file.attributes['aria-expanded'], 'true');
    assert.equal(popover.classList.contains('hidden'), false);
    assert.ok(popover.children.some(item => item.dataset.desktopAction === 'server-config'));
    assert.ok(popover.children.some(item => item.dataset.desktopAction === 'quit-client'));

    menu.hover('edit');
    assert.equal(menu.triggers.file.attributes['aria-expanded'], 'false');
    assert.equal(menu.triggers.edit.attributes['aria-expanded'], 'true');
    assert.ok(popover.children.some(item => item.dataset.desktopAction === 'edit:undo'));
    assert.ok(popover.children.some(item => item.dataset.desktopAction === 'edit:selectAll'));

    menu.keydown('ArrowRight');
    assert.equal(menu.triggers.view.attributes['aria-expanded'], 'true');
    const zoomRow = popover.children.find(item => item.className === 'desktop-app-menu-zoom-row');
    assert.ok(zoomRow);
    const zoomActions = zoomRow.children[1].children.map(btn => btn.dataset.desktopAction);
    assert.deepEqual(zoomActions, ['window:zoom-out', 'window:zoom-reset', 'window:zoom-in']);

    menu.keydown('Escape');
    assert.equal(menu.triggers.view.attributes['aria-expanded'], 'false');
    assert.equal(popover.classList.contains('hidden'), true);
});

test('标题栏按客户端能力打开浏览器会话原生菜单，旧版不显示不可用入口', () => {
    const legacy = createMenuHarness();
    legacy.open('file');
    assert.equal(legacy.body.children[0].children.some(item => item.dataset.desktopAction === 'window:interactive-menu'), false);
    const menu = createMenuHarness({ localToolsMenu: true });
    menu.open('file');
    assert.equal(menu.body.children[0].children.some(item => item.dataset.desktopAction === 'window:external-editors'), false);
    const item = menu.body.children[0].children.find(entry => entry.dataset.desktopAction === 'window:interactive-menu');
    assert.ok(item);
    menu.invoke(item);
    assert.deepEqual(menu.windowActions, ['interactive-menu']);
});

test('锁定服务器配置时隐藏服务器连接配置且不残留首行分隔线', async () => {
    const menu = createMenuHarness({ serverConfig: { lockServerConfig: true } });
    await Promise.resolve();
    menu.open('file');
    const popover = menu.body.children[0];
    assert.equal(popover.children.some(item => item.dataset.desktopAction === 'server-config'), false);
    assert.notEqual(popover.children[0]?.attributes?.role, 'separator');
});

test('桌面更新的下载完成通知不被同版本下载通知去重，且仍可从菜单安装', async () => {
    const menu = createMenuHarness();
    menu.emit({ status: 'available' });
    menu.emit({ status: 'downloading', progress: { percent: 100 } });
    menu.emit({ status: 'downloaded' });
    menu.emit({ status: 'downloaded' });
    assert.equal(menu.toasts.filter(item => item.message.includes('正在后台下载')).length, 1);
    assert.equal(menu.toasts.filter(item => item.message.includes('已下载完毕')).length, 1);
    assert.equal(menu.brand.classList.contains('is-ready'), true);
    menu.installFromMenu();
    await Promise.resolve();
    assert.equal(menu.installed(), 1);
});

test('重新加载服务端页面后提示旧客户端中已经下载完成的更新', async () => {
    const menu = createMenuHarness({ initialState: Promise.resolve({ enabled: true, status: 'downloaded', updateInfo: { version: '0.7.148' } }) });
    await Promise.resolve();
    assert.equal(menu.toasts.filter(item => item.message.includes('已下载完毕')).length, 1);
    assert.equal(menu.brand.classList.contains('is-ready'), true);
});

test('迟到的初始更新状态不能覆盖新的错误事件或误报安装就绪', async () => {
    let resolveInitial;
    const menu = createMenuHarness({ initialState: new Promise(resolve => { resolveInitial = resolve; }) });
    menu.emit({ status: 'error', error: '更新包签名校验失败' });
    resolveInitial({ enabled: true, status: 'downloaded', updateInfo: { version: '0.7.148' } });
    await Promise.resolve();
    assert.equal(menu.toasts.filter(item => item.message.includes('已下载完毕')).length, 0);
    assert.equal(menu.toasts.some(item => item.message.includes('签名校验未通过')), true);
    assert.equal(menu.brand.classList.contains('is-ready'), false);
});

test('下载到百分之百仍显示正在校验，只有下载完成事件才提供安装入口', () => {
    const menu = createMenuHarness();
    menu.emit({ status: 'downloading', progress: { percent: 100 } });
    const { action } = menu.updateAction();
    assert.equal(action.children[0].textContent, '正在校验更新...');
    assert.equal(action.children[1].textContent, '校验中');
    assert.equal(menu.brand.classList.contains('is-ready'), false);
    assert.equal(menu.installed(), 0);
});

test('旧客户端的更新源 404 原始错误仅显示一次短提示，不展示请求头或堆栈', async () => {
    const error = 'Cannot find channel "latest.yml" update info: HttpError: 404 Not Found\nmethod: GET url: http://private-updates.test/downloads/latest.yml\nHeaders: secret-header\nat createHttpError (C:\\Users\\private-user\\app.asar)';
    const state = { enabled: true, status: 'error', error, updateInfo: { version: '0.7.155' } };
    const menu = createMenuHarness({ checkResult: state });
    menu.emit(state);
    menu.emit(state);
    const { action, popover } = menu.updateAction();
    popover.dispatch('click', { target: { closest: () => action }, preventDefault() {}, stopPropagation() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(menu.toasts.length, 1);
    assert.match(menu.toasts[0].message, /latest\.yml.*HTTP 404/);
    assert.ok(menu.toasts[0].message.length < 120);
    assert.doesNotMatch(menu.toasts[0].message, /secret-header|private-user|private-updates|createHttpError|Headers:/);
    menu.emit({ status: 'checking' });
    menu.emit(state);
    assert.equal(menu.toasts.length, 2);
});
