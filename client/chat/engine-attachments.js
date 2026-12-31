// 聊天附件上传与待发送附件状态 Chat attachment upload and pending attachment state
let pendingAttachments = [];
const DEFAULT_MAX_PENDING_ATTACHMENTS = 5;
let maxPendingAttachments = Number.parseInt(window.Pivot.legacy.MAX_PENDING_ATTACHMENTS, 10);
if (!Number.isFinite(maxPendingAttachments) || maxPendingAttachments <= 0) {
    maxPendingAttachments = DEFAULT_MAX_PENDING_ATTACHMENTS;
}
let pendingAttachmentCounter = 0;
window.Pivot.legacy.MAX_PENDING_ATTACHMENTS = maxPendingAttachments;
window.Pivot.legacy.pendingAttachments = pendingAttachments;

function syncPendingAttachmentsGlobal() {
    window.Pivot.legacy.pendingAttachments = pendingAttachments;
    window.Pivot.moduleApi('chat.continuity')?.composerChanged?.();
}

function normalizeMaxPendingAttachments(value) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PENDING_ATTACHMENTS;
}

function getMaxPendingAttachments() {
    const configured = normalizeMaxPendingAttachments(window.Pivot.legacy.MAX_PENDING_ATTACHMENTS);
    maxPendingAttachments = configured;
    window.Pivot.legacy.MAX_PENDING_ATTACHMENTS = configured;
    return configured;
}

function setMaxPendingAttachments(value) {
    maxPendingAttachments = normalizeMaxPendingAttachments(value);
    window.Pivot.legacy.MAX_PENDING_ATTACHMENTS = maxPendingAttachments;
    renderAttachmentPreviews?.();
    return maxPendingAttachments;
}

function revokeAttachmentPreview(item = {}) {
    const previewUrl = String(item.previewUrl || '');
    if (!previewUrl.startsWith('blob:')) return;
    try {
        URL.revokeObjectURL(previewUrl);
    } catch (e) {}
}

function createLocalAttachment(file, sessionId = currentSessionId || '', sourceRelativePath = '') {
    const relativePath = String(sourceRelativePath || file.webkitRelativePath || '').trim();
    return {
        id: `local-${Date.now()}-${++pendingAttachmentCounter}`,
        kind: 'local',
        status: 'local',
        name: relativePath || file.name,
        relativePath,
        url: '',
        type: String(file.type || ''),
        size: file.size || 0,
        file,
        previewUrl: URL.createObjectURL(file),
        sessionId: String(sessionId || ''),
        extractedText: '',
        markdown: ''
    };
}

function createUploadedAttachmentRecord(sourceItem, data, sessionId) {
    const name = data?.name || sourceItem?.name || '附件';
    const url = data?.url || '';
    const type = data?.type || sourceItem?.type || '';
    return {
        id: sourceItem?.id || `uploaded-${Date.now()}-${++pendingAttachmentCounter}`,
        attachmentId: data?.attachmentId,
        kind: 'uploaded',
        status: 'uploaded',
        name,
        url,
        type,
        size: data?.size || sourceItem?.size || 0,
        sessionId: data?.sessionId || sessionId || sourceItem?.sessionId || '',
        extractedText: data?.extractedText || '',
        markdown: buildAttachmentMarkdown(name, url, isChatImageAttachment({ name, url, type }))
    };
}

function createUploadedVisionAttachmentRecord(item, sessionId, fallbackSessionId = '') {
    const name = item?.name || '图片';
    const url = item?.url || '';
    const type = item?.type || 'image/png';
    return {
        id: `vision-${Date.now()}-${++pendingAttachmentCounter}`,
        attachmentId: item?.attachmentId,
        kind: 'uploaded',
        status: 'uploaded',
        name,
        url,
        type,
        size: 0,
        sessionId: item?.sessionId || sessionId || fallbackSessionId || '',
        extractedText: '',
        markdown: item?.markdown || buildAttachmentMarkdown(name, url, true)
    };
}

