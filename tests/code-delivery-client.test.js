const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'client', 'chat', 'code-delivery.js'), 'utf8');

function loadCodeDelivery({ promptResponse = '脚本.py' } = {}) {
    const modules = new Map();
    const toasts = [];
    const requests = [];
    const downloads = [];
    const context = {
        API_BASE: '/api',
        URL: {
            createObjectURL: () => 'blob:mock-download',
            revokeObjectURL: () => {}
        },
        setTimeout: fn => { fn(); return 0; },
        showToast: (message, level) => toasts.push({ message, level }),
        document: {
            createElement: () => ({
                click() { downloads.push({ href: this.href, download: this.download }); },
                remove() {}
            }),
            body: { appendChild() {} }
        },
        apiFetch: async (url, options = {}) => {
            requests.push({ url, options });
            if (url.endsWith('/agents/code-renditions')) {
                return { ok: true, json: async () => ({ artifact: { title: promptResponse }, rendition: { id: 'rend-1', format: 'py' } }) };
            }
            if (url.endsWith('/download-token')) {
                return { ok: true, json: async () => ({ token: 'tok-1' }) };
            }
            return {
                ok: true,
                headers: { get: name => (name === 'Content-Disposition' ? "attachment; filename*=UTF-8''%E8%84%9A%E6%9C%AC.py" : null) },
                blob: async () => new global.Blob(['print(1)'])
            };
        },
        window: {
            Pivot: {
                legacy: {
                    currentUser: { id: 1 },
                    showInputPrompt: async () => promptResponse
                },
                moduleApi: name => name === 'chat.codeFormats'
                    ? { extensionForLanguage: () => 'py', CODE_FORMAT_ALIASES: { python: 'py' } }
                    : null,
                exposeModule(name, api) { modules.set(name, api); }
            }
        }
    };
    vm.runInNewContext(source, context, { filename: 'client/chat/code-delivery.js' });
    return { api: modules.get('chat.codeDelivery'), requests, toasts, downloads };
}

test('代码交付模块仅保留浏览器下载能力，不再暴露已下线的本机受控目录交付接口', async () => {
    const delivery = loadCodeDelivery({ promptResponse: '脚本.py' });
    assert.equal(typeof delivery.api.downloadCodeBlock, 'function');
    assert.equal(typeof delivery.api.downloadRendition, 'function');
    assert.equal(typeof delivery.api.readRenditionFile, 'function');
    assert.equal(delivery.api.queueRenditionToDesktop, undefined);
    assert.equal(delivery.api.saveCodeBlockToDesktop, undefined);

    const block = {
        isConnected: true,
        dataset: { codeLanguage: 'python' },
        querySelector: () => ({ textContent: 'print(1)' })
    };
    const button = { disabled: false, closest: () => block };
    const result = await delivery.api.downloadCodeBlock(button);
    assert.equal(result, true);
    assert.equal(button.disabled, false);
    assert.equal(delivery.downloads.length, 1);
    assert.equal(delivery.downloads[0].download, '脚本.py');
    assert.equal(delivery.requests.some(req => req.url.endsWith('/agents/deliveries')), false);
});
