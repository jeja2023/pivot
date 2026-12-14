(function () {
    'use strict';
    const byId = name => document.getElementById('presentation-' + name);
    const formats = {
        image: '.png,.jpg,.jpeg,.webp,.gif', font: '.ttf,.otf,.woff,.woff2', media: '.mp3,.wav,.ogg,.aac,.m4a,.mp4,.webm,.mov',
        attachment: '.pptx,.pdf,.docx,.xlsx,.txt,.md,.json,.bas,.vba'
    };
    const mutation = /^(?:add-(?:text|shape|table|chart|diagram|slide)|move-slide-|delete-(?:element|slide)|duplicate-(?:element|slide)|paste-element|group-|ungroup-|align-|distribute-|table-|replace-image|layer-|upload-|insert-|assets-upload-|layout-select|transition-|import-data-chart|set-cover|ai-(?:rewrite|layout-variants|continue)|element-edit-data)/u;
    function create(state, { activeSlide, selectedElement, canMutateSlide, canEdit, editorTarget, recordHistory,
        renderEditor, setSaveState, toast, presenter, restoreHistory, select, switchPanel, requestJson }) {
        function permits() {
            if (canMutateSlide()) return true;
            const approved = activeSlide()?.review?.status === 'approved';
            toast(approved ? '本页已批准，请先解除批准再编辑。' : '当前文稿暂不可编辑。', 'warning');
            return false;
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
            const target = activeSlide()?.elements.find(item => item.id === id);
            if (target?.type !== 'text' || target.locked) return;
            if (byId('toggle-inspector-btn')?.getAttribute('aria-expanded') === 'false') byId('toggle-inspector-btn').click();
            switchPanel('properties');
            select(id);
            const field = byId('element-text');
            field?.focus();
            field?.select();
        }
        function objects() {
            const picker = byId('object-select');
            if (!picker) return;
            const names = { text: '文本', shape: '形状', image: '图片', chart: '图表', table: '表格', diagram: '图示', media: '音视频', attachment: '附件' };
            const items = (activeSlide()?.elements || []).filter(item => item.visible && !item.id.startsWith('pivotTemplate_'));
            picker.replaceChildren(new Option('选择画布对象', ''), ...items.map((item, index) => new Option(
                (index + 1) + ' · ' + (names[item.type] || '对象') + ' ' + (item.content?.text || item.title || item.alt || item.filename || '').slice(0, 32) + (item.locked ? '（锁定）' : ''), item.id)));
            picker.value = state.selectedElementId || '';
            picker.onchange = () => select(picker.value);
            for (const control of byId('properties-panel').querySelectorAll('[id^="presentation-table-"]')) {
                control.hidden = selectedElement()?.type !== 'table';
            }
        }
        function bind(view) {
            let lastClick = null;
            view.addEventListener('click', event => {
                const target = event.target.closest('[data-presentation-element-id]');
                const id = target?.dataset.presentationElementId;
                if (id && lastClick?.id === id && lastClick.slide === activeSlide()?.id && lastClick.current()
                    && event.timeStamp - lastClick.time < 520 && Math.hypot(event.clientX - lastClick.x, event.clientY - lastClick.y) < 6) {
                    lastClick = null;
                    event.stopImmediatePropagation();
                    editText(id);
                    return;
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
            blocked: button => Boolean(button && (mutation.test(button.id.slice('presentation-'.length)) || button.dataset.presentationAssetAction || button.dataset.presentationLayoutVariant) && !permits()) };
    }
    window.Pivot.exposeModule('apps.presentations.editing', { create });
})();
