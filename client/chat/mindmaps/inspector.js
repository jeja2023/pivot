(function () {
    'use strict';
    const $ = id => document.getElementById(id);
    const schema = window.Pivot.moduleApi('mindmaps.document');
    const input = name => $('mindmap-node-' + name);
    function values() {
        return {
            text: input('text').value,
            note: input('note').value,
            hyperlink: input('link').value,
            fontStyle: input('italic').checked ? 'italic' : 'normal',
            fontWeight: input('bold').checked ? 'bold' : 'normal',
            fontFamily: input('font').value, fontSize: Number(input('size').value),
            textAlign: input('align').value, textDecoration: input('decoration').value,
            color: input('color').value, shape: input('shape').value,
            fillColor: $('mindmap-fill-check').checked ? input('fill').value : null,
            borderColor: input('border').value, borderDasharray: input('dash').value,
            borderWidth: $('mindmap-border-check').checked ? Number(input('border-width').value) || 1 : 0,
            lineColor: input('line').value, lineWidth: Number(input('line-width').value),
            paddingX: Number(input('padding-x').value), paddingY: Number(input('padding-y').value)
        };
    }
    function create({ state, canEdit, fail, status }) {
        let baseline;
        let nodeId;
        let composing = false;
        const panel = $('xmind-pane-style');
        function reset(id) {
            nodeId = id;
            baseline = id ? values() : null;
            composing = false;
        }
        function changes() {
            if (!nodeId || nodeId !== state.editor?.selection() || !canEdit()) return {};
            return Object.fromEntries(Object.entries(values()).filter(([field, value]) => value !== baseline[field]));
        }
        function pending() { return Object.keys(changes()).length > 0; }
        function apply() {
            if (composing) throw new Error('请先完成输入法选字，再保存导图。');
            const patch = changes();
            if (!Object.keys(patch).length) return;
            state.editor.apply(patch);
            baseline = values();
            if (patch.text !== undefined) $('mindmap-selection').textContent = patch.text.trim();
            if (patch.fillColor === null) {
                const palette = schema.palette(state.document);
                input('fill').value = nodeId === state.document.tree.id ? palette.root : palette.background;
            }
        }
        function commit() {
            if (!composing) {
                try { apply(); } catch (error) { fail(error); }
            }
        }
        panel.addEventListener('compositionstart', () => { composing = true; });
        panel.addEventListener('compositionend', () => { composing = false; });
        panel.addEventListener('input', () => { if (pending()) status('节点属性有未保存修改'); });
        panel.addEventListener('change', event => {
            const el = event.target;
            if (el === input('fill')) $('mindmap-fill-check').checked = true;
            if (el === input('border') || el === input('dash')) $('mindmap-border-check').checked = true;
            if (el === input('border-width')) $('mindmap-border-check').checked = Number(el.value) > 0;
            if (el === $('mindmap-border-check') && el.checked && Number(input('border-width').value) <= 0) input('border-width').value = 1;
            commit();
        });
        input('text').addEventListener('keydown', event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault(); commit();
            }
        });
        for (const name of ['bold', 'italic', 'strike']) {
            const button = $('xmind-btn-' + name);
            button.addEventListener('click', () => {
                if (!canEdit()) return;
                const field = input(name === 'strike' ? 'decoration' : name);
                if (name === 'strike') field.value = field.value === 'line-through' ? 'none' : 'line-through';
                else field.checked = !field.checked;
                button.classList.toggle('is-active', name === 'strike' ? field.value === 'line-through' : field.checked);
                commit();
            });
        }
        const alignButtons = panel.querySelectorAll('.xmind-align-btn');
        for (const button of alignButtons) button.addEventListener('click', () => {
            if (!canEdit()) return;
            input('align').value = button.dataset.align;
            for (const other of alignButtons) other.classList.toggle('is-active', other === button);
            commit();
        });
        function selected(node) {
            const palette = state.document ? schema.palette(state.document) : schema.THEMES.indigo;
            const defaultFill = node?.id === state.document?.tree.id ? palette.root : palette.background;
            $('mindmap-selection').textContent = node ? node.text : '请在画布或大纲中选择节点';
            $('mindmap-node-text').value = node?.text || '';
            const fontSize = String(node?.style.fontSize || 14);
            if (!$('mindmap-node-size').querySelector(`option[value="${fontSize}"]`) && /^\d{2}$/.test(fontSize)) { const option = document.createElement('option'); option.value = fontSize; option.textContent = fontSize; $('mindmap-node-size').appendChild(option); }
            $('mindmap-node-size').value = fontSize;
            $('mindmap-node-color').value = (node?.style.color && node.style.color !== 'transparent') ? node.style.color : schema.foreground(defaultFill);
            $('mindmap-node-fill').value = (node?.style.fillColor && node.style.fillColor !== 'transparent') ? node.style.fillColor : defaultFill;
            $('mindmap-node-shape').value = node?.style.shape || 'roundedRectangle';
            $('mindmap-node-bold').checked = node?.style.fontWeight === 'bold';
            $('mindmap-node-italic').checked = node?.style.fontStyle === 'italic';
            const styleFields = { font: ['fontFamily', 'sans-serif'], align: ['textAlign', 'center'], decoration: ['textDecoration', 'none'], border: ['borderColor', palette.line], 'border-width': ['borderWidth', 1], dash: ['borderDasharray', 'none'], line: ['lineColor', palette.line], 'line-width': ['lineWidth', 2], 'padding-x': ['paddingX', 12], 'padding-y': ['paddingY', 8] };
            for (const [id, [key, fallback]] of Object.entries(styleFields)) {
                const input = $(`mindmap-node-${id}`); if (!input) continue;
                let value = node?.style[key] ?? fallback;
                if (input.type === 'color' && value === 'transparent') value = fallback;
                input.value = input.tagName === 'SELECT' && ![...input.options].some(option => option.value === String(value)) ? fallback : value;
            }
            $('mindmap-node-note').value = node?.style.note || '';
            $('mindmap-node-link').value = node?.style.hyperlink || '';

            // XMind 样式控件视觉联动
            if ($('xmind-btn-bold')) $('xmind-btn-bold').classList.toggle('is-active', node?.style.fontWeight === 'bold');
            if ($('xmind-btn-italic')) $('xmind-btn-italic').classList.toggle('is-active', node?.style.fontStyle === 'italic');
            if ($('xmind-btn-strike')) $('xmind-btn-strike').classList.toggle('is-active', Boolean(node?.style.textDecoration && node.style.textDecoration !== 'none'));
            if ($('xmind-inspector')) {
                const currentAlign = node?.style.textAlign || 'center';
                $('xmind-inspector').querySelectorAll('.xmind-align-btn').forEach(btn => {
                    btn.classList.toggle('is-active', btn.dataset.align === currentAlign);
                });
                if (node) {
                    $('xmind-prop-tab-style')?.click();
                }
            }
            const hasFill = Boolean(node && state.document?.presentation.nodes[node.id]?.fillColor);
            if ($('mindmap-fill-check')) $('mindmap-fill-check').checked = hasFill;
            const hasBorder = Boolean(node ? (Number(node.style.borderWidth) > 0 && node.style.borderColor !== 'transparent') : false);
            if ($('mindmap-border-check')) $('mindmap-border-check').checked = hasBorder;
            reset(node?.id);
        }
        return { selected, apply, pending, commit };
    }
    window.Pivot.exposeModule('mindmaps.inspector', { create });
})();