async function uploadChatFile(file, uploadSessionId, password = '', onProgress = null, relativePath = '', signal = null) {
    const fd = new FormData();
    fd.append('file', file);
    if (password) fd.append('password', password);
    if (relativePath) fd.append('relativePath', relativePath);
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const abortErr = new Error('上传已取消');
            abortErr.name = 'AbortError';
            return reject(abortErr);
        }
        const xhr = new XMLHttpRequest();
        const onAbort = () => { try { xhr.abort(); } catch (_) {} };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
        xhr.open('POST', `${API_BASE}/upload?sessionId=${encodeURIComponent(uploadSessionId)}`);
        Object.entries(authHeaders()).forEach(([key, value]) => xhr.setRequestHeader(key, value));
        xhr.upload.onprogress = (event) => {
            if (event.lengthComputable && typeof onProgress === 'function') {
                onProgress((event.loaded / event.total) * 100);
            }
        };
        xhr.onload = () => {
            cleanup();
            let data = {};
            try {
                data = JSON.parse(xhr.responseText || '{}');
            } catch (e) {
                data = { error: xhr.responseText || 'Upload failed' };
            }
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve(data);
                return;
            }
            const err = new Error(data.error || `Upload failed (${xhr.status})`);
            err.data = data;
            reject(err);
        };
        xhr.onabort = () => {
            cleanup();
            const abortErr = new Error('上传已取消');
            abortErr.name = 'AbortError';
            reject(abortErr);
        };
        xhr.onerror = () => { cleanup(); reject(new Error('上传连接失败')); };
        xhr.send(fd);
    });
}

function requestAttachmentPassword(name) {
    return window.Pivot.legacy.showInputPrompt({
        title: '文档密码', message: '文档「' + name + '」已加密，请输入文档密码。', type: 'password',
        placeholder: '文档密码', autocomplete: 'off', trim: false
    });
}

async function uploadPendingAttachmentItem(item, uploadSessionId, signal = null) {
    const uploadOnce = async (password = '') => {
        const progress = createUploadProgress(item);
        try {
            return await uploadChatFile(item.file, uploadSessionId, password, percent => progress.update(percent), item.relativePath || '', signal);
        } finally {
            progress.close();
        }
    };

    let data;
    try {
        data = await uploadOnce('');
    } catch (uploadErr) {
        if (uploadErr.data?.passwordRequired) {
            const password = await requestAttachmentPassword(item.name);
            if (!password) return { aborted: true };
            data = await uploadOnce(password);
        } else {
            throw uploadErr;
        }
    }

    const uploadedItem = createUploadedAttachmentRecord(item, data, uploadSessionId);
    const extraItems = [];
    (data.visionAttachments || []).forEach(visionItem => {
        extraItems.push(createUploadedVisionAttachmentRecord(visionItem, data.sessionId || uploadSessionId, uploadSessionId));
    });
    return { uploadedItem, extraItems };
}

const pendingAttachmentUploads = new Map();

async function readRestoredAttachment(item, sessionId, signal) {
    const read = async password => {
        const response = await apiFetch(API_BASE + '/attachments/' + encodeURIComponent(item.attachmentId) + '/text', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, password }), signal
        });
        return { ok: response.ok, ...await response.json() };
    };
    let result = await read();
    if (result.passwordRequired) {
        const password = await requestAttachmentPassword(item.name);
        if (!password || signal?.aborted) return false;
        result = await read(password);
    }
    if (!result.ok) throw new Error(result.error || '无法读取同步附件。');
    item.extractedText = result.extractedText || '';
    item.restoreText = false;
    return true;
}

function sharedAttachmentUpload(item, sessionId, signal) {
    const live = pendingAttachments.find(attachment => attachment.id === item.id);
    if (live?.kind === 'uploaded') return Promise.resolve({ uploadedItem: live, extraItems: live.convertedImages || [] });
    if (!pendingAttachmentUploads.has(item.id)) {
        const upload = uploadPendingAttachmentItem(item, sessionId, signal).finally(() => pendingAttachmentUploads.delete(item.id));
        pendingAttachmentUploads.set(item.id, upload);
    }
    return pendingAttachmentUploads.get(item.id);
}

