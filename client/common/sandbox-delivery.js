/* 隔离页面只提交文件候选，宿主在确认来源、内容及用户选择后下载。 */
/* global require, parent, atob, HTMLAnchorElement -- 同构模块在 Node 测试与隔离浏览器中分别使用对应全局对象。 */
(function (scope) {
    'use strict';
    const bindings = new WeakMap();
    const limit = 16 * 1024 * 1024;
    const extensions = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['application/pdf', 'pdf']]);
    const office = typeof module === 'object' && module.exports
        ? require('./sandbox-office')
        : scope.Pivot.moduleApi('chat.sandboxOffice');
    for (const [ext, format] of Object.entries(office.formats)) extensions.set(format.type, ext);
    let confirming = false;

    // 此函数会被序列化，在隔离页或用户下载的单文件里独立执行。
    function installExport(token, maxBytes, formats) {
        const urls = new Map();
        const create = URL.createObjectURL.bind(URL);
        const revoke = URL.revokeObjectURL.bind(URL);
        function save(file, name) {
            const ext = String(name || '').split('.').pop().toLowerCase();
            const target = formats.find(([, extension]) => extension === ext);
            // 兼容 ExcelJS、SheetJS 和 FileSaver 使用通用二进制类型的写法，宿主仍须检查文件内容。
            if (file instanceof ArrayBuffer || ArrayBuffer.isView(file)) file = new Blob([file]);
            if (target && file instanceof Blob && ['', 'application/octet-stream', 'application/zip'].includes(file.type)) {
                file = file.slice(0, file.size, target[0]);
            }
            if (!(file instanceof Blob) || !file.size || file.size > maxBytes
                || !formats.some(([type]) => type === file.type)) {
                throw new Error('请导出不超过 16 MiB 的 PNG、JPEG、PDF、XLSX、DOCX 或 PPTX 文件。');
            }
            if (token) {
                parent.postMessage({ type: 'pivot-sandbox-export', token, file, name: String(name || '').slice(0, 100) }, '*');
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
            if (file instanceof Blob && file.size <= maxBytes) urls.set(url, file);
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
        const code = `(${installExport.toString()})(${value},${limit},${JSON.stringify([...extensions])})`;
        return `<script>${code}</script>`;
    }

    function bindFrame(frame, token, current) {
        const user = scope.Pivot.legacy.currentUser;
        bindings.set(frame, { token, current, userId: user?.id, lastRequest: 0 });
    }

    async function validFile(file) {
        if (!(file instanceof Blob) || !extensions.has(file.type) || file.size < 12 || file.size > limit) return false;
        const extension = extensions.get(file.type);
        if (office.formats[extension]) return office.validate(file, extension);
        const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        const tail = new Uint8Array(await file.slice(-16).arrayBuffer());
        if (file.type === 'application/pdf') {
            return String.fromCharCode(...bytes).startsWith('%PDF-') && /%%EOF\s*$/.test(String.fromCharCode(...tail));
        }
        if (file.type === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            && tail.at(-2) === 255 && tail.at(-1) === 217;
        return [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)
            && String.fromCharCode(...tail.slice(-8, -4)) === 'IEND';
    }

    async function receive(event) {
        const data = event.data;
        if (data?.type !== 'pivot-sandbox-export' || event.origin !== 'null' || confirming) return;
        const frame = Array.from(document.querySelectorAll('iframe[sandbox]')).find(el => el.contentWindow === event.source);
        const binding = bindings.get(frame);
        const host = scope.Pivot.legacy;
        const current = () => binding && frame.isConnected && bindings.get(frame) === binding
            && frame.contentWindow === event.source && data.token === binding.token
            && binding.userId === host.currentUser?.id && binding.current();
        if (!current() || Date.now() - binding.lastRequest < 1000) return;
        binding.lastRequest = Date.now();
        confirming = true;
        try {
            const file = data.file;
            if (!await validFile(file)) {
                if (current()) host.showToast?.('导出内容无效，请选择不超过 16 MiB 的 PNG、JPEG、PDF、XLSX、DOCX 或 PPTX。', 'warning');
                return;
            }
            if (!current()) return;
            const base = typeof data.name === 'string' ? data.name.slice(0, 100).replace(/\.[^.]*$/, '')
                .replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 64) : '';
            const name = (base || '沙箱导出') + '.' + extensions.get(file.type);
            if (document.fullscreenElement?.contains(frame)) await document.exitFullscreen();
            if (!current() || document.getElementById('confirm-container')?.classList.contains('hidden') !== true) return;
            const accepted = await host.showConfirm?.('下载沙箱生成的文件', '是否下载“' + name + '”（'
                + Math.ceil(file.size / 1024) + ' KiB）？请只打开来源可信的文件。');
            if (!accepted || !current()) return;
            const link = document.createElement('a');
            link.href = URL.createObjectURL(file);
            link.download = name;
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 30000);
        } catch (_) {
            if (current()) host.showToast?.('导出失败，请重新运行沙箱并重试。', 'error');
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
