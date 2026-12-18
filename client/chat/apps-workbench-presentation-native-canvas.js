(function () {
    'use strict';

    function buildPreviewTransform(origBox, curBox) {
        const sx = origBox.width > 0 ? curBox.width / origBox.width : 1;
        const sy = origBox.height > 0 ? curBox.height / origBox.height : 1;
        return `translate(${curBox.x} ${curBox.y}) scale(${sx} ${sy}) translate(${-origBox.x} ${-origBox.y})`;
    }

    function boxChanged(origBox, curBox) {
        if (!origBox || !curBox) return false;
        return Math.abs(curBox.x - origBox.x) > 0.05
            || Math.abs(curBox.y - origBox.y) > 0.05
            || Math.abs(curBox.width - origBox.width) > 0.05
            || Math.abs(curBox.height - origBox.height) > 0.05;
    }

    function createPreviewSamplerCache() {
        let cache = { url: '', ctx: null, width: 0, height: 0 };
        return {
            reset() {
                cache = { url: '', ctx: null, width: 0, height: 0 };
            },
            get(previewUrl, imgEl) {
                if (!previewUrl) return null;
                if (cache.url === previewUrl && cache.ctx) return cache;
                if (!imgEl || !imgEl.complete || !imgEl.naturalWidth || !imgEl.naturalHeight) return null;
                try {
                    const canvas = document.createElement('canvas');
                    const scale = Math.min(1, 960 / Math.max(imgEl.naturalWidth, imgEl.naturalHeight));
                    canvas.width = Math.max(1, Math.round(imgEl.naturalWidth * scale));
                    canvas.height = Math.max(1, Math.round(imgEl.naturalHeight * scale));
                    const ctx = canvas.getContext('2d', { willReadFrequently: true });
                    if (!ctx) return null;
                    ctx.drawImage(imgEl, 0, 0, canvas.width, canvas.height);
                    cache = { url: previewUrl, ctx, width: canvas.width, height: canvas.height };
                    return cache;
                } catch (_) {
                    return null;
                }
            }
        };
    }

    function sampleOriginRgb(sampler, origBox, manifest) {
        if (!sampler || !manifest?.width || !manifest?.height) return null;
        const sx = sampler.width / manifest.width;
        const sy = sampler.height / manifest.height;
        const left = Math.round(origBox.x * sx);
        const top = Math.round(origBox.y * sy);
        const right = Math.round((origBox.x + origBox.width) * sx);
        const bottom = Math.round((origBox.y + origBox.height) * sy);
        const maxX = sampler.width - 1, maxY = sampler.height - 1;
        const clamp = (val, lo, hi) => Math.max(lo, Math.min(hi, val));
        const points = [];
        const steps = 6;
        for (let i = 0; i <= steps; i++) {
            const px = clamp(Math.round(left + ((right - left) * i) / steps), 0, maxX);
            const py = clamp(Math.round(top + ((bottom - top) * i) / steps), 0, maxY);
            if (top - 2 >= 0) points.push([px, top - 2]);
            if (bottom + 2 <= maxY) points.push([px, bottom + 2]);
            if (left - 2 >= 0) points.push([left - 2, py]);
            if (right + 2 <= maxX) points.push([right + 2, py]);
        }
        if (!points.length) return null;
        const rs = [], gs = [], bs = [];
        try {
            for (const [px, py] of points) {
                const pixel = sampler.ctx.getImageData(px, py, 1, 1).data;
                if (pixel[3] < 16) continue;
                rs.push(pixel[0]); gs.push(pixel[1]); bs.push(pixel[2]);
            }
        } catch (_) {
            return null;
        }
        if (!rs.length) return null;
        const median = arr => {
            arr.sort((a, b) => a - b);
            return arr[Math.floor(arr.length / 2)];
        };
        return [median(rs), median(gs), median(bs)];
    }

    function sampleOriginFill(sampler, origBox, manifest) {
        const rgb = sampleOriginRgb(sampler, origBox, manifest);
        return rgb ? `#${rgb.map(ch => Math.max(0, Math.min(255, Math.round(ch))).toString(16).padStart(2, '0')).join('')}` : 'transparent';
    }

    // 当 PPTX 文本框的逻辑边界略窄于 LibreOffice 实际字形渲染范围（如居中/右对齐溢出或 CJK 字宽差异）时，
    // 沿边缘墨迹自动扩展视觉选框与裁切框，避免单个汉字被框线或拖拽裁切从中间切开。
    function resolveVisualBox(object, origBox, origScene, sampler, manifest) {
        if (!object || object.kind !== 'sp' || !Array.isArray(object.runs) || !object.runs.some(run => String(run.text || '').trim())) {
            return origBox;
        }
        const bg = sampleOriginRgb(sampler, origBox, manifest);
        if (!sampler || !bg || !manifest?.width || !manifest?.height) return origBox;
        const sx = sampler.width / manifest.width;
        const sy = sampler.height / manifest.height;
        const maxX = sampler.width - 1, maxY = sampler.height - 1;
        const clamp = (val, lo, hi) => Math.max(lo, Math.min(hi, val));
        const left = clamp(Math.floor(origBox.x * sx), 0, maxX);
        const right = clamp(Math.ceil((origBox.x + origBox.width) * sx), 0, maxX);
        const top = clamp(Math.floor(origBox.y * sy), 0, maxY);
        const bottom = clamp(Math.ceil((origBox.y + origBox.height) * sy), 0, maxY);
        const boxH = Math.max(1, bottom - top);
        const maxExpandX = Math.max(36, Math.round(boxH * 2.5));
        const maxExpandY = Math.max(4, Math.round(boxH * 0.35));

        let minLeft = Math.max(0, left - maxExpandX);
        let maxRight = Math.min(maxX, right + maxExpandX);
        for (const [otherId, otherBox] of origScene.entries()) {
            if (otherId === object.id || !otherBox) continue;
            const containsSelf = otherBox.x <= origBox.x + 1 && otherBox.y <= origBox.y + 1
                && otherBox.x + otherBox.width >= origBox.x + origBox.width - 1
                && otherBox.y + otherBox.height >= origBox.y + origBox.height - 1;
            if (containsSelf) continue;
            const overlapY = Math.min(origBox.y + origBox.height, otherBox.y + otherBox.height) - Math.max(origBox.y, otherBox.y);
            if (overlapY < origBox.height * 0.3) continue;
            const otherRightPx = Math.ceil((otherBox.x + otherBox.width) * sx);
            const otherLeftPx = Math.floor(otherBox.x * sx);
            if (otherRightPx <= left + 4) minLeft = Math.max(minLeft, otherRightPx + 2);
            if (otherLeftPx >= right - 4) maxRight = Math.min(maxRight, otherLeftPx - 2);
        }

        const scanTop = clamp(top - maxExpandY, 0, maxY);
        const scanBottom = clamp(bottom + maxExpandY, 0, maxY);
        const scanW = maxRight - minLeft + 1;
        const scanH = scanBottom - scanTop + 1;
        if (scanW <= 0 || scanH <= 0) return origBox;
        let data;
        try {
            data = sampler.ctx.getImageData(minLeft, scanTop, scanW, scanH).data;
        } catch (_) {
            return origBox;
        }
        const [bgR, bgG, bgB] = bg;
        const isInk = (px, py) => {
            const idx = ((py - scanTop) * scanW + (px - minLeft)) * 4;
            return data[idx + 3] >= 24 && (Math.abs(data[idx] - bgR) + Math.abs(data[idx + 1] - bgG) + Math.abs(data[idx + 2] - bgB)) > 42;
        };
        const colHasInk = (px, y0, y1) => {
            if (px < minLeft || px > maxRight) return false;
            for (let py = y0; py <= y1; py++) if (isInk(px, py)) return true;
            return false;
        };
        const rowHasInk = (py, x0, x1) => {
            if (py < scanTop || py > scanBottom) return false;
            for (let px = x0; px <= x1; px++) if (isInk(px, py)) return true;
            return false;
        };

        const gapLimitX = Math.max(4, Math.min(10, Math.round(boxH * 0.28)));
        let nextLeft = left;
        if (colHasInk(left, top, bottom) || colHasInk(left - 1, top, bottom) || colHasInk(left + 1, top, bottom)) {
            let lastInk = left, empty = 0;
            for (let px = left - 1; px >= minLeft; px--) {
                if (colHasInk(px, top, bottom)) { lastInk = px; empty = 0; }
                else if (++empty >= gapLimitX) break;
            }
            if (lastInk < left) nextLeft = Math.max(minLeft, lastInk - 2);
        }

        let nextRight = right;
        if (colHasInk(right, top, bottom) || colHasInk(right + 1, top, bottom) || colHasInk(right - 1, top, bottom)) {
            let lastInk = right, empty = 0;
            for (let px = right + 1; px <= maxRight; px++) {
                if (colHasInk(px, top, bottom)) { lastInk = px; empty = 0; }
                else if (++empty >= gapLimitX) break;
            }
            if (lastInk > right) nextRight = Math.min(maxRight, lastInk + 2);
        }

        let nextTop = top;
        if (rowHasInk(top, nextLeft, nextRight) || rowHasInk(top - 1, nextLeft, nextRight)) {
            let lastInk = top, empty = 0;
            for (let py = top - 1; py >= scanTop; py--) {
                if (rowHasInk(py, nextLeft, nextRight)) { lastInk = py; empty = 0; }
                else if (++empty >= 2) break;
            }
            if (lastInk < top) nextTop = Math.max(scanTop, lastInk - 1);
        }

        let nextBottom = bottom;
        if (rowHasInk(bottom, nextLeft, nextRight) || rowHasInk(bottom + 1, nextLeft, nextRight)) {
            let lastInk = bottom, empty = 0;
            for (let py = bottom + 1; py <= scanBottom; py++) {
                if (rowHasInk(py, nextLeft, nextRight)) { lastInk = py; empty = 0; }
                else if (++empty >= 2) break;
            }
            if (lastInk > bottom) nextBottom = Math.min(scanBottom, lastInk + 1);
        }

        if (nextLeft === left && nextRight === right && nextTop === top && nextBottom === bottom) return origBox;
        return {
            ...origBox,
            x: Math.min(origBox.x, nextLeft / sx),
            y: Math.min(origBox.y, nextTop / sy),
            width: Math.max(origBox.x + origBox.width, nextRight / sx) - Math.min(origBox.x, nextLeft / sx),
            height: Math.max(origBox.y + origBox.height, nextBottom / sy) - Math.min(origBox.y, nextTop / sy)
        };
    }

    function groupObjectRunsByParagraph(object, draftPatch = null) {
        const groups = new Map();
        for (const run of object?.runs || []) {
            const draftRun = draftPatch?.runs?.find(item => item.paragraph === run.paragraph && item.run === run.run);
            const text = draftRun?.text !== undefined ? draftRun.text : String(run.text || '');
            if (!groups.has(run.paragraph)) groups.set(run.paragraph, []);
            groups.get(run.paragraph).push({ ...run, effectiveText: text });
        }
        return Array.from(groups.entries()).sort((a, b) => a[0] - b[0]);
    }

    function effectiveObjectText(object, draftPatch = null) {
        return groupObjectRunsByParagraph(object, draftPatch)
            .map(([, paraRuns]) => paraRuns.map(run => run.effectiveText).join(''))
            .join('\n');
    }

    function applyInlineTextToObject({ object, draftPatch, propsRoot, newText, onChanged }) {
        if (!object?.runs?.length) return;
        const paragraphs = groupObjectRunsByParagraph(object, draftPatch);
        if (!paragraphs.length) return;
        const lines = String(newText ?? '').split('\n');
        const setRunTextarea = (pIndex, rIndex, val) => {
            const el = propsRoot?.querySelector?.(`[data-native-run-paragraph="${pIndex}"][data-native-run-index="${rIndex}"]`);
            if (el) el.value = val;
        };
        paragraphs.forEach(([pIndex, paraRuns], idx) => {
            const isLast = idx === paragraphs.length - 1;
            const targetLine = isLast ? lines.slice(idx).join('\n') : (lines[idx] ?? '');
            const prevLine = paraRuns.map(run => run.effectiveText).join('');
            if (targetLine === prevLine) return;
            setRunTextarea(pIndex, paraRuns[0].run, targetLine);
            for (let i = 1; i < paraRuns.length; i++) setRunTextarea(pIndex, paraRuns[i].run, '');
        });
        onChanged?.();
    }

    function applyTextVisualStyle(el, object, curBox, manifest, bgFill, stageEl) {
        const stageW = stageEl?.clientWidth || manifest.width || 1280;
        const scale = stageW / Math.max(1, manifest.width || 1280);
        const firstRun = object?.runs?.find(run => String(run.text || '').trim()) || object?.runs?.[0] || {};
        const fontSizePt = Number(firstRun.fontSize) > 0 ? Number(firstRun.fontSize) : 16;
        const fontSizePx = Math.max(10, Math.round(fontSizePt * (96 / 72) * scale * 10) / 10);
        el.style.left = `${(curBox.x / manifest.width) * 100}%`;
        el.style.top = `${(curBox.y / manifest.height) * 100}%`;
        el.style.width = `${(curBox.width / manifest.width) * 100}%`;
        el.style.minHeight = `${(curBox.height / manifest.height) * 100}%`;
        el.style.fontSize = `${fontSizePx}px`;
        el.style.fontWeight = firstRun.bold ? '700' : '400';
        el.style.fontStyle = firstRun.italic ? 'italic' : 'normal';
        if (firstRun.color) el.style.color = firstRun.color;
        if (firstRun.fontFamily) el.style.fontFamily = `"${firstRun.fontFamily}", sans-serif`;
        if (bgFill && bgFill !== 'transparent') el.style.backgroundColor = bgFill;
    }

    function createInlineTextEditor({ object, curBox, manifest, inlineLayer, stageEl, draftPatch, bgFill, onCommit, onClose }) {
        const initialText = effectiveObjectText(object, draftPatch);
        const textarea = document.createElement('textarea');
        textarea.className = 'presentation-native-inline-editor';
        textarea.setAttribute('aria-label', '画布内编辑文字');
        textarea.value = initialText;
        applyTextVisualStyle(textarea, object, curBox, manifest, bgFill === 'transparent' ? 'var(--surface)' : bgFill, stageEl);
        const syncHeight = () => {
            textarea.style.height = 'auto';
            textarea.style.height = `${Math.max(textarea.scrollHeight, 24)}px`;
        };
        const commit = () => onCommit(textarea.value);
        textarea.addEventListener('input', () => {
            syncHeight();
            commit();
        });
        textarea.addEventListener('keydown', event => {
            event.stopPropagation();
            if (event.key === 'Escape' || ((event.ctrlKey || event.metaKey) && event.key === 'Enter')) {
                event.preventDefault();
                onClose(textarea, true);
            }
        });
        textarea.addEventListener('blur', () => onClose(textarea, true));
        inlineLayer.querySelector(`[data-text-overlay-id="${object.id}"]`)?.classList.add('hidden');
        inlineLayer.appendChild(textarea);
        syncHeight();
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        return { objectId: object.id, textarea, commit };
    }

    function renderTextOverlay({ svgNS, object, origBox, curBox, manifest, bgFill, draftPatch, activeInlineEditor, maskLayer, inlineLayer, stageEl }) {
        const mask = document.createElementNS(svgNS, 'rect');
        mask.setAttribute('x', String(origBox.x - 0.5));
        mask.setAttribute('y', String(origBox.y - 0.5));
        mask.setAttribute('width', String(origBox.width + 1));
        mask.setAttribute('height', String(origBox.height + 1));
        mask.setAttribute('fill', bgFill);
        mask.classList.add('presentation-native-origin-mask');
        maskLayer.appendChild(mask);

        const overlay = document.createElement('div');
        overlay.className = 'presentation-native-text-overlay';
        overlay.dataset.textOverlayId = String(object.id);
        overlay.textContent = effectiveObjectText(object, draftPatch);
        applyTextVisualStyle(overlay, object, curBox, manifest, bgFill, stageEl);
        if (activeInlineEditor?.objectId === object.id) overlay.classList.add('hidden');
        inlineLayer.appendChild(overlay);
    }

    function attachDragBehavior({
        svg, rect, object, origBox, curBox, manifest, geometry, inlineLayer, previewMap,
        isBusy, isLocked, isObjectSelectDisabled, getActiveInlineEditor, closeInlineTextEditor,
        getSelected, selectObjectInPlace, getFrameInputs, screenPoint, ensureLivePreview,
        onStageAndSync, isModified, onGroupDragEnd
    }) {
        rect.addEventListener('pointerdown', event => {
            if (isBusy() || isObjectSelectDisabled()) return;
            const activeEditor = getActiveInlineEditor();
            if (activeEditor && activeEditor.objectId !== object.id) closeInlineTextEditor({ commit: true });
            if (object.id !== getSelected()) selectObjectInPlace(object.id, { rerenderSelection: false });
            if (isLocked()) return;
            event.preventDefault();
            rect.setPointerCapture(event.pointerId);
            const start = screenPoint(svg, event.clientX, event.clientY);
            const startClientX = event.clientX, startClientY = event.clientY;
            const { x, y } = getFrameInputs();
            if (!x || !y) return;
            const baseX = Number(x.value), baseY = Number(y.value);
            const baseRectX = Number(rect.getAttribute('x')), baseRectY = Number(rect.getAttribute('y'));
            const baseRectW = Number(rect.getAttribute('width')), baseRectH = Number(rect.getAttribute('height'));
            let dragging = false;
            let previewEntry = previewMap.get(object.id) || null;
            const textOverlay = inlineLayer?.querySelector?.(`[data-text-overlay-id="${object.id}"]`) || null;

            const move = moveEvent => {
                if (isBusy() || x.disabled || y.disabled) return;
                if (!dragging && Math.hypot(moveEvent.clientX - startClientX, moveEvent.clientY - startClientY) < 2) return;
                dragging = true;
                const next = screenPoint(svg, moveEvent.clientX, moveEvent.clientY);
                const dx = next.x - start.x, dy = next.y - start.y;
                const delta = geometry.localDelta(curBox.parent, dx, dy);
                x.value = String(Math.round((baseX + delta.x) * 10) / 10);
                y.value = String(Math.round((baseY + delta.y) * 10) / 10);
                const movedBox = { x: baseRectX + dx, y: baseRectY + dy, width: baseRectW, height: baseRectH };
                rect.setAttribute('x', String(movedBox.x));
                rect.setAttribute('y', String(movedBox.y));
                rect.classList.add('is-dragging');
                if (textOverlay) {
                    textOverlay.style.left = `${(movedBox.x / manifest.width) * 100}%`;
                    textOverlay.style.top = `${(movedBox.y / manifest.height) * 100}%`;
                } else {
                    previewEntry = ensureLivePreview(object.id, origBox, movedBox);
                    previewEntry.group.classList.add('is-dragging');
                }
                onStageAndSync();
                rect.classList.toggle('is-modified', isModified());
            };
            const stop = () => {
                rect.removeEventListener('pointermove', move);
                rect.removeEventListener('pointerup', stop);
                rect.removeEventListener('pointercancel', stop);
                rect.classList.remove('is-dragging');
                previewEntry?.group?.classList.remove('is-dragging');
                if (dragging) {
                    onStageAndSync();
                    const finalBox = { x: Number(rect.getAttribute('x')), y: Number(rect.getAttribute('y')), width: baseRectW, height: baseRectH };
                    if (!boxChanged(origBox, finalBox) && previewEntry) {
                        previewEntry.mask.remove();
                        previewEntry.group.remove();
                        previewMap.delete(object.id);
                        previewEntry = null;
                    }
                    if (object.kind === 'grpSp') onGroupDragEnd();
                }
            };
            rect.addEventListener('pointermove', move);
            rect.addEventListener('pointerup', stop);
            rect.addEventListener('pointercancel', stop);
        });
    }

    window.Pivot.exposeModule('apps.presentations.nativeCanvas', {
        buildPreviewTransform,
        boxChanged,
        createPreviewSamplerCache,
        sampleOriginRgb,
        sampleOriginFill,
        resolveVisualBox,
        groupObjectRunsByParagraph,
        effectiveObjectText,
        applyInlineTextToObject,
        applyTextVisualStyle,
        createInlineTextEditor,
        renderTextOverlay,
        attachDragBehavior
    });
})();