async function preparePendingAttachmentsForSend(uploadSessionId, { signal = null, items = pendingAttachments.slice(), documentApp = false } = {}) {
    const sessionId = String(uploadSessionId || '').trim();
    if (!sessionId) throw new Error('缺少会话 ID，请先创建或选择会话');

    const maxAttachments = getMaxPendingAttachments();
    let uploadedCount = 0;
    let skippedCount = 0;

    for (let index = 0; index < items.length; index += 1) {
        if (signal?.aborted) return { aborted: true, uploadedCount, skippedCount };
        if (String(currentSessionId || '') !== sessionId) {
            throw new Error('会话已切换，附件无法继续发送');
        }
        const item = items[index];
        if (item?.restoreText && !documentApp && !await readRestoredAttachment(item, sessionId, signal)) {
            return { aborted: true, uploadedCount, skippedCount };
        }
        if (!item || item.kind === 'uploaded' || !item.file) continue;

        const pending = pendingAttachments.find(attachment => attachment.id === item.id && attachment.kind === 'local');
        if (pending) { pending.status = 'uploading'; pending.errorMessage = ''; }
        item.status = 'uploading';
        item.errorMessage = '';
        renderAttachmentPreviews();

        let result;
        try {
            result = await sharedAttachmentUpload(item, sessionId, signal);
        } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) {
                item.status = 'local';
                if (pending) pending.status = 'local';
                renderAttachmentPreviews();
                return { aborted: true, uploadedCount, skippedCount };
            }
            item.status = 'error';
            item.errorMessage = err?.message || '上传失败';
            if (pending) Object.assign(pending, { status: item.status, errorMessage: item.errorMessage });
            renderAttachmentPreviews();
            throw new Error(`附件「${item.name || '未命名文件'}」上传失败：${err?.message || '请稍后重试'}`);
        }
        if (result.aborted || signal?.aborted || String(currentSessionId || '') !== sessionId) {
            item.status = 'local';
            if (pending) pending.status = 'local';
            renderAttachmentPreviews();
            return { aborted: true, uploadedCount, skippedCount };
        }

        result.uploadedItem.convertedImages = result.extraItems;
        items[index] = result.uploadedItem;
        const liveIndex = pendingAttachments.findIndex(attachment => attachment.id === item.id && attachment.kind === 'local');
        if (liveIndex !== -1) {
            revokeAttachmentPreview(pendingAttachments[liveIndex]);
            pendingAttachments[liveIndex] = result.uploadedItem;
        }
        uploadedCount += 1;

        if (!documentApp && result.extraItems.length > 0) {
            const existing = new Set(items.map(attachment => attachment.id));
            const newImages = result.extraItems.filter(attachment => !existing.has(attachment.id));
            const slotsLeft = Math.max(0, maxAttachments - items.length);
            const extras = newImages.slice(0, slotsLeft);
            skippedCount += newImages.length - extras.length;
            if (extras.length > 0) {
                if (liveIndex !== -1) {
                    pendingAttachments.splice(liveIndex + 1, 0, ...extras.slice(0, Math.max(0, maxAttachments - pendingAttachments.length)));
                }
                items.splice(index + 1, 0, ...extras);
                index += extras.length;
            }
        }

        syncPendingAttachmentsGlobal();
        renderAttachmentPreviews();
    }

    if (items.length > maxAttachments) {
        const overflow = items.splice(maxAttachments);
        skippedCount += overflow.length;
        syncPendingAttachmentsGlobal();
        renderAttachmentPreviews();
    }

    return { uploadedCount, skippedCount, items };
}

