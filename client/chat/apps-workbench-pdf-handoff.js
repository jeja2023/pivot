(function () {
    const legacy = window.Pivot?.legacy;
    if (!legacy || legacy.PivotPdfHandoff?.ready) return;

    function esc(value) {
        return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    }

    function resolveFiles(state) {
        const inputFiles = Array.from(document.getElementById('pdf-files-input')?.files || []);
        return inputFiles.length ? inputFiles : Array.from(state?.handoffFiles || []);
    }

    async function returnToChat(state) {
        return await window.Pivot?.moduleApi?.('apps.handoff')?.returnToChatSession?.(state?.handoffSessionId || '') || false;
    }

    function renderBanner(message, state, { showReturn = false } = {}) {
        const form = document.getElementById('pdf-tools-form');
        if (!form) return;
        let banner = document.getElementById('pdf-handoff-banner');
        if (!banner) {
            banner = document.createElement('div');
            banner.id = 'pdf-handoff-banner';
            banner.className = 'doc-tool-handoff-banner';
            banner.setAttribute('role', 'status');
            form.prepend(banner);
        }
        if (typeof banner.replaceChildren === 'function') {
            const textNode = document.createElement('span');
            textNode.className = 'doc-tool-handoff-text';
            textNode.textContent = message;
            const nodes = [textNode];
            if (showReturn) {
                const returnBtn = document.createElement('button');
                returnBtn.id = 'pdf-handoff-return-btn';
                returnBtn.type = 'button';
                returnBtn.className = 'btn-secondary btn-xs doc-tool-handoff-return-btn';
                returnBtn.textContent = '返回原对话';
                returnBtn.addEventListener('click', () => { void returnToChat(state); });
                nodes.push(returnBtn);
            }
            banner.replaceChildren(...nodes);
        } else {
            banner.textContent = message;
        }
        banner.classList.remove('hidden');
    }

    function clear(state, { keepReturn = false } = {}) {
        if (state) state.handoffFiles = [];
        if (keepReturn && state?.handoffSessionId) {
            renderBanner('PDF 任务已创建，处理完成后可点击结果卡片上的「带回对话」继续讨论，或随时返回原对话。', state, { showReturn: true });
            return;
        }
        if (state) state.handoffSessionId = '';
        const banner = document.getElementById('pdf-handoff-banner');
        if (banner) {
            banner.textContent = '';
            banner.classList.add('hidden');
        }
    }

    function apply(handoff = {}, context = {}) {
        const files = Array.from(handoff?.files || []).filter(Boolean);
        if (!files.length) return false;
        if (context.state) {
            context.state.handoffFiles = files;
            context.state.handoffSessionId = String(handoff?.sourceSessionId || '').trim();
        }
        const input = document.getElementById('pdf-files-input');
        if (input && typeof globalThis.DataTransfer === 'function') {
            try {
                const transfer = new globalThis.DataTransfer();
                files.forEach(file => transfer.items.add(file));
                input.files = transfer.files;
            } catch (_) {}
        }
        const opSelect = document.getElementById('pdf-operation-select');
        if (opSelect) {
            const allImages = files.every(file =>
                String(file.type || '').toLowerCase().startsWith('image/')
                || /\.(png|jpe?g|webp|bmp|gif)$/i.test(String(file.name || ''))
            );
            const ops = typeof context.operations === 'function' ? (context.operations() || {}) : {};
            if (allImages && ops.images_to_pdf?.available !== false) {
                opSelect.value = 'images_to_pdf';
            } else if (files.length === 1 && opSelect.value === 'merge') {
                if (ops.searchable_pdf?.available !== false) opSelect.value = 'searchable_pdf';
                else if (ops.extract_text?.available !== false) opSelect.value = 'extract_text';
            } else if (files.length >= 2 && ops.merge?.available !== false) {
                opSelect.value = 'merge';
            }
            if (typeof context.syncOperationOptions === 'function') context.syncOperationOptions();
        }
        const names = files.map(file => file.name || '文件').slice(0, 3).join('、');
        const promptHint = String(handoff?.prompt || '').trim();
        const message = `已带入来自对话的 ${files.length} 份文件（${names}${files.length > 3 ? ' 等' : ''}），确认操作与参数后点击「创建任务」开始处理。${promptHint ? ` 原要求：${promptHint.slice(0, 80)}` : ''}`;
        renderBanner(message, context.state, { showReturn: Boolean(context.state?.handoffSessionId) });
        document.getElementById('pdf-submit-btn')?.focus?.();
        return true;
    }

    function chatButton(output, name) {
        if (!output?.id) return '';
        return `<button class="btn-secondary pdf-output-dispatch-btn" type="button" data-pdf-output-chat="${esc(output.id)}" data-output-name="${esc(name || '')}" title="将处理结果带回原对话"><span>带回对话</span></button>`;
    }

    async function sendOutputToChat(outputId, filename, state, api = '/api/apps/pdf-tools', toast = () => {}) {
        if (!outputId) return false;
        const response = await apiFetch(`${api}/outputs/${encodeURIComponent(outputId)}/download`);
        if (!response.ok) {
            const data = await response.clone().json().catch(() => ({}));
            throw new Error(data?.error || `获取结果文件失败（${response.status}）`);
        }
        const safeName = String(filename || `pdf-output-${outputId}`).trim();
        const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
        const isTextOutput = /\.(txt|md|markdown)$/i.test(safeName) || contentType.startsWith('text/plain') || contentType.startsWith('text/markdown');
        await returnToChat(state);
        if (isTextOutput) {
            const text = String(await response.text()).trim();
            const input = document.getElementById('user-input');
            if (input && text) {
                const prefix = input.value && !input.value.endsWith('\n') ? '\n\n' : '';
                input.value = `${String(input.value || '')}${prefix}【来自 PDF 工具：${safeName}】\n${text}`;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.focus();
                toast(`已将「${safeName}」文本带回对话输入框`, 'success');
                return true;
            }
        }
        const blob = await response.blob();
        const FileCtor = globalThis.File;
        const file = typeof FileCtor === 'function'
            ? new FileCtor([blob], safeName, { type: blob.type || contentType || 'application/octet-stream' })
            : Object.assign(blob, { name: safeName });
        const result = await window.Pivot?.moduleApi?.('chat.attachments')?.queueChatAttachmentFiles?.([file]);
        if (result?.acceptedCount > 0) {
            toast(`已将处理结果「${safeName}」带回原对话待发区`, 'success');
            return true;
        }
        toast(`已返回对话；「${safeName}」格式暂不支持作为聊天附件，可在 PDF 工具中直接下载`, 'warning');
        return false;
    }

    legacy.PivotPdfHandoff = { ready: true, apply, chatButton, clear, resolveFiles, returnToChat, sendOutputToChat };
})();
