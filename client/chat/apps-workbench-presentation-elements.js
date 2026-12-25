(function () {
    'use strict';

    /**
     * 演示文稿元素多选、剪贴板、编组、对齐与表格结构操作子模块。
     */
    const deepClone = value => JSON.parse(JSON.stringify(value));

    function createElementOps(state, { activeSlide, selectedElement, recordHistory, renderEditor, renderStage, renderProperties, toast }) {
        function selectedElements() {
            const slide = activeSlide(), primary = state.selectedElementId;
            if (!slide || !primary) return [];
            const ids = state.selectedElementIds?.includes(primary) ? state.selectedElementIds : [primary];
            return slide.elements.filter(element => ids.includes(element.id));
        }
        function selectPresentationElement(id, { additive = false } = {}) {
            const current = new Set(selectedElements().map(element => element.id));
            if (additive) current.has(id) ? current.delete(id) : current.add(id);
            else { current.clear(); current.add(id); }
            state.selectedElementIds = [...current];
            state.selectedElementId = state.selectedElementIds.at(-1) || '';
            renderStage();
            renderProperties();
        }
        function copySelectedElements() {
            const elements = selectedElements();
            if (!elements.length) { toast('请先选择要复制的元素。', 'warning'); return; }
            state.elementClipboard = deepClone(elements);
            toast('已复制 ' + elements.length + ' 个元素。');
        }
        function pasteSelectedElements() {
            const slide = activeSlide();
            const copied = state.elementClipboard;
            if (!slide || !Array.isArray(copied) || !copied.length) { toast('剪贴板中没有可粘贴的元素。', 'warning'); return; }
            const created = copied.map((element, index) => ({
                ...deepClone(element),
                id: element.id + '_copy_' + Date.now() + '_' + index,
                x: Math.min(state.active.content.width - element.width, Math.max(0, Number(element.x || 0) + 24)),
                y: Math.min(state.active.content.height - element.height, Math.max(0, Number(element.y || 0) + 24)),
                groupId: ''
            }));
            slide.elements.push(...created);
            state.selectedElementIds = created.map(element => element.id);
            state.selectedElementId = state.selectedElementIds.at(-1) || '';
            recordHistory();
            renderEditor();
            toast('已粘贴 ' + created.length + ' 个元素。');
        }
        function groupSelectedElements() {
            const elements = selectedElements().filter(element => !element.locked);
            if (elements.length < 2) { toast('请至少选择两个未锁定元素后再组合。', 'warning'); return; }
            const groupId = 'group_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
            elements.forEach(element => { element.groupId = groupId; });
            recordHistory();
            renderEditor();
            toast('已组合所选元素。');
        }
        function ungroupSelectedElements() {
            const elements = selectedElements().filter(element => element.groupId && !element.locked);
            if (!elements.length) { toast('请选择已组合的元素。', 'warning'); return; }
            const groupIds = new Set(elements.map(element => element.groupId));
            activeSlide().elements.forEach(element => {
                if (groupIds.has(element.groupId) && !element.locked) element.groupId = '';
            });
            recordHistory();
            renderEditor();
            toast('已取消组合。');
        }
        function alignSelectedElements(mode) {
            const elements = selectedElements().filter(element => !element.locked);
            if (elements.length < 2) { toast('请至少选择两个未锁定元素后再对齐。', 'warning'); return; }
            const left = Math.min(...elements.map(element => element.x));
            const right = Math.max(...elements.map(element => element.x + element.width));
            if (mode === 'left') elements.forEach(element => { element.x = left; });
            if (mode === 'center') elements.forEach(element => { element.x = Math.round((left + right - element.width) / 2); });
            if (mode === 'distribute') {
                const ordered = [...elements].sort((a, b) => a.x - b.x);
                const occupied = ordered.reduce((sum, element) => sum + element.width, 0);
                const gap = ordered.length > 1 ? Math.max(0, (right - left - occupied) / (ordered.length - 1)) : 0;
                let cursor = left;
                ordered.forEach(element => { element.x = Math.round(cursor); cursor += element.width + gap; });
            }
            recordHistory();
            renderEditor();
        }
        function adjustTableStructure(action) {
            const element = selectedElement();
            if (!element || element.type !== 'table' || element.locked) { toast('请先选择可编辑的表格。', 'warning'); return; }
            const columns = Array.isArray(element.columns) ? element.columns : [];
            const rows = Array.isArray(element.rows) ? element.rows : [];
            if (action === 'add-row' && rows.length < 100) rows.push(columns.map(() => ''));
            if (action === 'remove-row' && rows.length) rows.pop();
            if (action === 'add-column' && columns.length < 20) { columns.push('字段 ' + (columns.length + 1)); rows.forEach(row => row.push('')); }
            if (action === 'remove-column' && columns.length > 1) { columns.pop(); rows.forEach(row => row.pop()); }
            element.columns = columns;
            element.rows = rows;
            recordHistory();
            renderEditor();
        }
        function changeLayer(delta) {
            const element = selectedElement();
            if (!element) return;
            if (element.locked) { toast('该元素由组织品牌模板锁定，不能调整层级。', 'warning'); return; }
            element.zIndex = Math.max(-1000, Math.min(1000, Number(element.zIndex || 0) + delta));
            recordHistory();
            renderEditor();
        }
        function updateElementFromForm(byId) {
            const element = selectedElement(); if (!element) return;
            if (element.locked) { toast('该元素由组织品牌模板锁定，不能编辑。', 'warning'); return; }
            ['x', 'y', 'width', 'height', 'rotation'].forEach(key => {
                const raw = String(byId(`presentation-element-${key}`)?.value ?? '').trim();
                if (!raw) return;
                const value = Number(raw);
                if (!Number.isFinite(value)) return;
                element[key] = (key === 'width' || key === 'height') ? Math.max(8, Math.round(value)) : Math.round(value);
            });
            const animationType = byId('presentation-element-animation')?.value || element.animation?.type || 'none';
            const animationDuration = Number(byId('presentation-element-animation-duration')?.value);
            element.animation = { type: animationType, durationMs: animationType === 'none' ? 0 : (Number.isFinite(animationDuration) ? animationDuration : 500), delayMs: 0, direction: '' };
            if (element.type === 'text') {
                element.content.text = byId('presentation-element-text')?.value || '';
                element.style.fontSize = Number(byId('presentation-element-font-size')?.value) || element.style.fontSize;
                element.style.color = byId('presentation-element-color')?.value || element.style.color;
                element.style.align = byId('presentation-element-align')?.value || element.style.align;
                element.style.fontWeight = Number(byId('presentation-element-weight')?.value) || element.style.fontWeight;
            }
            if (element.type === 'shape') {
                window.Pivot.moduleApi('apps.presentations.studio')?.applyShapeProperties(element);
                element.style.fill = byId('presentation-shape-fill')?.value || element.style.fill;
                element.style.stroke = byId('presentation-shape-stroke')?.value || element.style.stroke;
                element.style.strokeWidth = Number(byId('presentation-shape-stroke-width')?.value) || 0;
                const rawShapeOpacity = String(byId('presentation-shape-opacity')?.value ?? '').trim();
                if (rawShapeOpacity !== '') {
                    const parsed = Number(rawShapeOpacity);
                    if (Number.isFinite(parsed)) element.style.opacity = Math.max(0, Math.min(1, parsed));
                }
            }
            if (element.type === 'image') {
                element.fit = byId('presentation-image-fit')?.value || element.fit;
                const rawImgOpacity = String(byId('presentation-image-opacity')?.value ?? '').trim();
                if (rawImgOpacity !== '') {
                    const parsed = Number(rawImgOpacity);
                    if (Number.isFinite(parsed)) element.opacity = Math.max(0, Math.min(1, parsed));
                }
                const rawCropX = Number(byId('presentation-image-crop-x')?.value);
                const rawCropY = Number(byId('presentation-image-crop-y')?.value);
                element.cropX = Math.max(0, Math.min(100, Number.isFinite(rawCropX) ? rawCropX : 50));
                element.cropY = Math.max(0, Math.min(100, Number.isFinite(rawCropY) ? rawCropY : 50));
            }
            if (element.type === 'diagram') {
                const ok = window.Pivot.moduleApi('apps.presentations.studio')?.applyDiagramProperties(element, toast);
                if (ok === false) return;
            }
            recordHistory(); renderEditor();
        }
        return {
            selectedElements,
            selectPresentationElement,
            copySelectedElements,
            pasteSelectedElements,
            groupSelectedElements,
            ungroupSelectedElements,
            alignSelectedElements,
            adjustTableStructure,
            changeLayer,
            updateElementFromForm
        };
    }

    window.Pivot?.exposeModule?.('apps.presentations.elementOps', { createElementOps });
})();