function removeSentAttachments(items) {
    const ids = new Set(items.map(item => item.id));
    const uploaded = new Set(items.filter(item => item.attachmentId).map(item => String(item.attachmentId)));
    pendingAttachments = pendingAttachments.filter(item => {
        if (!ids.has(item.id) && !uploaded.has(String(item.attachmentId))) return true;
        revokeAttachmentPreview(item);
        return false;
    });
    syncPendingAttachmentsGlobal();
    renderAttachmentPreviews();
}

function restoreDraftAttachments(items, sessionId) {
    pendingAttachments = pendingAttachments.filter(item => item.kind !== 'uploaded');
    const slots = Math.max(0, getMaxPendingAttachments() - pendingAttachments.length);
    for (const item of items.slice(0, slots)) {
        const record = createUploadedAttachmentRecord(null, item, sessionId);
        record.restoreText = !isChatImageAttachment(record) && !isChatVideoAttachment(record);
        pendingAttachments.push(record);
    }
    syncPendingAttachmentsGlobal();
    renderAttachmentPreviews();
}

function isChatImageAttachment(item = {}) {
    const type = String(item.type || '').toLowerCase();
    const nameOrUrl = String(item.name || item.url || '').split(/[?#]/)[0];
    return type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(nameOrUrl);
}

const CHAT_VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|m4v|avi)$/i;
const CHAT_VIDEO_MIMES = new Set([
    'video/mp4', 'video/x-matroska', 'video/matroska',
    'video/webm', 'video/quicktime', 'video/x-m4v',
    'video/x-msvideo', 'video/avi', 'video/msvideo'
]);

function isChatVideoAttachment(item = {}) {
    return CHAT_VIDEO_MIMES.has(String(item.type || '').toLowerCase())
        || CHAT_VIDEO_EXT_RE.test(String(item.name || item.url || '').split(/[?#]/)[0]);
}

function escapeAttachmentMarkdownLabel(value) {
    return String(value || '附件').replace(/\s+/g, ' ').replace(/[\\[\]]/g, '\\$&').trim() || '附件';
}

function buildAttachmentMarkdown(name, url, isImage) {
    const label = escapeAttachmentMarkdownLabel(name);
    return isImage ? `![${label}](${url})` : `[附件: ${label}](${url})`;
}

function getUploadSessionIdFromUrl(url = '') {
    const cleanUrl = String(url || '').split(/[?#]/)[0];
    let decoded = cleanUrl;
    try {
        decoded = decodeURIComponent(cleanUrl);
    } catch (e) {
        return '';
    }
    const parts = decoded.split('/');
    return parts[1] === 'uploads' ? parts[3] || '' : '';
}

function attachmentBelongsToSession(attachment, sessionId) {
    const expected = String(sessionId || '');
    if (!expected) return true;
    const explicitSession = String(attachment?.sessionId || '');
    if (explicitSession) return explicitSession === expected;
    const urlSession = getUploadSessionIdFromUrl(attachment?.url);
    return !urlSession || urlSession === expected;
}

function clearPendingAttachments(message = '') {
    if (pendingAttachments.length === 0) return;
    pendingAttachments.forEach(revokeAttachmentPreview);
    pendingAttachments = [];
    syncPendingAttachmentsGlobal();
    renderAttachmentPreviews?.();
    if (message) showToast(message, 'info');
}


function createUploadProgress(item) {
    const area = document.getElementById('attachment-preview');
    if (!area) return { update() {}, close() {} };
    let card = null;
    if (!isChatImageAttachment(item)) {
        area.classList.remove('hidden');
        card = document.createElement('div');
        card.className = 'upload-progress-card';
        PivotSafeHtml.setHtml(card, `
            <div class="upload-progress-ring"><span>0%</span></div>
            <div class="upload-progress-name">${escapeChatStatusHtml(item.name)}</div>
        `);
        area.prepend(card);
    }

    return {
        update(percent) {
            const clamped = Math.max(0, Math.min(100, Math.round(percent)));
            // 增删附件会重绘缩略图，按原附件标识寻找当前的进度环。
            const ring = card ? card.querySelector('.upload-progress-ring')
                : area.querySelector(`[data-image-upload="${pendingAttachments.findIndex(file => file.id === item.id)}"]`);
            if (!ring) return;
            ring.style.setProperty('--progress', clamped);
            if (!card) ring.setAttribute('aria-valuenow', clamped);
            const text = ring.querySelector('span');
            if (text) text.textContent = `${clamped}%`;
        },
        close() {
            card?.remove();
            if (pendingAttachments.length === 0) renderAttachmentPreviews();
        }
    };
}

async function queueChatAttachmentFiles(inputFiles, { emptyMessage = '没有支持的文件' } = {}) {
    const modelId = document.getElementById('model-selector').value;
    const model = (window.Pivot.legacy._cachedModels || []).find(m => String(m.id) === String(modelId));
    const hasVision = Number(model?.supports_vision || 0) === 1;

    const selectedFiles = Array.from(inputFiles || []).map(item => {
        if (item?.file) return { file: item.file, relativePath: String(item.relativePath || '') };
        return { file: item, relativePath: String(item?.webkitRelativePath || '') };
    }).filter(item => item.file);
    if (selectedFiles.length === 0) return { acceptedCount: 0 };
    const supportedExtension = /\.(png|jpe?g|gif|webp|bmp|pdf|txt|md|csv|html?|docx?|xlsx?|mp4|mkv|webm|mov|m4v|avi)$/i;
    const project = window.Pivot.moduleApi?.('chat.workspaceStatus')?.hasBinding?.();
    if (project) {
        for (const item of selectedFiles) {
            if (/\.log$/i.test(item.file.name) && item.file.size <= 32768) {
                item.file = new File([item.file], item.file.name + '.txt', { type: 'text/plain' });
                item.relativePath = '';
            }
        }
    }
    let files = selectedFiles.filter(item => supportedExtension.test(String(item.file.name || '')));
    const unsupportedCount = selectedFiles.length - files.length;
    const TOAST_WARN = 'warning';
    const TOAST_INFO = 'info';
    const TOAST_FAIL = 'error';
    if (files.length === 0) {
        showToast(emptyMessage, TOAST_WARN);
        return { acceptedCount: 0, unsupportedCount };
    }

    let hasVideo = pendingAttachments.some(isChatVideoAttachment);
    let videoWarning = '';
    files = files.filter(({ file }) => {
        if (!isChatVideoAttachment(file)) return true;
        if (hasVideo) videoWarning = '每轮对话最多添加一个视频。';
        else if (file.size > 20 * 1024 * 1024) videoWarning = '视频最大 20 MB，请压缩后上传。';
        else {
            hasVideo = true;
            return true;
        }
        return false;
    });
    if (videoWarning) showToast(videoWarning, TOAST_WARN);
    if (files.length === 0) return { acceptedCount: 0, unsupportedCount };

    let skippedImageCount = 0;
    const inputMenuApi = window.Pivot?.moduleApi?.('chat.inputMenu');
    const ocrAppAvailable = typeof inputMenuApi?.isStandaloneApplicationEnabled === 'function'
        ? inputMenuApi.isStandaloneApplicationEnabled('ocr') !== false
        : inputMenuApi?.isChatApplicationEnabled?.('ocr') !== false;
    if (!hasVision && !project) {
        const nonImageFiles = files.filter(item => !isChatImageAttachment(item.file));
        const imageCount = files.length - nonImageFiles.length;
        if (imageCount > 0 && !ocrAppAvailable) {
            skippedImageCount = imageCount;
            if (nonImageFiles.length === 0) {
                showToast('当前模型不支持图片视觉分析，无法添加图片附件 (请切换至视觉模型)', TOAST_WARN);
                return { acceptedCount: 0, rejected: true };
            }
            showToast(`当前模型仅支持文档解析，已跳过 ${skippedImageCount} 个图片文件`, TOAST_WARN);
            files = nonImageFiles;
        }
    }
    const maxAttachments = getMaxPendingAttachments();
    if (pendingAttachments.length >= maxAttachments) {
        showToast(`最多只能添加 ${maxAttachments} 个附件`, TOAST_FAIL);
        return { acceptedCount: 0, skippedCount: files.length };
    }
    const availableSlots = Math.max(0, maxAttachments - pendingAttachments.length);
    const acceptedFiles = files.slice(0, availableSlots);
    const skippedCount = files.length - acceptedFiles.length;
    acceptedFiles.forEach(item => {
        pendingAttachments.push(createLocalAttachment(item.file, currentSessionId || '', item.relativePath));
    });
    syncPendingAttachmentsGlobal();
    renderAttachmentPreviews();
    if (Number(model?.supports_video) !== 1 && acceptedFiles.some(({ file }) => isChatVideoAttachment(file))) {
        showToast('视频已加入待发送附件，请切换到支持视频的模型后发送。', TOAST_WARN);
    }
    if (!hasVision && acceptedFiles.some(({ file }) => isChatImageAttachment(file))) {
        showToast('图片已加入待发送附件，请切换到支持图片的模型后发送。', TOAST_INFO);
    }
    if (skippedCount > 0 || unsupportedCount > 0) {
        const details = [
            skippedCount ? '超出数量上限 ' + skippedCount + ' 个' : '',
            unsupportedCount ? '不支持的类型 ' + unsupportedCount + ' 个' : ''
        ].filter(Boolean).join('，');
        showToast('已添加 ' + acceptedFiles.length + ' 个附件，跳过' + details, TOAST_INFO);
    }
    return { acceptedCount: acceptedFiles.length, skippedCount, unsupportedCount };
}

async function handleChatAttachmentInput(e) {
    const emptyMessage = e.target.id === 'folder-input' ? '所选文件夹中没有支持的文件' : '所选文件类型不受支持';
    await queueChatAttachmentFiles(e.target.files, { emptyMessage });
    e.target.value = '';
}

function readDroppedDirectoryEntries(reader) {
    return new Promise((resolve, reject) => {
        const entries = [];
        const readBatch = () => reader.readEntries(batch => {
            if (!batch.length) return resolve(entries);
            entries.push(...batch);
            readBatch();
        }, reject);
        readBatch();
    });
}

async function collectDroppedEntryFiles(entry, parentPath = '') {
    if (!entry) return [];
    const relativePath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
    if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        return [{ file, relativePath }];
    }
    if (!entry.isDirectory) return [];
    const children = await readDroppedDirectoryEntries(entry.createReader());
    const nested = await Promise.all(children.map(child => collectDroppedEntryFiles(child, relativePath)));
    return nested.flat();
}

async function collectDroppedFiles(dataTransfer) {
    const entries = Array.from(dataTransfer?.items || [])
        .filter(item => item.kind === 'file')
        .map(item => item.webkitGetAsEntry?.())
        .filter(Boolean);
    if (entries.length) {
        const nested = await Promise.all(entries.map(entry => collectDroppedEntryFiles(entry)));
        return nested.flat();
    }
    return Array.from(dataTransfer?.files || []);
}

for (const id of ['file-input', 'folder-input']) {
    const input = document.getElementById(id);
    if (!input) continue;
    // 已运行的服务可能仍使用启动时加载的对话模板。
    input.accept = [...new Set([
        ...input.accept.split(','),
        '.html', '.htm', 'text/html',
        '.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi',
        'video/mp4', 'video/x-matroska', 'video/webm', 'video/quicktime', 'video/x-m4v', 'video/x-msvideo'
    ])].join(',');
    input.addEventListener('change', handleChatAttachmentInput);
}

const chatInputWrapper = document.querySelector('.input-wrapper');
let chatFileDragDepth = 0;
function hasDraggedFiles(event) {
    return Array.from(event.dataTransfer?.types || []).includes('Files');
}
chatInputWrapper?.addEventListener('dragenter', event => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    chatFileDragDepth += 1;
    chatInputWrapper.classList.add('is-file-dragover');
});
chatInputWrapper?.addEventListener('dragover', event => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
});
chatInputWrapper?.addEventListener('dragleave', event => {
    if (!hasDraggedFiles(event)) return;
    chatFileDragDepth = Math.max(0, chatFileDragDepth - 1);
    if (chatFileDragDepth === 0) chatInputWrapper.classList.remove('is-file-dragover');
});
chatInputWrapper?.addEventListener('drop', async event => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    chatFileDragDepth = 0;
    chatInputWrapper.classList.remove('is-file-dragover');
    try {
        const files = await collectDroppedFiles(event.dataTransfer);
        await queueChatAttachmentFiles(files, { emptyMessage: '拖入内容中没有支持的文件' });
    } catch (error) {
        const TOAST_FAIL = 'error';
        showToast(error?.message || '读取拖入文件失败', TOAST_FAIL);
    }
});
document.getElementById('user-input')?.addEventListener('paste', async event => {
    const rawFiles = Array.from(event.clipboardData?.files || []);
    if (!rawFiles.length && event.clipboardData?.items) {
        for (const item of Array.from(event.clipboardData.items)) {
            if (item.kind === 'file') {
                const file = item.getAsFile?.();
                if (file) rawFiles.push(file);
            }
        }
    }
    if (!rawFiles.length) return;
    const normalizedFiles = rawFiles.map((file, idx) => {
        const mime = String(file.type || '').toLowerCase();
        if (mime.startsWith('image/') && !/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(String(file.name || ''))) {
            const ext = mime.includes('jpeg') ? 'jpg' : (mime.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'png');
            try {
                return new File([file], `粘贴图片_${Date.now()}_${idx + 1}.${ext}`, { type: file.type, lastModified: file.lastModified });
            } catch (_) {
                return file;
            }
        }
        return file;
    });
    event.preventDefault();
    await queueChatAttachmentFiles(normalizedFiles, { emptyMessage: '剪贴板中没有支持的文件' });
});

function removeAttachment(index) {
    revokeAttachmentPreview(pendingAttachments[index]);
    pendingAttachments.splice(index, 1);
    syncPendingAttachmentsGlobal();
    renderAttachmentPreviews();
}

function retryPendingAttachment(index) {
    const item = pendingAttachments[index];
    if (item?.status !== 'error' || !item.file || window.Pivot.moduleApi('chat.generations')?.busy?.()) return false;
    return window.Pivot.legacy.sendMessage();
}

function isPresentationMaterialFile(item) {
    const cleanName = String(item?.name || item?.url || '').split(/[?#]/)[0];
    return /\.(pdf|docx?|xlsx?|xls|csv|md|markdown|txt)$/i.test(cleanName);
}

function deriveHandoffTitle(text = '', fallback = '') {
    const raw = String(text || '').trim();
    if (!raw) return String(fallback || '').trim().slice(0, 80);
    const lines = raw.split(/\r?\n/).map(line => line.replace(/^[#>*\-\d.\s]+/, '').trim()).filter(Boolean);
    const first = lines[0] || raw;
    return first.slice(0, 80);
}

async function resolveAttachmentFileForHandoff(item) {
    if (item?.file) return item.file;
    if (!item?.url) throw new Error('该附件暂无法读取原文件，请重新选择后再试。');
    const cleanUrl = String(item.url || '').trim();
    if (!/^\/uploads\//.test(cleanUrl)) throw new Error('仅支持带入当前系统已上传的附件文件。');
    const response = await apiFetch(cleanUrl);
    if (!response.ok) throw new Error(`读取附件失败（${response.status}），请重试。`);
    const blob = await response.blob();
    const safeName = String(item.name || 'attachment').split('/').pop() || 'attachment';
    return new File([blob], safeName, { type: (item.type && item.type !== 'image' ? item.type : '') || blob.type || 'application/octet-stream' });
}

async function handoffUrlAttachmentToApp({ url = '', name = '', type = '', appId = '' } = {}) {
    const targetApp = String(appId || '').trim().toLowerCase();
    if (!['ocr', 'pdf-tools'].includes(targetApp)) return false;
    const cleanUrl = String(url || '').trim();
    if (!/^\/uploads\//.test(cleanUrl)) {
        showToast('仅支持带入本会话已上传的附件文件', 'warning');
        return false;
    }
    try {
        const file = await resolveAttachmentFileForHandoff({ url: cleanUrl, name: name || '附件', type });
        const prompt = String(document.getElementById('user-input')?.value || '').trim();
        await window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
            app: targetApp,
            handoff: {
                files: [file],
                prompt,
                sourceSessionId: String(currentSessionId || '')
            }
        });
        return true;
    } catch (error) {
        showToast(error?.message || '带入历史附件失败，请重试', 'error');
        return false;
    }
}

async function handoffChatContentToApp(appId, options = {}) {
    const targetApp = String(appId || '').trim().toLowerCase();
    if (!['presentations', 'mindmaps', 'official-writing'].includes(targetApp)) return false;
    const text = String(options.text || '').trim();
    const inputPrompt = String(options.prompt ?? (document.getElementById('user-input')?.value || '')).trim();
    const title = String(options.title || '').trim() || deriveHandoffTitle(inputPrompt || text, '来自对话的材料');
    const files = [];
    if (targetApp === 'presentations' && options.includeAttachments !== false) {
        for (const item of pendingAttachments) {
            if (!item || item.status === 'uploading' || !isPresentationMaterialFile(item)) continue;
            try {
                files.push(await resolveAttachmentFileForHandoff(item));
            } catch (_) {
                // 单份附件读取失败时不阻断正文材料交接
            }
        }
    }
    if (!text && !inputPrompt && !files.length) {
        showToast('暂无可带入应用的内容或材料', 'warning');
        return false;
    }
    try {
        await window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
            app: targetApp,
            handoff: {
                title,
                text,
                prompt: inputPrompt,
                files,
                sourceSessionId: String(options.sourceSessionId || currentSessionId || '')
            }
        });
        return true;
    } catch (error) {
        showToast(error?.message || '打开应用失败，请重试', 'error');
        return false;
    }
}

window.Pivot.exposeModule('chat.attachments', {
    attachmentBelongsToSession,
    buildAttachmentMarkdown,
    clearPendingAttachments,
    getMaxPendingAttachments,
    getPendingAttachments: () => pendingAttachments,
    handoffChatContentToApp,
    handoffUrlAttachmentToApp,
    isChatImageAttachment,
    isChatVideoAttachment,
    queueChatAttachmentFiles,
    preparePendingAttachmentsForSend,
    removeSentAttachments,
    restoreDraftAttachments,
    removeAttachment,
    retryPendingAttachment,
    setMaxPendingAttachments,
    syncPendingAttachmentsGlobal
}, {
    attachmentBelongsToSession: 'attachmentBelongsToSession',
    clearPendingAttachments: 'clearPendingAttachments',
    getMaxPendingAttachments: 'getMaxPendingAttachments',
    handoffChatContentToApp: 'handoffChatContentToApp',
    handoffUrlAttachmentToApp: 'handoffUrlAttachmentToApp',
    isChatImageAttachment: 'isChatImageAttachment',
    isChatVideoAttachment: 'isChatVideoAttachment',
    queueChatAttachmentFiles: 'queueChatAttachmentFiles',
    preparePendingAttachmentsForSend: 'preparePendingAttachmentsForSend',
    removeAttachment: 'removeAttachment',
    setMaxPendingAttachments: 'setMaxPendingAttachments',
    syncPendingAttachmentsGlobal: 'syncPendingAttachmentsGlobal'
});
