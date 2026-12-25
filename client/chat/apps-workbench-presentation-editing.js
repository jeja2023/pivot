(function () {
    'use strict';
    const byId = name => document.getElementById('presentation-' + name);
    const formats = {
        image: '.png,.jpg,.jpeg,.webp,.gif', font: '.ttf,.otf,.woff,.woff2', media: '.mp3,.wav,.ogg,.aac,.m4a,.mp4,.webm,.mov',
        attachment: '.pptx,.pdf,.docx,.xlsx,.txt,.md,.json,.bas,.vba'
    };
    const mutation = /^(?:add-(?:text|shape|table|chart|diagram|slide)|move-slide-|delete-(?:element|slide)|duplicate-(?:element|slide)|paste-element|group-|ungroup-|align-|distribute-|table-|replace-image|layer-|upload-|insert-|assets-upload-|layout-select|transition-|import-data-chart|set-cover|ai-(?:rewrite|layout-variants|continue)|element-edit-data)/u;
    function create(state, { activeSlide, selectedElement, canMutateSlide, canEdit, editorTarget, recordHistory,
        renderEditor, setSaveState, toast, presenter, restoreHistory, select, requestJson, scheduleSave }) {
        let inlineEditor = null;
        function permits() {
            if (canMutateSlide()) return true;
            const approved = activeSlide()?.review?.status === 'approved';
            toast(approved ? '本页已批准，请先解除批准再编辑。' : '当前文稿暂不可编辑。', 'warning');
            return false;
        }
        function closeInlineEdit({ commit = true, rerender = true } = {}) {
            if (!inlineEditor) return false;
            const active = inlineEditor;
            inlineEditor = null;
            const { textarea, node, slideId, elementId, initialText, current } = active;
            textarea.remove();
            node?.classList?.remove('is-editing-text');
            if (!commit) {
                if (rerender && current()) renderEditor();
                return true;
            }
            const nextText = textarea.value;
            const slide = state.active?.content?.slides?.find(item => item.id === slideId);
            const element = slide?.elements?.find(item => item.id === elementId);
            if (!element || element.type !== 'text' || element.locked) return true;
            const changed = nextText !== initialText || element.content?.text !== nextText;
            if (changed && slide?.review?.status !== 'approved' && canEdit()) {
                element.content.text = nextText;
                const field = byId('element-text');
                if (field && state.selectedElementId === elementId) field.value = nextText;
                recordHistory();
            }
            if (rerender && current()) renderEditor();
            return true;
        }
        function updateHistory() {
            const locked = !canEdit() || activeSlide()?.review?.status === 'approved';
            byId('undo-btn')?.toggleAttribute('disabled', locked || state.historyIndex <= 0);
            byId('redo-btn')?.toggleAttribute('disabled', locked || state.historyIndex >= state.history.length - 1);
        }
        function controls() {
            const locked = !canEdit() || activeSlide()?.review?.status === 'approved';
            for (const control of byId('editor').querySelectorAll('button[id^="presentation-"],select[id^="presentation-"],input[type="file"]')) {
                if (mutation.test(control.id.slice('presentation-'.length))) control.disabled = locked;
            }
            for (const button of byId('editor').querySelectorAll('[data-presentation-asset-action],[data-presentation-layout-variant]')) button.disabled = locked;
            byId('copy-element-btn')?.toggleAttribute('disabled', locked);
            updateHistory();
        }
        function editableTarget() {
            const sameDocument = editorTarget(false);
            const id = activeSlide()?.id;
            return () => sameDocument() && activeSlide()?.id === id && canMutateSlide()
                && !byId('editor').matches('.hidden,.is-native-presentation,.is-delivered-preview')
                && !byId('editor').closest('.hidden,[inert],[aria-hidden="true"]');
        }
        function pick(kind) {
            if (!permits()) return;
            const input = byId('rich-asset-input');
            input.value = '';
            input.accept = formats[kind];
            input.dataset.kind = kind;
            input.click();
        }
        function checkFile(file, kind) {
            if (!formats[kind]?.split(',').includes(file.name.slice(file.name.lastIndexOf('.')).toLowerCase())) {
                throw new Error('文件格式不匹配，请选择 ' + formats[kind] + ' 文件。');
            }
            const type = kind === 'media' ? (/\.(?:mp4|webm|mov)$/iu.test(file.name) ? 'video' : 'audio') : kind;
            const limit = state.assetSizeLimits?.[type];
            if (!file.size) throw new Error('文件为空，请重新选择。');
            if (limit && file.size > limit) throw new Error('文件超过 ' + Number((limit / 1048576).toFixed(2)) + ' MB，请压缩后重试。');
        }
        async function upload(input) {
            const file = input.files?.[0], kind = input.dataset.kind;
            input.value = '';
            if (!file || !permits()) return;
            checkFile(file, kind);
            await presenter().uploadRichAsset(file, state, { kind, current: editableTarget(), setSaveState, recordHistory, renderEditor, toast });
        }
        async function uploadImage(file, replacing = false) {
            if (!file || !permits()) return;
            checkFile(file, 'image');
            const target = editableTarget(), original = replacing && selectedElement();
            if (replacing && (!original || original.locked || original.type !== 'image')) throw new Error('请先选择可编辑的图片。');
            const form = new FormData();
            form.append('file', file);
            const status = replacing ? '正在替换图片…' : '正在上传图片…';
            setSaveState(status, 'saving');
            try {
                const { asset } = await requestJson('/api/apps/presentations/assets', { method: 'POST', body: form });
                const element = replacing && activeSlide()?.elements.find(item => item.id === original.id);
                if (!target() || replacing && (!element || element.locked || element.type !== 'image' || element.assetRef !== original.assetRef)) {
                    toast('目标页面或图片已变化，未插入图片。可从素材库重新选择。', 'warning');
                    return;
                }
                if (replacing) {
                    Object.assign(element, { assetRef: asset.ref, intrinsicWidth: Number(asset.pixelWidth || 0),
                        intrinsicHeight: Number(asset.pixelHeight || 0), alt: asset.filename || element.alt });
                    recordHistory();
                    renderEditor();
                } else {
                    presenter().insertAssetFromLibrary({ ...asset, assetType: 'image' }, state, { recordHistory, renderEditor });
                }
                toast(replacing ? '图片已替换。' : '图片已插入。');
            } finally {
                if (byId('save-state')?.textContent === status) setSaveState(state.dirty ? '待保存' : '已保存', state.dirty ? 'dirty' : 'saved');
            }
        }
        function editText(id) {
            if (!id || !permits()) return;
            if (inlineEditor?.elementId === id && inlineEditor.slideId === activeSlide()?.id) {
                inlineEditor.textarea.focus();
                return;
            }
            closeInlineEdit({ commit: true, rerender: false });
            const slide = activeSlide();
            const target = slide?.elements.find(item => item.id === id);
            if (target?.type !== 'text' || target.locked) return;
            if (state.selectedElementId !== id) select(id);
            const stage = byId('stage');
            const node = stage && [...stage.querySelectorAll('[data-presentation-element-id]')].find(item => item.dataset.presentationElementId === id);
            if (!node) {
                const field = byId('element-text');
                field?.focus();
                field?.select();
                return;
            }
            const zoom = state.zoom || 1;
            const computed = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
            // 直接沿用元素原始渲染字号，避免点击编辑时字号跳变或缩小。
            const fontSizePx = `${Number(target.style?.fontSize || 18) * zoom}px`;
            const textarea = document.createElement('textarea');
            textarea.className = 'presentation-inline-text-editor';
            textarea.setAttribute('aria-label', '画布内编辑文字');
            textarea.value = target.content?.text || '';
            textarea.style.fontFamily = node.style.fontFamily || target.style?.fontFamily || 'Microsoft YaHei';
            textarea.style.fontSize = fontSizePx;
            textarea.style.fontWeight = node.style.fontWeight || String(target.style?.fontWeight || 400);
            textarea.style.fontStyle = target.style?.italic ? 'italic' : 'normal';
            textarea.style.textDecoration = target.style?.underline ? 'underline' : 'none';
            textarea.style.color = target.style?.color || (computed?.color && computed.color !== 'rgba(0, 0, 0, 0)' ? computed.color : 'var(--text-main)');
            textarea.style.textAlign = node.style.textAlign || target.style?.align || 'left';
            textarea.style.lineHeight = node.style.lineHeight || String(target.style?.lineHeight || 1.35);
            textarea.style.padding = node.style.padding || `${Number(target.style?.padding || 0) * zoom}px`;
            const current = editableTarget();
            let composing = false;
            textarea.addEventListener('pointerdown', event => event.stopPropagation());
            textarea.addEventListener('click', event => event.stopPropagation());
            textarea.addEventListener('dblclick', event => event.stopPropagation());
            textarea.addEventListener('compositionstart', () => { composing = true; });
            textarea.addEventListener('compositionend', () => {
                composing = false;
                if (target.content) {
                    target.content.text = textarea.value;
                    const field = byId('element-text');
                    if (field && state.selectedElementId === id) field.value = textarea.value;
                    scheduleSave?.();
                }
            });
            textarea.addEventListener('input', () => {
                target.content.text = textarea.value;
                const field = byId('element-text');
                if (field && state.selectedElementId === id) field.value = textarea.value;
                if (!composing) scheduleSave?.();
            });
            textarea.addEventListener('keydown', event => {
                event.stopPropagation();
                if (composing || event.isComposing) return;
                if (event.key === 'Escape' || ((event.ctrlKey || event.metaKey) && event.key === 'Enter')) {
                    event.preventDefault();
                    closeInlineEdit({ commit: true });
                }
            });
            textarea.addEventListener('blur', () => {
                if (composing) return;
                const hadEditor = Boolean(inlineEditor);
                closeInlineEdit({ commit: true, rerender: false });
                // 延迟重绘舞台，避免失焦触发 DOM 重建而吞掉用户对其他画布元素的点击。
                if (hadEditor && current()) {
                    const timer = (typeof window !== 'undefined' && window.setTimeout) || setTimeout;
                    timer(() => { if (state.active) renderEditor(); }, 0);
                }
            });
            inlineEditor = { textarea, node, slideId: slide.id, elementId: id, initialText: target.content?.text || '', current };
            node.classList.add('is-editing-text');
            node.appendChild(textarea);
            textarea.focus();
            textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        }
        function formatObjectLabel(item, index, names) {
            const typeName = names[item.type] || '对象';
            const raw = String(item.content?.text || item.title || item.alt || item.filename || '').replace(/\s+/g, ' ').trim();
            const short = raw.length > 14 ? raw.slice(0, 14) + '…' : raw;
            const label = `${index + 1}. ${typeName}${short ? ' · ' + short : ''}${item.locked ? '（锁定）' : ''}`;
            const full = `${index + 1}. ${typeName}${raw ? ' · ' + raw : ''}${item.locked ? '（锁定）' : ''}`;
            return { label, full };
        }
        function objects() {
            const picker = byId('object-select');
            if (!picker) return;
            const names = { text: '文本', shape: '形状', image: '图片', chart: '图表', table: '表格', diagram: '图示', media: '音视频', attachment: '附件' };
            const items = (activeSlide()?.elements || []).filter(item => item.visible && !item.id.startsWith('pivotTemplate_'));
            picker.replaceChildren(new Option('选择画布对象', ''), ...items.map((item, index) => {
                const { label, full } = formatObjectLabel(item, index, names);
                const opt = new Option(label, item.id);
                opt.title = full;
                return opt;
            }));
            picker.value = state.selectedElementId || '';
            const selectedOption = picker.selectedOptions?.[0];
            picker.title = selectedOption?.title || selectedOption?.textContent || '选择画布对象';
            picker.onchange = () => {
                closeInlineEdit({ commit: true, rerender: false });
                select(picker.value);
            };
            for (const control of byId('properties-panel').querySelectorAll('[id^="presentation-table-"]')) {
                control.hidden = selectedElement()?.type !== 'table';
            }
        }
        function bind(view) {
            let lastClick = null;
            let pointerDownMeta = null;
            view.addEventListener('pointerdown', event => {
                if (event.target.closest('.presentation-inline-text-editor')) {
                    pointerDownMeta = null;
                    return;
                }
                const target = event.target.closest('[data-presentation-element-id]');
                const id = target?.dataset.presentationElementId;
                pointerDownMeta = id ? {
                    id,
                    wasSelected: state.selectedElementId === id && (state.selectedElementIds || []).length <= 1,
                    x: event.clientX,
                    y: event.clientY,
                    slide: activeSlide()?.id
                } : null;
            }, true);
            view.addEventListener('click', event => {
                if (event.target.closest('.presentation-inline-text-editor')) return;
                const target = event.target.closest('[data-presentation-element-id]');
                const id = target?.dataset.presentationElementId;
                const meta = pointerDownMeta;
                pointerDownMeta = null;
                if (id && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
                    const isDoubleClick = lastClick?.id === id && lastClick.slide === activeSlide()?.id && lastClick.current()
                        && event.timeStamp - lastClick.time < 520 && Math.hypot(event.clientX - lastClick.x, event.clientY - lastClick.y) < 6;
                    const isClickSelectedText = meta?.id === id && meta.wasSelected && meta.slide === activeSlide()?.id
                        && Math.hypot(event.clientX - meta.x, event.clientY - meta.y) < 5;
                    const element = activeSlide()?.elements.find(item => item.id === id);
                    if ((isDoubleClick || isClickSelectedText) && element?.type === 'text' && !element.locked) {
                        lastClick = null;
                        event.stopImmediatePropagation();
                        editText(id);
                        return;
                    }
                }
                lastClick = id && { id, current: editorTarget(), slide: activeSlide()?.id, time: event.timeStamp, x: event.clientX, y: event.clientY };
            }, true);
            view.addEventListener('keydown', event => {
                if (event.isComposing || event.defaultPrevented || !state.active || !canMutateSlide()
                    || !event.target.closest('#presentation-editor') || event.target.closest('input,textarea,select,[contenteditable="true"],dialog,.modal-overlay,#presentation-native-modal')) return;
                const key = event.key.toLowerCase();
                if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y'].includes(key)) {
                    event.preventDefault();
                    restoreHistory(state.historyIndex + (key === 'y' || event.shiftKey ? 1 : -1));
                }
            });
        }
        return { bind, pick, permits, editableTarget, controls, updateHistory, upload, uploadImage, objects,
            editText, closeInlineEdit, inlineElementId: () => inlineEditor?.elementId || '',
            blocked: button => Boolean(button && (mutation.test(button.id.slice('presentation-'.length)) || button.dataset.presentationAssetAction || button.dataset.presentationLayoutVariant) && !permits()) };
    }
    window.Pivot.exposeModule('apps.presentations.editing', { create });
})();
