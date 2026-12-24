/* 隔离页面只提交文件候选，宿主在确认来源、内容及用户选择后下载。 */
/* global require, parent, atob, HTMLAnchorElement -- 同构模块在 Node 测试与隔离浏览器中分别使用对应全局对象。 */
(function (scope) {
    'use strict';
    const bindings = new WeakMap();
    const node = typeof module === 'object' && module.exports;
    const policy = node ? require('./sandbox-model-policy') : scope.Pivot.moduleApi('chat.modelPolicy');
    const flags = policy.features(node ? {} : scope.Pivot.moduleApi('chat.sandboxEdition')?.model);
    const limit = policy.budget().encoded;
    const glbLimit = policy.budget(flags).encoded;
    const extensions = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['application/pdf', 'pdf']]);
    const models = new Map([
        ['model/gltf-binary', 'glb'], ['model/gltf+json', 'gltf'], ['model/obj', 'obj'],
        ['model/stl', 'stl'], ['model/ply', 'ply'], ['model/vnd.usdz+zip', 'usdz']
    ]);
    for (const [type, ext] of models) extensions.set(type, ext);
    const office = typeof module === 'object' && module.exports
        ? require('./sandbox-office')
        : scope.Pivot.moduleApi('chat.sandboxOffice');
    for (const [ext, format] of Object.entries(office.formats)) extensions.set(format.type, ext);
    let confirming = false;

    // 此函数会被序列化，在隔离页或用户下载的单文件里独立执行。
    function installExport(token, maxBytes, formats, modelBytes) {
        const urls = new Map();
        const create = URL.createObjectURL.bind(URL);
        const revoke = URL.revokeObjectURL.bind(URL);
        function save(file, name) {
            const ext = String(name || '').split('.').pop().toLowerCase();
            const target = formats.find(([, extension]) => extension === ext);
            // 兼容 ExcelJS、SheetJS 和 FileSaver 使用通用二进制类型的写法，宿主仍须检查文件内容。
            const model = target?.[0].startsWith('model/');
            if (model && typeof file === 'string') file = new Blob([file]);
            if (file instanceof ArrayBuffer || ArrayBuffer.isView(file)) file = new Blob([file]);
            if (model && file instanceof Blob && ['text/plain', 'application/json', 'application/sla', 'application/vnd.ms-pki.stl'].includes(file.type.split(';')[0])) {
                file = file.slice(0, file.size, target[0]);
            }
            if (target && file instanceof Blob && ['', 'application/octet-stream', 'application/zip'].includes(file.type)) {
                file = file.slice(0, file.size, target[0]);
            }
            const sizeLimit = ext === 'glb' ? modelBytes : maxBytes;
            if (!(file instanceof Blob) || !file.size || file.size > sizeLimit
                || !formats.some(([type]) => type === file.type)) {
                if (model) throw new Error('请导出不超过 ' + sizeLimit / 1048576 + ' MiB 的有效三维模型。');
                throw new Error('请导出不超过 16 MiB 的图片、PDF 或办公文件。');
            }
            if (token) {
                const filename = String(name || '');
                const safeName = model && filename.length > 100 ? filename.slice(0, 94) + '.' + ext : filename.slice(0, 100);
                parent.postMessage({ type: 'pivot-sandbox-export', token, file, name: safeName }, '*');
                return;
            }
            const link = document.createElement('a');
            link.download = name || '导出文件.' + formats.find(([type]) => type === file.type)[1];
            link.href = create(file);
            link.click();
            setTimeout(() => revoke(link.href), 30000);
        }
        globalThis.PivotExport = { save };
        if (!token) return;
        // 兼容 jsPDF.save、Canvas 和 html-to-image 常用的下载链接，不读取任意 URL。
        URL.createObjectURL = file => {
            const url = create(file);
            if (file instanceof Blob && file.size <= (file.type === 'model/gltf-binary' ? modelBytes : maxBytes)) urls.set(url, file);
            return url;
        };
        URL.revokeObjectURL = url => { urls.delete(url); revoke(url); };
        function downloadLink(link) {
            let blob = urls.get(link.href);
            if (!blob && link.href.length <= maxBytes * 1.34) {
                const match = /^data:(image\/png|image\/jpeg|application\/pdf);base64,([a-z0-9+/=]+)$/i.exec(link.href);
                if (match) blob = new Blob([Uint8Array.from(atob(match[2]), c => c.charCodeAt(0))], { type: match[1] });
            }
            save(blob, link.download);
        }
        document.addEventListener('click', event => {
            const link = event.target.closest?.('a[download]');
            if (!link) return;
            event.preventDefault();
            downloadLink(link);
        }, true);
        // 部分库对未插入文档的 a 元素派发点击事件，文档捕获阶段收不到。
        const prototype = HTMLAnchorElement.prototype;
        const { click, dispatchEvent } = prototype;
        prototype.click = function () {
            if (!this.isConnected && this.hasAttribute('download')) return downloadLink(this);
            return click.call(this);
        };
        prototype.dispatchEvent = function (event) {
            if (!this.isConnected && this.hasAttribute('download') && event.type === 'click') {
                downloadLink(this);
                return false;
            }
            return dispatchEvent.call(this, event);
        };
    }

    function buildExportScript(token) {
        const value = JSON.stringify(String(token || '')).replace(/</g, '\\u003c');
        const code = `(${installExport.toString()})(${value},${limit},${JSON.stringify([...extensions])},${glbLimit})`;
        return `<script>${code}</script>`;
    }

    function bindFrame(frame, token, current) {
        const user = scope.Pivot.legacy.currentUser;
        bindings.set(frame, { token, current, userId: user?.id, lastRequest: 0 });
    }

    async function validFile(file, config = flags, signal) {
        if (!(file instanceof Blob) || !extensions.has(file.type) || !file.size) return false;
        const extension = extensions.get(file.type);
        if (models.has(file.type)) {
            try {
                const { prepareModel } = await import('./sandbox-model-import.mjs');
                await prepareModel(file, extension, { flags: config, host: true, directory: office.directory, signal });
                return true;
            } catch (_) { return false; }
        }
        if (file.size < 12 || file.size > limit) return false;
        if (office.formats[extension]) return office.validate(file, extension);
        const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        const tail = new Uint8Array(await file.slice(-16).arrayBuffer());
        if (file.type === 'application/pdf') {
            return String.fromCharCode(...bytes).startsWith('%PDF-') && /%%EOF\s*$/.test(String.fromCharCode(...tail));
        }
        if (file.type === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            && tail[tail.length - 2] === 255 && tail[tail.length - 1] === 217;
        return [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)
            && String.fromCharCode(...tail.slice(-8, -4)) === 'IEND';
    }

    async function download(file, name, current) {
        if (!current() || document.getElementById('confirm-container')?.classList.contains('hidden') !== true) return;
        const accepted = await scope.Pivot.legacy.showConfirm?.('下载沙箱生成的文件', '是否下载“' + name + '”（'
            + Math.ceil(file.size / 1024) + ' KiB）？请只打开来源可信的文件。');
        if (!accepted || !current()) return;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(file);
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    }

    async function receive(event) {
        const data = event.data;
        if (data?.type !== 'pivot-sandbox-export' || event.origin !== 'null' || confirming) return;
        const frame = Array.from(document.querySelectorAll('iframe[sandbox]')).find(el => el.contentWindow === event.source);
        const binding = bindings.get(frame);
        const host = scope.Pivot.legacy;
        const notify = scope.Pivot.moduleApi('chat.ui')?.showToast || host.showToast;
        const current = () => binding && frame.isConnected && bindings.get(frame) === binding
            && frame.contentWindow === event.source && data.token === binding.token
            && binding.userId === host.currentUser?.id && binding.current();
        if (!current() || Date.now() - binding.lastRequest < 1000) return;
        binding.lastRequest = Date.now();
        confirming = true;
        try {
            const file = data.file;
            const modelExt = models.get(file?.type);
            if (modelExt && (typeof data.name !== 'string' || !data.name.toLowerCase().endsWith('.' + modelExt))) {
                notify?.('三维文件名与格式不符，请使用匹配的扩展名。', 'warning');
                return;
            }
            const controller = new AbortController();
            const monitor = modelExt && setInterval(() => { if (!current()) controller.abort(); }, 100);
            let valid;
            try { valid = await validFile(file, flags, controller.signal); }
            finally { if (monitor) clearInterval(monitor); }
            if (!valid) {
                if (current()) notify?.(modelExt
                    ? '三维导出未通过检查，请使用单文件静态三角网格，去除外部引用并检查资源上限。'
                    : '导出内容无效，请选择不超过 16 MiB 的图片、PDF 或办公文件。', 'warning');
                return;
            }
            if (!current()) return;
            const base = typeof data.name === 'string' ? data.name.slice(0, 100).replace(/\.[^.]*$/, '')
                .replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 64) : '';
            const name = (base || '沙箱导出') + '.' + extensions.get(file.type);
            if (document.fullscreenElement?.contains(frame)) await document.exitFullscreen();
            if (!current()) return;
            const format = extensions.get(file.type);
            const preview = scope.Pivot.moduleApi(format === 'pptx' ? 'chat.presentations' : 'chat.office')?.sandbox;
            if (office.formats[format] && preview) {
                await preview(frame, file, name, current, stillOpen => download(file, name, () => current() && stillOpen()), format);
            } else await download(file, name, current);
        } catch (_) {
            if (current()) notify?.('导出失败，请重新运行沙箱并重试。', 'error');
        } finally {
            confirming = false;
        }
    }

    if (typeof module === 'object' && module.exports) module.exports = { buildExportScript, validFile };
    else {
        scope.addEventListener('message', receive);
        scope.Pivot.exposeModule('chat.sandboxDelivery', { buildExportScript, bindFrame });
    }
})(globalThis);
