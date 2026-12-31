// 聊天代码块与渲染产物的文件下载：只在用户明确点击后创建或读取 Rendition 并通过浏览器下载。
/* global API_BASE, apiFetch, showToast */

function codeDeliveryError(message) {
    showToast(message, 'error');
    return null;
}

async function downloadCodeBlock(button) {
    const block = button?.closest?.('.code-block, [data-code-preview-drawer], [data-mermaid-drawer]')
        || button?.closest?.('.code-more-menu')?._codeBlock
        || button?.closest?.('.mermaid-more-menu')?._mermaidCard;
    let code = block?.querySelector('code')?.textContent || '';
    const language = String(block?.dataset?.codeLanguage || '').trim().toLowerCase();
    if (!code.trim()) return codeDeliveryError('代码内容为空，无法保存。');
    if (button.disabled) return null;
    const originalCode = code;
    const userId = window.Pivot.legacy?.currentUser?.id;
    const current = () => block.isConnected !== false && window.Pivot.legacy?.currentUser?.id === userId && block.querySelector('code')?.textContent === originalCode;
    button.disabled = true;
    try {
        let formats = window.Pivot.moduleApi('chat.codeFormats');
        if (!formats?.extensionForLanguage && window.Pivot.loadScriptOnce) {
            await window.Pivot.loadScriptOnce('/common/code-formats.js');
            formats = window.Pivot.moduleApi('chat.codeFormats');
        }
        if (!formats?.extensionForLanguage) throw new Error('文件格式组件未就绪，请刷新页面后重试。');
        if (!current()) return null;
        const extension = formats.extensionForLanguage(language);
        const defaultFilename = extension === 'svg' ? '图形.svg' : (['mermaid', 'mmd'].includes(language) ? '流程图源码.txt' : `代码.${extension}`);
        const known = Object.prototype.hasOwnProperty.call(formats.CODE_FORMAT_ALIASES, language);
        const promptMessage = !known ? '当前语言按纯文本保存，请输入 TXT 文件名：' : `请输入保存文件名（.${extension}）：`;
        if (typeof window.Pivot.legacy.showInputPrompt !== 'function') throw new Error('输入组件尚未就绪，请刷新页面后重试。');
        const filename = await window.Pivot.legacy.showInputPrompt({ title: '保存代码文件', message: promptMessage, value: defaultFilename, maxLength: 255, okText: '下载文件' });
        if (!filename || !current()) return null;
        if (extension === 'svg') code = window.Pivot.moduleApi('chat.mermaidSvg').sanitize(code, { strict: true, allowAnimation: true });
        const response = await apiFetch(`${API_BASE}/agents/code-renditions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: code, language, filename })
        });
        const data = await response.json().catch(() => ({}));
        if (!current()) return null;
        if (!response.ok || !data.rendition) return codeDeliveryError(data.error || '代码文件产物创建失败，请检查文件名和内容。');
        const target = data.artifact?.title || filename;
        return await downloadRendition(data.rendition, target, current);
    } catch (error) {
        if (current()) return codeDeliveryError(error?.message || '代码文件保存失败，请稍后重试。');
        return null;
    } finally {
        button.disabled = false;
    }
}

async function readRenditionFile(rendition, current, maxBytes = Infinity) {
    const response = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(rendition.id)}/download-token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    const issued = await response.json().catch(() => ({}));
    if (!current()) return null;
    if (!response.ok || !issued.token) throw new Error(issued.error || '获取下载许可失败，请重新查看文件状态。');
    const file = await apiFetch(`${API_BASE}/agents/renditions/${encodeURIComponent(rendition.id)}/download?token=${encodeURIComponent(issued.token)}`);
    if (!file.ok) throw new Error('读取结果文件失败，请重新查看文件状态。');
    if (Number(file.headers.get('Content-Length')) > maxBytes) {
        await file.body?.cancel();
        throw new Error('文件超过预览上限，请在工作台打开。');
    }
    const blob = await file.blob();
    if (!current()) return null;
    if (blob.size > maxBytes) throw new Error('文件超过预览上限，请在工作台打开。');
    return { blob, headers: file.headers };
}

async function downloadRendition(rendition, filename = '', current = () => true) {
    const file = await readRenditionFile(rendition, current);
    if (!file || !current()) return null;
    const { blob } = file;
    let target = filename || `产物-${rendition.id}`;
    const headerName = file.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    if (headerName) { try { target = decodeURIComponent(headerName); } catch (_) { } }
    else if (rendition.format && !target.toLowerCase().endsWith(`.${rendition.format}`)) target += `.${rendition.format}`;
    const link = document.createElement('a');
    const objectUrl = URL.createObjectURL(blob);
    link.href = objectUrl;
    link.download = target.replace(/[\\/\r\n]/g, '_');
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    return true;
}

window.Pivot.exposeModule('chat.codeDelivery', {
    downloadCodeBlock,
    readRenditionFile,
    downloadRendition
});
