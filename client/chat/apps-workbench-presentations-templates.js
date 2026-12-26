(function () {
    if (window.Pivot?.moduleApi?.('apps.presentations.templates')?.ready) return;

    const API = '/api/apps/presentations';
    const byId = id => document.getElementById(id);

    async function requestJson(url, options = {}) {
        const res = await apiFetch(url, options);
        const data = await res.clone().json().catch(() => ({}));
        if (!res.ok) {
            const error = new Error(data?.error?.message || data?.error || data?.message || `请求失败（${res.status}）`);
            error.status = res.status;
            error.code = data?.code || data?.error?.code || '';
            throw error;
        }
        return data;
    }

    function jsonOptions(body) {
        return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    }

    function downloadBlob(name, blob) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    function renderTemplateImportReport(template, expanded = false) {
        const host = byId('presentation-template-import-report');
        const report = Array.isArray(template?.importReport) ? template.importReport : (Array.isArray(template?.definition?.importMetadata?.report) ? template.definition.importMetadata.report : []);
        const button = byId('presentation-template-report-btn');
        button?.classList.toggle('hidden', !report.length);
        if (!host) return;
        host.replaceChildren();
        host.classList.toggle('hidden', !expanded || !report.length);
        if (!expanded || !report.length) return;
        const title = document.createElement('strong'); title.textContent = `兼容性报告（${report.length} 项）`;
        const list = document.createElement('div'); list.className = 'presentation-template-import-report-list';
        report.slice(0, 80).forEach(item => {
            const entry = document.createElement('li'); entry.dataset.severity = item?.severity || 'warning';
            entry.textContent = [item?.location, item?.message].filter(Boolean).join('：') || '模板导入提示'; list.appendChild(entry);
        });
        if (template?.definition?.layouts?.length) host.append(renderTemplateThumbnail(template));
        host.append(title, list);
    }

    function renderTemplatePanel(state, { templateById, renderTemplates } = {}) {
        renderTemplates?.(byId('presentation-template-list'));
        const canManage = typeof isAdminUser === 'function' && isAdminUser();
        byId('presentation-save-template-btn')?.classList.toggle('hidden', !canManage);
        byId('presentation-save-department-template-btn')?.classList.toggle('hidden', !canManage);
        const currentTemplate = templateById?.(state.active?.content?.template?.id || state.active?.template?.id);
        byId('presentation-submit-template-review-btn')?.classList.toggle('hidden', !canManage || !currentTemplate || currentTemplate.ownerType === 'system' || !['draft', 'unpublished'].includes(currentTemplate.status));
        byId('presentation-review-template-btn')?.classList.toggle('hidden', !canManage || currentTemplate?.status !== 'pending_review');
        byId('presentation-import-template-btn')?.classList.toggle('hidden', !canManage);
        byId('presentation-cancel-template-import-btn')?.classList.toggle('hidden', !state.templateImportTaskId);
        byId('presentation-download-template-source-btn')?.classList.toggle('hidden', !canManage || !currentTemplate?.sourceAvailable);
        const canReparse = Boolean(currentTemplate?.sourceAvailable && (currentTemplate?.sourceFormat === 'pptx' || currentTemplate?.definition?.importMetadata?.sourceFormat === 'pptx'));
        byId('presentation-reparse-template-source-btn')?.classList.toggle('hidden', !canManage || !canReparse);
        renderTemplateImportReport(currentTemplate?.importReport?.length ? currentTemplate : state.templateImportPreview, state.templateImportReportExpanded === true);
    }

    async function saveAsTemplate(scope = 'organization', state, { templateById, renderTemplatePanel, renderLibrary, selectedElement, toast } = {}) {
        if (!state.active?.content) return;
        const scopeLabel = scope === 'department' ? '部门' : '组织';
        const name = await window.Pivot.legacy.showInputPrompt?.({ title: '保存为' + scopeLabel + '模板', message: '模板名称', value: state.active.content.title + ' 模板', required: true, width: 480 });
        if (!name) return;
        let departmentName = '';
        if (scope === 'department') {
            departmentName = await window.Pivot.legacy.showInputPrompt?.({ title: '部门模板范围', message: '部门名称', value: '', required: true, width: 480 });
            if (!departmentName) return;
        }
        const currentTemplate = templateById?.(state.active.template?.id);
        const useBrandControls = await window.Pivot.legacy.showConfirm?.('品牌控制', '是否将当前选中的图片作为锁定 Logo，并为模板设置锁定页脚、页码和字体？') === true;
        let brandControls = currentTemplate?.definition?.brandControls || {};
        if (useBrandControls) {
            const footerText = await window.Pivot.legacy.showInputPrompt?.({ title: '品牌页脚', message: '页脚文字（可留空）', value: brandControls.footerText || '', width: 520 }) || '';
            const element = selectedElement?.();
            const selectedLogo = element?.type === 'image' ? element.assetRef : '';
            if (selectedLogo) await requestJson(API + '/assets/publish', jsonOptions({ ref: selectedLogo, scope, departmentName }));
            brandControls = { footerText, logoAssetRef: selectedLogo || brandControls.logoAssetRef || '', lockBrandElements: true, lockFonts: true, showPageNumber: true };
        }
        const definition = { ...(currentTemplate?.definition || {}), theme: state.active.content.theme, layouts: currentTemplate?.definition?.layouts || [], brandControls };
        const data = await requestJson(API + '/templates', jsonOptions({ name, description: '由 ' + state.active.content.title + ' 保存的' + scopeLabel + '模板', definition, aspectRatio: state.active.content.aspectRatio, scope, departmentName, publish: true }));
        state.templates.push(data.template);
        renderTemplatePanel?.();
        renderLibrary?.();
        toast?.(scopeLabel + '模板已提交审核，审核通过后对授权用户可见。');
    }

    async function submitCurrentTemplateReview(state, { templateById, renderTemplatePanel, toast } = {}) {
        const templateId = state.active?.content?.template?.id || state.active?.template?.id;
        const template = templateById?.(templateId);
        if (!template || template.ownerType === 'system') return;
        const data = await requestJson(API + '/templates/' + encodeURIComponent(templateId) + '/submit-review', { method: 'POST' });
        state.templates = state.templates.map(item => item.id === templateId ? data.template : item);
        renderTemplatePanel?.();
        toast?.('模板已提交审核。');
    }

    async function reviewCurrentTemplate(state, { templateById, renderTemplatePanel, toast } = {}) {
        const templateId = state.active?.content?.template?.id || state.active?.template?.id;
        const template = templateById?.(templateId);
        if (!template || template.status !== 'pending_review') return;
        const note = await window.Pivot.legacy.showInputPrompt?.({ title: '审核模板', message: '审核说明', value: '已完成素材、字体和布局检查', required: true, width: 520 });
        if (!note) return;
        const data = await requestJson(API + '/templates/' + encodeURIComponent(templateId) + '/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approved: true, note }) });
        state.templates = state.templates.map(item => item.id === templateId ? data.template : item);
        renderTemplatePanel?.();
        toast?.('模板已审核通过。');
    }

    async function exportCurrentTemplate(state, { templateById, toast } = {}) {
        const templateId = state.active?.content?.template?.id || state.active?.template?.id;
        if (!templateId) return;
        const response = await apiFetch(`${API}/templates/${encodeURIComponent(templateId)}/package`);
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data?.error || '导出模板失败。');
        }
        downloadBlob(`${templateById?.(templateId)?.name || 'PPT模板'}.pivot-ppt-template.json`, await response.blob());
        toast?.('模板包已开始下载。');
    }

    async function downloadCurrentTemplateSource(state, { templateById, toast } = {}) {
        const templateId = state.active?.content?.template?.id || state.active?.template?.id;
        const template = templateById?.(templateId);
        if (!templateId || !template?.sourceAvailable) return;
        const response = await apiFetch(`${API}/templates/${encodeURIComponent(templateId)}/source?version=${encodeURIComponent(template.version)}`);
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data?.error || '模板源文件下载失败。');
        }
        const extension = template.sourceFormat === 'pptx' || template.definition?.importMetadata?.sourceFormat === 'pptx' ? 'pptx' : 'pivot-ppt-template.json';
        downloadBlob(`${template.name || 'PPT模板'}-v${template.version}.${extension}`, await response.blob());
        toast?.('模板源文件已开始下载。');
    }

    async function reparseCurrentTemplateSource(state, { templateById, renderTemplatePanel, renderLibrary, toast } = {}) {
        const templateId = state.active?.content?.template?.id || state.active?.template?.id;
        const template = templateById?.(templateId);
        if (!templateId || !template?.sourceAvailable) return;
        const accepted = await window.Pivot.legacy.showConfirm?.('重新解析模板', '将根据已保存的 PPTX 源文件生成新模板版本，并提交审核；已有文稿不会被修改。');
        if (!accepted) return;
        const data = await requestJson(`${API}/templates/${encodeURIComponent(templateId)}/reparse`, jsonOptions({}));
        state.templates = state.templates.map(item => item.id === templateId ? data.template : item);
        state.templateImportPreview = data.template;
        state.templateImportReportExpanded = true;
        renderTemplatePanel?.(); renderLibrary?.();
        toast?.('模板已重新解析并提交审核。');
    }

    async function importTemplatePackage(file, state, { renderTemplatePanel, renderLibrary, toast } = {}) {
        if (!file) return;
        const importMode = await window.Pivot.legacy.showConfirm?.('PPTX 模板导入方式',
            'PPTX 文件最大 64 MiB，解包后总量最大 64 MiB。确定后锁定可转换的母版装饰以优先保持外观，取消则保留简单装饰为可编辑对象。') === true ? 'fidelity' : 'editable';
        const form = new FormData();
        form.append('file', file);
        form.append('importMode', importMode);
        const preview = await requestJson(`${API}/templates/import/preview`, { method: 'POST', body: form });
        state.templateImportPreview = { id: '', name: preview.preview?.name || file.name, aspectRatio: preview.preview?.aspectRatio || '16:9', definition: preview.preview?.definition || {}, importReport: preview.preview?.report || [] };
        state.templateImportReportExpanded = true;
        renderTemplatePanel?.();
        const confirmed = await window.Pivot.legacy.showConfirm?.('确认导入模板', `已识别 ${preview.preview?.definition?.masters?.length || 0} 个母版、${preview.preview?.definition?.layouts?.length || 0} 个布局和 ${preview.preview?.assets?.length || 0} 个素材；是否继续导入？`);
        if (!confirmed) { toast?.('模板预检完成，尚未写入模板库。', 'warning'); return; }
        const importForm = new FormData();
        importForm.append('file', file);
        importForm.append('importMode', importMode);
        const started = await requestJson(`${API}/templates/import`, { method: 'POST', body: importForm });
        if (!started.task?.id) throw new Error('模板导入任务未返回任务标识。');
        state.templateImportTaskId = started.task.id;
        renderTemplatePanel?.();
        let task = started.task;
        try {
            for (let attempt = 0; attempt < 180; attempt += 1) {
                await new Promise(resolve => window.setTimeout(resolve, 500));
                const data = await requestJson(`${API}/templates/import/${encodeURIComponent(task.id)}`, { cache: 'no-store' });
                task = data.task || task;
                if (task.status === 'completed') break;
                if (task.status === 'failed') throw new Error(task.errorMessage || '模板导入失败。');
                if (task.status === 'cancelled') { toast?.('模板导入已取消。', 'warning'); return; }
            }
            if (task.status !== 'completed') throw new Error('模板导入处理超时，请稍后在模板面板刷新结果。');
            if (task.template) state.templates = [...state.templates.filter(item => item.id !== task.template.id), task.template];
            state.templateImportPreview = task.template || state.templateImportPreview;
            state.templateImportReportExpanded = true;
            renderTemplatePanel?.();
            renderLibrary?.();
            const warnings = Array.isArray(task.importWarnings) ? task.importWarnings : (Array.isArray(task.importReport) ? task.importReport : []);
            toast?.(warnings.length ? '模板已导入并提交审核；有 ' + warnings.length + ' 项兼容性提示。' : '模板已导入并提交审核，审核通过后对组织用户可见。', warnings.length ? 'warning' : 'success');
        } finally {
            state.templateImportTaskId = '';
            renderTemplatePanel?.();
        }
    }

    async function cancelTemplateImport(state, { renderTemplatePanel, toast } = {}) {
        if (!state.templateImportTaskId) return;
        const data = await requestJson(`${API}/templates/import/${encodeURIComponent(state.templateImportTaskId)}`, { method: 'DELETE' });
        if (data.task?.status === 'cancelled') {
            state.templateImportTaskId = '';
            renderTemplatePanel?.();
            toast?.('模板导入已取消。', 'warning');
        } else if (data.task?.status === 'processing') {
            toast?.('模板已进入解析阶段，当前请求无法取消；请等待兼容性报告。', 'warning');
        }
    }

    function renderTemplateThumbnail(template) { return window.Pivot.moduleApi('apps.presentations.templatePreview').render(template); }
    function renderTemplates(state, host, { compact = false } = {}) {
        if (!host) return;
        host.replaceChildren();
        window.Pivot.moduleApi('apps.presentations.catalog').createChoices(state.templates).forEach(template => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `presentation-template-card${state.active?.template?.id === template.id ? ' is-active' : ''}${compact ? ' is-compact' : ''}`;
            button.dataset.presentationTemplateId = template.id;
            button.setAttribute('aria-pressed', String(state.active?.template?.id === template.id));
            const color = template.definition?.theme?.colors?.primary || '';
            button.style.setProperty('--presentation-template-color', color);
            const title = document.createElement('strong'); title.textContent = template.name;
            const desc = document.createElement('span'); desc.textContent = template.description || '自定义主题模板';
            const footer = document.createElement('div'); footer.className = 'presentation-template-card-footer';
            const tags = document.createElement('small'); tags.textContent = (template.tags || []).slice(0, 3).join(' · ') || '主题模板';
            const colors = template.definition?.theme?.colors || template.theme?.colors || {};
            const palette = document.createElement('div'); palette.className = 'presentation-template-palette';
            [colors.primary, colors.secondary, colors.accent].filter(Boolean).forEach(c => {
                const dot = document.createElement('span');
                dot.className = 'presentation-template-color-dot';
                dot.style.backgroundColor = c;
                palette.appendChild(dot);
            });
            footer.append(tags, palette);
            if (!compact && window.Pivot?.moduleApi?.('apps.presentations.templatePreview')?.render && template.definition?.layouts?.length) {
                const thumbWrap = document.createElement('div');
                thumbWrap.className = 'presentation-template-card-thumb';
                thumbWrap.appendChild(renderTemplateThumbnail(template));
                button.append(thumbWrap);
            }
            button.append(title, desc, footer);
            host.appendChild(button);
        });
    }

    function handleTemplateClick(event, state, context = {}) {
        const { renderTemplatePanel, toast } = context;
        const notify = promise => promise?.catch(error => toast?.(error?.message || '模板操作失败', 'error'));
        if (event.target.closest('#presentation-save-template-btn')) { notify(saveAsTemplate('organization', state, context)); return true; }
        if (event.target.closest('#presentation-save-department-template-btn')) { notify(saveAsTemplate('department', state, context)); return true; }
        if (event.target.closest('#presentation-submit-template-review-btn')) { notify(submitCurrentTemplateReview(state, context)); return true; }
        if (event.target.closest('#presentation-review-template-btn')) { notify(reviewCurrentTemplate(state, context)); return true; }
        if (event.target.closest('#presentation-export-template-btn')) { notify(exportCurrentTemplate(state, context)); return true; }
        if (event.target.closest('#presentation-download-template-source-btn')) { notify(downloadCurrentTemplateSource(state, context)); return true; }
        if (event.target.closest('#presentation-reparse-template-source-btn')) { notify(reparseCurrentTemplateSource(state, context)); return true; }
        if (event.target.closest('#presentation-template-report-btn')) { state.templateImportReportExpanded = !state.templateImportReportExpanded; renderTemplatePanel?.(); return true; }
        if (event.target.closest('#presentation-import-template-btn')) { byId('presentation-template-package-input')?.click(); return true; }
        if (event.target.closest('#presentation-cancel-template-import-btn')) { notify(cancelTemplateImport(state, context)); return true; }
        return false;
    }

    const deepClone = val => (val ? JSON.parse(JSON.stringify(val)) : val);

    const PRESENTATION_LAYOUT_LABELS = Object.freeze({
        cover: "封面页", agenda: "编号议程", section: "章节过渡页", "title-content": "标题与正文",
        "executive-summary": "结论与证据", "two-column": "双栏图文", comparison: "方案对比",
        "three-card": "三栏卡片", "grid-cards": "多格卡片", "key-metrics": "关键指标", "image-focus": "大图重点页",
        chart: "数据图表页", "data-chart": "数据图表页", table: "数据表格页", "data-table": "数据表格页",
        timeline: "时间线", process: "执行步骤", roadmap: "阶段路线", "risk-actions": "风险与措施",
        quote: "引用重点页", summary: "总结行动页", "closing-cta": "收尾行动页",
        "numbered-list": "编号清单", "icon-pillars": "核心支柱", "kpi-chart-split": "指标与图表",
        "matrix-2x2": "四象限矩阵", "pyramid-layers": "金字塔层级", "funnel-cycle": "漏斗转化"
    });

    function normalizeLayoutKind(layoutOrId) {
        if (layoutOrId && typeof layoutOrId === 'object') {
            return String(layoutOrId.legacyLayoutId || layoutOrId.id || '').trim().replace(/^design-/, '');
        }
        return String(layoutOrId || '').trim().replace(/^design-/, '');
    }

    function formatTemplateDecorationText(raw, state, slideIndex) {
        const title = String(state?.active?.content?.title || '演示文稿').slice(0, 40);
        const total = Math.max(slideIndex + 1, state?.active?.content?.slides?.length || 1);
        return String(raw || '')
            .replace(/^[★✦]\s*/, '')
            .replace(/\{\{presentationTitle\}\}/g, title)
            .replace(/\{\{slideNumber\}\}/g, String(slideIndex + 1))
            .replace(/\{\{slideCount\}\}/g, String(total));
    }

    function fallbackColors() {
        return window.Pivot?.moduleApi?.('apps.presentations.colors')?.FALLBACK_COLORS || {};
    }

    function mixHex(hexA, hexB, ratio) {
        const api = window.Pivot?.moduleApi?.('apps.presentations.colors');
        if (api?.mixHex) return api.mixHex(hexA, hexB, ratio);
        const fb = fallbackColors();
        const parseHex = hex => {
            const raw = String(hex || fb.slate || '').trim().replace(/^#/, '');
            const norm = raw.length === 3 ? raw.split('').map(ch => ch + ch).join('') : raw.padEnd(6, '0').slice(0, 6);
            return [0, 2, 4].map(offset => Number.parseInt(norm.slice(offset, offset + 2), 16) || 0);
        };
        const a = parseHex(hexA);
        const b = parseHex(hexB);
        const t = Math.max(0, Math.min(1, Number(ratio) || 0));
        return '#' + [0, 1, 2].map(i => Math.round(a[i] + (b[i] - a[i]) * t).toString(16).padStart(2, '0')).join('').toUpperCase();
    }

    function isValidHex(value) {
        return /^#[0-9a-fA-F]{6}$/.test(String(value || '').trim());
    }

    function resolveSlideThemeSurface(state = {}, slide = null) {
        const colorsApi = window.Pivot?.moduleApi?.('apps.presentations.colors');
        const fb = colorsApi?.FALLBACK_COLORS || {};
        const template = state.active?.templateDefinition
            ? { ...state.active.template, definition: state.active.templateDefinition }
            : state.templates?.find(item => item.id === (state.active?.content?.template?.id || state.active?.template?.id));
        const theme = state.active?.content?.theme || template?.definition?.theme || {};
        const tColors = theme?.colors || {};
        const slideBg = isValidHex(slide?.background?.fill)
            ? slide.background.fill
            : (isValidHex(tColors.background) ? tColors.background : fb.white);
        const contrastFn = (a, b) => colorsApi?.contrast ? colorsApi.contrast(a, b) : (parseInt(String(a || fb.white).slice(1, 3), 16) < 120 ? 12 : 1);
        const readableFn = (bg, preferred) => colorsApi?.readable ? colorsApi.readable(bg, preferred) : (contrastFn(bg, fb.white) >= 4.5 ? fb.lightInk : fb.darkInk);
        const isDark = contrastFn(slideBg, fb.white) >= 4.5;
        const stageDec = (slide?.elements || []).find(el => el?.type === 'shape' && /(?:visual_stage_bg|kc_chart_bg)$/i.test(String(el.id || '')) && isValidHex(el.style?.fill));
        const cardSurface = stageDec?.style?.fill || (isDark ? mixHex(slideBg, fb.white, 0.08) : fb.white);
        const cardTint = isDark ? mixHex(slideBg, fb.white, 0.13) : mixHex(slideBg, fb.black, 0.05);
        const cardBorder = (stageDec && isValidHex(stageDec.style?.stroke) ? stageDec.style.stroke : '') || (isDark ? mixHex(slideBg, fb.white, 0.22) : mixHex(slideBg, fb.black, 0.15));
        const primary = isValidHex(tColors.primary) ? tColors.primary : (isDark ? fb.primaryDark : fb.primaryLight);
        const secondary = isValidHex(tColors.secondary) ? tColors.secondary : (isDark ? fb.secondaryDark : fb.secondaryLight);
        const accent = isValidHex(tColors.accent) ? tColors.accent : fb.accent;
        const textColor = readableFn(slideBg, isValidHex(tColors.text) ? tColors.text : (isDark ? fb.lightText : fb.darkInk));
        const cardTextColor = readableFn(cardSurface, isValidHex(tColors.text) ? tColors.text : (isDark ? fb.lightText : fb.darkInk));
        const headerColor = readableFn(primary, fb.white);
        const chartPalette = Array.isArray(theme.chartPalette) && theme.chartPalette.length
            ? theme.chartPalette.filter(isValidHex)
            : [primary, secondary, accent, fb.teal, fb.amber];
        return {
            isDark,
            slideBg,
            cardSurface,
            cardTint,
            cardBorder,
            primary,
            secondary,
            accent,
            textColor,
            cardTextColor,
            headerColor,
            chartPalette: chartPalette.length ? chartPalette : [primary, secondary, accent],
            headingFont: theme?.fonts?.heading || 'Microsoft YaHei',
            bodyFont: theme?.fonts?.body || 'Microsoft YaHei'
        };
    }

    function scaleLayoutGeometry(item, scaleX, canvasW, canvasH, { isDecoration = false } = {}) {
        const rawX = Number(item.x) || 0;
        const rawW = Number(item.width) || 1;
        const scaledX = scaleX === 1 ? rawX : rawX * scaleX;
        const scaledW = scaleX === 1 ? rawW : (isDecoration && rawW <= 6 ? rawW : rawW * scaleX);
        const width = Math.max(1, Math.min(Math.round(scaledW * 100) / 100, canvasW));
        const height = Math.max(1, Math.min(Math.round((Number(item.height) || 1) * 100) / 100, canvasH));
        const x = Math.round(Math.max(0, Math.min(scaledX, canvasW - width)) * 100) / 100;
        const y = Math.round(Math.max(0, Math.min(Number(item.y) || 0, canvasH - height)) * 100) / 100;
        const rawFs = Number(item.style?.fontSize);
        let style = item.style ? { ...item.style } : item.style;
        if (scaleX < 1 && Number.isFinite(rawFs)) {
            if (isDecoration && item.type === 'text' && rawFs > 12) {
                style = { ...style, fontSize: Math.max(11, Math.round(rawFs * Math.min(1, scaleX + 0.1))) };
            } else if (!isDecoration && rawFs >= 36) {
                style = { ...style, fontSize: Math.max(24, Math.round(rawFs * Math.min(1, scaleX + 0.12))) };
            }
        }
        return { x, y, width, height, ...(style ? { style } : {}) };
    }

    function placeholderTextForRole(role) {
        const key = String(role || '');
        if (key === 'title') return '新页面标题';
        if (key === 'subtitle') return '副标题或简要说明';
        if (key === 'section') return '章节导航';
        if (key === 'left') return '左侧要点与阐述';
        if (key === 'right') return '右侧要点与阐述';
        if (key === 'evidence') return '支撑依据与核验数据';
        if (key === 'insight') return '在此提炼核心数据结论';
        if (key === 'caption') return '在此输入图解说明与洞察';
        if (key === 'quote') return '“在此输入重点引言或核心金句”';
        if (key === 'attribution') return '—— 引述来源或负责人';
        if (key === 'summary') return '总结与成果回顾';
        if (key === 'nextSteps') return '下一步推进规划';
        if (key === 'cta') return '立即确认下阶段重点目标与行动';
        const cardMatch = /^card(\d+)$/.exec(key);
        if (cardMatch) return `核心卡片 ${cardMatch[1]}`;
        const stepMatch = /^step(\d+)$/.exec(key);
        if (stepMatch) return `第 ${stepMatch[1]} 项要点说明`;
        const itemMatch = /^item(\d+)$/.exec(key);
        if (itemMatch) return `清单要点 ${itemMatch[1]}：请补充具体说明`;
        const pillarMatch = /^pillar(\d+)$/.exec(key);
        if (pillarMatch) return `核心支柱 ${pillarMatch[1]}\n请补充对应支撑举措`;
        const quadMatch = /^quad(\d+)$/.exec(key);
        if (quadMatch) return `象限 ${quadMatch[1]}\n请补充分类特征与应对策略`;
        const layerMatch = /^layer(\d+)$/.exec(key);
        if (layerMatch) return `第 ${layerMatch[1]} 层级：请补充核心职责与内容`;
        const valMatch = /^value(\d+)$/.exec(key);
        if (valMatch) return ['92.4%', '+18.6%', '98.5分', '14天'][Number(valMatch[1]) - 1] || '100%';
        const lblMatch = /^label(\d+)$/.exec(key);
        if (lblMatch) return `关键指标说明 ${lblMatch[1]}`;
        return '在此输入页面内容';
    }

    const ENGLISH_LAYOUT_NAME_MAP = Object.freeze({
        'title slide': '封面页',
        'title and content': '标题与正文',
        'section header': '章节过渡页',
        'two content': '双栏图文',
        comparison: '方案对比',
        'title only': '仅标题页',
        blank: '空白页',
        'content with caption': '内容与说明',
        'picture with caption': '图片与说明',
        'title and vertical text': '标题与竖排正文',
        'vertical title and text': '竖排标题与正文',
        'custom layout': '自定义版式',
        custom: '自定义版式',
        default: '默认版式'
    });

    function localizeLayoutDisplayName(rawName, layoutId = '') {
        const raw = String(rawName || '').trim();
        if (raw && /[\u4e00-\u9fa5]/.test(raw)) return raw;
        const lower = raw.toLowerCase();
        if (ENGLISH_LAYOUT_NAME_MAP[lower]) return ENGLISH_LAYOUT_NAME_MAP[lower];
        const rawNorm = normalizeLayoutKind(lower);
        if (PRESENTATION_LAYOUT_LABELS[rawNorm]) return PRESENTATION_LAYOUT_LABELS[rawNorm];
        const slideLayoutMatch = /^(?:slide\s*layout|layout|master\s*layout)\s*[_#-]?\s*(\d+)$/i.exec(raw);
        if (slideLayoutMatch) return `版式 ${slideLayoutMatch[1]}`;
        const idNorm = normalizeLayoutKind(layoutId);
        if (PRESENTATION_LAYOUT_LABELS[idNorm]) return PRESENTATION_LAYOUT_LABELS[idNorm];
        if (PRESENTATION_LAYOUT_LABELS[String(layoutId || '').trim()]) return PRESENTATION_LAYOUT_LABELS[String(layoutId || '').trim()];
        return raw || '自定义版式';
    }

    function presentationLayoutLabel(layoutOrId, state, templateById) {
        if (layoutOrId && typeof layoutOrId === 'object') {
            return localizeLayoutDisplayName(layoutOrId.name, layoutOrId.legacyLayoutId || layoutOrId.id);
        }
        const id = String(layoutOrId || "").trim();
        const normalized = normalizeLayoutKind(id);
        const layouts = templateById?.(state?.active?.template?.id)?.definition?.layouts || [];
        const matched = layouts.find(layout => layout.id === id || layout.legacyLayoutId === normalized);
        if (matched) return localizeLayoutDisplayName(matched.name, matched.legacyLayoutId || matched.id);
        if (PRESENTATION_LAYOUT_LABELS[id]) return PRESENTATION_LAYOUT_LABELS[id];
        if (PRESENTATION_LAYOUT_LABELS[normalized]) return PRESENTATION_LAYOUT_LABELS[normalized];
        if (ENGLISH_LAYOUT_NAME_MAP[id.toLowerCase()]) return ENGLISH_LAYOUT_NAME_MAP[id.toLowerCase()];
        return "自定义版式";
    }

    function buildEmptySlide(index, requestedLayoutId = "title-content", state = {}, { templateById, textElement } = {}) {
        const template = templateById?.(state.active?.template?.id);
        const theme = template?.definition?.theme || state.active?.content?.theme || {};
        const colors = theme?.colors || state.active?.content?.theme?.colors || {};
        const layouts = template?.definition?.layouts || [];
        const layout = layouts.find(item => item.id === requestedLayoutId || item.legacyLayoutId === requestedLayoutId)
            || layouts.find(item => item.id === "title-content" || item.legacyLayoutId === "title-content" || item.id === "design-title-content")
            || layouts.find(item => item.legacyLayoutId !== "cover" && !/封面|cover/i.test(String(item.name || "")))
            || layouts[0] || null;
        const layoutKind = normalizeLayoutKind(layout);
        const masters = template?.definition?.masters || [];
        const master = masters.find(item => item.id === layout?.masterId) || null;
        const slideId = `slide_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const cw = Number(state.active?.content?.width || 1280);
        const ch = Number(state.active?.content?.height || 720);
        const scaleX = String(layout?.id || '').startsWith('design-') && cw !== 1280 ? cw / 1280 : 1;
        const fb = fallbackColors();
        const background = master?.background
            ? { fill: master.background.fill || colors.background || fb.white, imageAssetRef: master.background.imageAssetRef || "", opacity: master.background.opacity ?? 1, ...(master.background.pattern ? { pattern: master.background.pattern } : {}) }
            : { fill: colors.background || fb.white, imageAssetRef: "", opacity: 1 };
        const placeholders = layout?.placeholders || [];
        const layers = [...(master?.decorations || []), ...(layout?.decorations || [])].map((item, itemIndex) => {
            const cloned = deepClone(item);
            if (cloned.content?.text) { cloned.content.text = formatTemplateDecorationText(cloned.content.text, state, index); }
            const scaled = scaleLayoutGeometry(cloned, scaleX, cw, ch, { isDecoration: true });
            return {
                ...cloned,
                ...scaled,
                id: `pivotTemplate_${layout?.id || "default"}_${index + 1}_${itemIndex + 1}`,
                zIndex: Number(item.zIndex) || 1,
                locked: item.locked !== false,
                sourceRefs: []
            };
        });
        const surface = resolveSlideThemeSurface(state, { background, elements: layers });
        const editableElements = [];
        if (placeholders.length) {
            placeholders.forEach((slot, slotIndex) => {
                const scaledSlot = scaleLayoutGeometry(slot, scaleX, cw, ch, { isDecoration: false });
                if (slot.kind === "text") {
                    const isTitle = slot.role === "title";
                    const defaultText = placeholderTextForRole(slot.role);
                    const slotStyle = scaledSlot.style || slot.style || {};
                    editableElements.push({
                        ...textElement(
                            isTitle ? "title" : (slot.role || `text_${slotIndex}`),
                            scaledSlot.x,
                            scaledSlot.y,
                            scaledSlot.width,
                            scaledSlot.height,
                            defaultText,
                            {
                                fontFamily: isTitle ? surface.headingFont : surface.bodyFont,
                                fontSize: slotStyle.fontSize || (isTitle ? 32 : 18),
                                fontWeight: slotStyle.fontWeight || (isTitle ? 700 : 400),
                                color: isValidHex(slotStyle.color) ? slotStyle.color : surface.textColor,
                                align: slotStyle.align || "left",
                                verticalAlign: slotStyle.verticalAlign || "top",
                                lineHeight: slotStyle.lineHeight || 1.4,
                                ...slotStyle
                            }
                        ),
                        zIndex: 10,
                        animation: deepClone(layout?.slotAnimations?.[slot.role] || { type: "none", durationMs: 0, delayMs: 0, direction: "" })
                    });
                } else if (['image', 'chart', 'table', 'diagram'].includes(slot.kind)) {
                    const kindLabel = slot.kind === 'chart' ? '图表占位区（点击工具栏插入图表）'
                        : slot.kind === 'table' ? '表格占位区（点击工具栏插入表格）'
                            : slot.kind === 'diagram' ? '图示占位区（点击工具栏插入图示）'
                                : '图片占位区（点击工具栏插入图片）';
                    editableElements.push({
                        id: `placeholder_${slot.role || slot.kind}_${slotIndex}`,
                        type: 'shape',
                        shapeType: 'roundRect',
                        x: scaledSlot.x,
                        y: scaledSlot.y,
                        width: scaledSlot.width,
                        height: scaledSlot.height,
                        rotation: slot.rotation || 0,
                        zIndex: 9,
                        locked: false,
                        visible: true,
                        sourceRefs: [],
                        style: { fill: surface.cardSurface, stroke: surface.cardBorder, strokeWidth: 1.5, opacity: 0.92, radius: 8 }
                    });
                    editableElements.push({
                        ...textElement(`placeholder_label_${slot.role || slot.kind}_${slotIndex}`, scaledSlot.x + 16, scaledSlot.y + Math.max(0, Math.floor((scaledSlot.height - 36) / 2)), Math.max(80, scaledSlot.width - 32), 36, kindLabel, {
                            fontFamily: surface.bodyFont, fontSize: 16, fontWeight: 500, color: surface.cardTextColor, align: 'center', verticalAlign: 'middle', lineHeight: 1.3
                        }),
                        zIndex: 10,
                        animation: { type: 'none', durationMs: 0, delayMs: 0, direction: '' }
                    });
                }
            });
        } else {
            const padX = Math.round(cw * 0.0625);
            const bodyW = cw - padX * 2;
            editableElements.push(
                { ...textElement("title", padX, 50, bodyW, 56, "新页面标题", { fontFamily: surface.headingFont, fontSize: 32, fontWeight: 700, color: surface.textColor }), zIndex: 10, animation: { type: "none", durationMs: 0, delayMs: 0, direction: "" } },
                { ...textElement("body", padX + 8, 165, bodyW - 16, 445, "在此输入页面内容", { fontFamily: surface.bodyFont, fontSize: 20, color: surface.textColor }), zIndex: 10, animation: { type: "none", durationMs: 0, delayMs: 0, direction: "" } }
            );
        }
        return {
            id: slideId,
            index,
            type: layoutKind === "cover" ? "cover" : layoutKind === "section" ? "section" : "content",
            layoutId: layout?.id || "title-content",
            sectionId: "",
            background,
            transition: layout?.defaultTransition?.type && layout.defaultTransition.type !== "none" ? deepClone(layout.defaultTransition) : { type: "none", durationMs: 0, direction: "" },
            elements: [...layers, ...editableElements],
            speakerNotes: "",
            sourceRefs: []
        };
    }

    function applyLayoutToSlide(layoutId, state) {
        const slide = state.active?.content?.slides?.find(s => s.id === state.selectedSlideId) || state.active?.content?.slides?.[0];
        if (!slide) return;
        const template = state.active?.templateDefinition
            ? { ...state.active.template, definition: state.active.templateDefinition }
            : state.templates?.find(item => item.id === state.active?.template?.id);
        const importedLayout = template?.definition?.layouts?.find(layout => layout.id === layoutId);
        if (importedLayout?.placeholders?.length) {
            const hasDecorations = (importedLayout.decorations || []).some(d => d.type === 'shape');
            let editable = slide.elements.filter(element => {
                if (String(element.id || '').startsWith('pivotTemplate_')) return false;
                if (!hasDecorations) return true;
                if (element.type !== 'shape') return true;
                const id = String(element.id || '').toLowerCase();
                return !/^(?:card_\d+|card\d+|left_box|right_box|focus_box|summary_box|content_box|backdrop|box_\d+|line|cover_accent|accent_.*|header_.*|title_.*|divider.*|border_.*|rect_.*|bg_.*)$/i.test(id);
            });
            editable.forEach(el => {
                el.zIndex = Math.max(Number(el.zIndex) || 10, 10);
            });

            const theme = template?.definition?.theme || state.active?.content?.theme || {};
            const colors = theme?.colors || {};
            const cw = Number(state.active?.content?.width || 1280);
            const ch = Number(state.active?.content?.height || 720);
            const scaleX = String(importedLayout.id || '').startsWith('design-') && cw !== 1280 ? cw / 1280 : 1;
            const placeholders = importedLayout.placeholders.map(slot => ({ ...slot, ...scaleLayoutGeometry(slot, scaleX, cw, ch, { isDecoration: false }) }));
            const used = new Set();
            const placed = new Set();

            // 1. 匹配并放置主标题元素
            const titleSlot = placeholders.find(s => s.role === 'title' && s.kind === 'text');
            let titleEl = editable.find(el => el.type === 'text' && (el.id === 'title' || el.role === 'title'));
            if (!titleEl && titleSlot) {
                const texts = editable.filter(el => el.type === 'text').sort((a, b) => (b.style?.fontSize || 0) - (a.style?.fontSize || 0));
                if (texts.length && (texts[0].style?.fontSize || 0) >= 26) titleEl = texts[0];
            }
            if (titleEl && titleSlot) {
                used.add(titleSlot.id);
                placed.add(titleEl);
                titleEl.x = titleSlot.x;
                titleEl.y = titleSlot.y;
                titleEl.width = titleSlot.width;
                titleEl.height = titleSlot.height;
                titleEl.rotation = titleSlot.rotation || 0;
                if (titleSlot.style && Object.keys(titleSlot.style).length) titleEl.style = { ...titleEl.style, ...titleSlot.style };
                if (importedLayout.slotAnimations?.[titleSlot.role]) titleEl.animation = { ...importedLayout.slotAnimations[titleSlot.role] };
            }

            const remaining = editable.filter(el => !placed.has(el));
            const layoutKind = normalizeLayoutKind(importedLayout);

            if (layoutKind === 'cover') {
                const subSlot = placeholders.find(s => s.role === 'subtitle');
                if (subSlot) {
                    used.add(subSlot.id);
                    const subtitles = remaining.filter(el => el.type === 'text');
                    if (subtitles.length === 1) {
                        const el = subtitles[0]; placed.add(el);
                        el.x = subSlot.x; el.y = subSlot.y; el.width = subSlot.width; el.height = subSlot.height;
                        if (subSlot.style) el.style = { ...el.style, ...subSlot.style };
                        if (importedLayout.slotAnimations?.subtitle) el.animation = { ...importedLayout.slotAnimations.subtitle };
                    } else if (subtitles.length > 1) {
                        const gap = 4;
                        const height = Math.max(1, (subSlot.height - gap * (subtitles.length - 1)) / subtitles.length);
                        subtitles.forEach((el, idx) => {
                            placed.add(el);
                            el.x = subSlot.x; el.y = Math.min(state.active.content.height - height, subSlot.y + idx * (height + gap)); el.width = subSlot.width; el.height = height;
                            el.style = { ...el.style, ...subSlot.style, fontSize: idx ? 16 : 22, fontWeight: idx ? 400 : 600,
                                color: (idx ? colors.text : colors.primary) || el.style.color };
                            if (importedLayout.slotAnimations?.subtitle) {
                                el.animation = { ...importedLayout.slotAnimations.subtitle, delayMs: (importedLayout.slotAnimations.subtitle.delayMs || 200) + idx * 100 };
                            }
                        });
                    }
                }
            } else if (layoutKind === 'three-card' || layoutKind === 'roadmap') {
                const cardSlots = [
                    placeholders.find(s => s.role === 'card1'),
                    placeholders.find(s => s.role === 'card2'),
                    placeholders.find(s => s.role === 'card3')
                ].filter(Boolean);

                for (let i = 0; i < 3; i++) {
                    const slot = cardSlots[i];
                    if (!slot) continue;
                    used.add(slot.id);
                    const num = i + 1;
                    const cardRegex = new RegExp(`card[_-]?${num}`, 'i');
                    const cardElements = remaining.filter(el => cardRegex.test(el.id) || el.cardIndex === i);
                    const title = cardElements.find(el => /title|heading|header/i.test(el.id));
                    const body = cardElements.find(el => /body|content|text|desc/i.test(el.id)) || cardElements.find(el => el !== title);
                    const anim = importedLayout.slotAnimations?.[slot.role];

                    const cardPalette = colors.cardPalette || [
                        colors.primary || 'var(--primary, #1769AA)',
                        colors.secondary || 'var(--secondary, #5B8FF9)',
                        colors.accent || 'var(--accent, #61DDAA)',
                        'var(--warning, #D8A23A)',
                        'var(--purple, #7A5AF8)',
                        'var(--danger, #C84A4A)'
                    ];

                    if (title && body && title !== body) {
                        placed.add(title); placed.add(body);
                        const cColor = cardPalette[i % cardPalette.length];
                        title.x = slot.x; title.y = slot.y; title.width = slot.width; title.height = 38;
                        title.style = { ...title.style, fontSize: 20, fontWeight: 700, color: cColor, align: 'left', lineHeight: 1.3 };
                        body.x = slot.x; body.y = slot.y + 46; body.width = slot.width; body.height = slot.height - 46;
                        body.style = { ...body.style, fontSize: 15, fontWeight: 400, color: colors.text || 'var(--text, #344054)', align: 'left', lineHeight: 1.55 };
                        if (anim) {
                            title.animation = { ...anim };
                            body.animation = { ...anim, delayMs: (anim.delayMs || 0) + 60 };
                        }
                    } else if (cardElements.length) {
                        const single = cardElements[0];
                        placed.add(single);
                        single.x = slot.x; single.y = slot.y; single.width = slot.width; single.height = slot.height;
                        if (slot.style) single.style = { ...single.style, ...slot.style };
                        if (anim) single.animation = { ...anim };
                    }
                }
            } else if (['two-column', 'comparison', 'risk-actions', 'executive-summary'].includes(layoutKind)) {
                const leftSlot = placeholders.find(s => s.role === 'left' || s.role === 'body');
                const rightSlot = placeholders.find(s => s.role === 'right' || s.role === 'evidence');
                const cardPalette = colors.cardPalette || [
                    colors.primary || 'var(--primary, #1769AA)',
                    colors.secondary || 'var(--secondary, #5B8FF9)',
                    colors.accent || 'var(--accent, #61DDAA)',
                    'var(--warning, #D8A23A)',
                    'var(--purple, #7A5AF8)',
                    'var(--danger, #C84A4A)'
                ];
                const layoutCol = (slot, regex) => {
                    if (!slot) return;
                    used.add(slot.id);
                    const colElements = remaining.filter(el => regex.test(el.id));
                    const title = colElements.find(el => /title|heading|header/i.test(el.id));
                    const body = colElements.find(el => /body|content|text|desc/i.test(el.id)) || colElements.find(el => el !== title);
                    const anim = importedLayout.slotAnimations?.[slot.role];

                    if (title && body && title !== body) {
                        placed.add(title); placed.add(body);
                        const colColor = slot.role === 'left' ? cardPalette[0] : cardPalette[1];
                        title.x = slot.x; title.y = slot.y; title.width = slot.width; title.height = 40;
                        title.style = { ...title.style, fontSize: 22, fontWeight: 700, color: colColor, align: 'left', lineHeight: 1.3 };
                        body.x = slot.x; body.y = slot.y + 48; body.width = slot.width; body.height = slot.height - 48;
                        body.style = { ...body.style, fontSize: 17, fontWeight: 400, color: colors.text || 'var(--text, #344054)', align: 'left', lineHeight: 1.95 };
                        if (anim) {
                            title.animation = { ...anim };
                            body.animation = { ...anim, delayMs: (anim.delayMs || 0) + 60 };
                        }
                    } else if (colElements.length) {
                        const single = colElements[0];
                        placed.add(single);
                        single.x = slot.x; single.y = slot.y; single.width = slot.width; single.height = slot.height;
                        if (slot.style) single.style = { ...single.style, ...slot.style };
                        if (anim) single.animation = { ...anim };
                    }
                };
                layoutCol(leftSlot, /left|col_?1|body/i);
                layoutCol(rightSlot, /right|col_?2|evidence/i);
            } else if (layoutKind === 'title-content') {
                const bodySlot = placeholders.find(s => s.role === 'body' && s.kind === 'text');
                if (bodySlot) {
                    used.add(bodySlot.id);
                    const textElements = remaining.filter(el => el.type === 'text');
                    const points = textElements.filter(el => /point|bullet|item/i.test(el.id));
                    const notes = textElements.filter(el => /note|hint|source/i.test(el.id));
                    const regular = textElements.filter(el => !points.includes(el) && !notes.includes(el));
                    const ordered = [...points, ...regular, ...notes];
                    if (ordered.length === 1) {
                        const el = ordered[0]; placed.add(el);
                        el.x = bodySlot.x; el.y = bodySlot.y; el.width = bodySlot.width; el.height = bodySlot.height;
                        if (bodySlot.style) el.style = { ...el.style, ...bodySlot.style };
                        if (importedLayout.slotAnimations?.body) el.animation = { ...importedLayout.slotAnimations.body };
                    } else if (ordered.length > 1) {
                        const count = ordered.length;
                        const spacing = Math.min(105, Math.max(68, Math.floor((bodySlot.height - (notes.length ? 50 : 20)) / count)));
                        ordered.forEach((el, idx) => {
                            placed.add(el);
                            const isNote = notes.includes(el);
                            el.x = bodySlot.x; el.y = isNote ? (bodySlot.y + bodySlot.height - 40) : (bodySlot.y + idx * spacing);
                            el.width = bodySlot.width; el.height = isNote ? 36 : Math.min(80, spacing - 8);
                            el.style = { ...el.style, fontSize: isNote ? 14 : count <= 3 ? 22 : count <= 5 ? 19 : 17, fontWeight: isNote ? 400 : 500, lineHeight: 1.6, color: isNote ? 'var(--text-muted, #64748B)' : colors.text || 'var(--text, #1F2937)', align: 'left' };
                            if (importedLayout.slotAnimations?.body) {
                                el.animation = { ...importedLayout.slotAnimations.body, delayMs: (importedLayout.slotAnimations.body.delayMs || 150) + idx * 90 };
                            }
                        });
                    }
                }
            } else if (layoutKind === 'summary') {
                const sumSlot = placeholders.find(s => s.role === 'summary');
                const nextSlot = placeholders.find(s => s.role === 'nextSteps');
                const sumEl = remaining.find(el => /summary|recap/i.test(el.id)) || remaining.find(el => el.type === 'text' && !placed.has(el));
                if (sumEl && sumSlot) {
                    placed.add(sumEl); used.add(sumSlot.id);
                    sumEl.x = sumSlot.x; sumEl.y = sumSlot.y; sumEl.width = sumSlot.width; sumEl.height = sumSlot.height;
                    if (sumSlot.style) sumEl.style = { ...sumEl.style, ...sumSlot.style };
                    if (importedLayout.slotAnimations?.summary) sumEl.animation = { ...importedLayout.slotAnimations.summary };
                }
                const nextEl = remaining.find(el => /next|closing|action|step/i.test(el.id) && !placed.has(el)) || remaining.find(el => el.type === 'text' && !placed.has(el));
                if (nextEl && nextSlot) {
                    placed.add(nextEl); used.add(nextSlot.id);
                    nextEl.x = nextSlot.x; nextEl.y = nextSlot.y; nextEl.width = nextSlot.width; nextEl.height = nextSlot.height;
                    if (nextSlot.style) nextEl.style = { ...nextEl.style, ...nextSlot.style };
                    if (importedLayout.slotAnimations?.nextSteps) nextEl.animation = { ...importedLayout.slotAnimations.nextSteps };
                }
            } else if (layoutKind === 'image-focus') {
                const capSlot = placeholders.find(s => s.role === 'caption');
                const imgSlot = placeholders.find(s => s.role === 'image');
                const focusEl = remaining.find(el => /focus/i.test(el.id));
                const followupEl = remaining.find(el => /follow/i.test(el.id));
                if (capSlot) {
                    used.add(capSlot.id);
                    if (focusEl && followupEl && focusEl !== followupEl) {
                        placed.add(focusEl); placed.add(followupEl);
                        focusEl.x = capSlot.x; focusEl.y = capSlot.y; focusEl.width = capSlot.width; focusEl.height = 190;
                        focusEl.style = { ...focusEl.style, fontSize: 19, fontWeight: 600, lineHeight: 1.6 };
                        followupEl.x = capSlot.x; followupEl.y = capSlot.y + 210; followupEl.width = capSlot.width; followupEl.height = capSlot.height - 210;
                        followupEl.style = { ...followupEl.style, fontSize: 16, lineHeight: 1.6 };
                        if (importedLayout.slotAnimations?.caption) {
                            focusEl.animation = { ...importedLayout.slotAnimations.caption };
                            followupEl.animation = { ...importedLayout.slotAnimations.caption, delayMs: (importedLayout.slotAnimations.caption.delayMs || 150) + 120 };
                        }
                    } else {
                        const single = focusEl || followupEl || remaining.find(el => el.type === 'text' && !placed.has(el));
                        if (single) {
                            placed.add(single); single.x = capSlot.x; single.y = capSlot.y; single.width = capSlot.width; single.height = capSlot.height;
                            if (capSlot.style) single.style = { ...single.style, ...capSlot.style };
                            if (importedLayout.slotAnimations?.caption) single.animation = { ...importedLayout.slotAnimations.caption };
                        }
                    }
                }
                const imgEl = remaining.find(el => el.type === 'image' && !placed.has(el));
                if (imgEl && imgSlot) {
                    placed.add(imgEl); used.add(imgSlot.id);
                    imgEl.x = imgSlot.x; imgEl.y = imgSlot.y; imgEl.width = imgSlot.width; imgEl.height = imgSlot.height;
                    if (importedLayout.slotAnimations?.image) imgEl.animation = { ...importedLayout.slotAnimations.image };
                }
            } else if (layoutKind === 'quote') {
                const quoteSlot = placeholders.find(s => s.role === 'quote');
                const attrSlot = placeholders.find(s => s.role === 'attribution');
                const quoteEl = remaining.find(el => /quote/i.test(el.id) && el.id !== 'quote_mark') || remaining.find(el => el.type === 'text' && (el.content?.text || '').length > 30 && !placed.has(el));
                if (quoteEl && quoteSlot) {
                    placed.add(quoteEl); used.add(quoteSlot.id);
                    quoteEl.x = quoteSlot.x; quoteEl.y = quoteSlot.y; quoteEl.width = quoteSlot.width; quoteEl.height = quoteSlot.height;
                    if (quoteSlot.style) quoteEl.style = { ...quoteEl.style, ...quoteSlot.style };
                    if (importedLayout.slotAnimations?.quote) quoteEl.animation = { ...importedLayout.slotAnimations.quote };
                }
                const attrEl = remaining.find(el => /attr|author|speaker|note|source/i.test(el.id) && !placed.has(el)) || remaining.find(el => el.type === 'text' && !placed.has(el));
                if (attrEl && attrSlot) {
                    placed.add(attrEl); used.add(attrSlot.id);
                    attrEl.x = attrSlot.x; attrEl.y = attrSlot.y; attrEl.width = attrSlot.width; attrEl.height = attrSlot.height;
                    if (attrSlot.style) attrEl.style = { ...attrEl.style, ...attrSlot.style };
                    if (importedLayout.slotAnimations?.attribution) attrEl.animation = { ...importedLayout.slotAnimations.attribution };
                }
                editable = editable.filter(el => el.id !== 'quote_mark');
            }

            remaining.forEach(el => {
                if (placed.has(el)) return;
                const exact = placeholders.find(item => !used.has(item.id) && item.kind === el.type && (item.role === el.id || item.role === el.role));
                const slot = exact || placeholders.find(item => !used.has(item.id) && item.kind === el.type && item.role !== 'title');
                if (!slot) return;
                used.add(slot.id); placed.add(el);
                el.x = slot.x; el.y = slot.y; el.width = slot.width; el.height = slot.height; el.rotation = slot.rotation || 0;
                if (el.type === 'text' && slot.style && Object.keys(slot.style).length) el.style = { ...el.style, ...slot.style };
                if (slot.role && importedLayout.slotAnimations?.[slot.role]) el.animation = { ...importedLayout.slotAnimations[slot.role] };
            });

            // 仅在插槽未分配内容元素时插入占位符
            const masters = template?.definition?.masters || [];
            const master = masters.find(item => item.id === importedLayout.masterId) || null;
            const slideIndex = Math.max(0, state.active?.content?.slides?.indexOf(slide) ?? 0);
            const layers = [...(master?.decorations || []), ...(importedLayout.decorations || [])].map((item, itemIndex) => {
                const cloned = JSON.parse(JSON.stringify(item));
                if (cloned.content?.text) { cloned.content.text = formatTemplateDecorationText(cloned.content.text, state, slideIndex); }
                const scaled = scaleLayoutGeometry(cloned, scaleX, cw, ch, { isDecoration: true });
                return {
                    ...cloned,
                    ...scaled,
                    id: `pivotTemplate_${importedLayout.id || 'default'}_${slideIndex + 1}_${itemIndex + 1}`,
                    zIndex: Number(item.zIndex) || 1,
                    locked: item.locked !== false,
                    sourceRefs: []
                };
            });
            const fb = fallbackColors();
            const nextBg = master?.background ? {
                fill: master.background.fill || slide.background?.fill || theme?.colors?.background || fb.white,
                imageAssetRef: master.background.imageAssetRef || '',
                opacity: master.background.opacity ?? 1,
                ...(master.background.pattern ? { pattern: master.background.pattern } : {})
            } : slide.background;
            const surface = resolveSlideThemeSurface(state, { background: nextBg, elements: layers });

            placeholders.forEach(slot => {
                if (used.has(slot.id)) return;
                if (slot.kind === 'text') {
                    const placeholderText = placeholderTextForRole(slot.role);
                    const slotStyle = slot.style || {};
                    const newElem = {
                        id: slot.role && !editable.some(item => item.id === slot.role) ? slot.role : `text_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                        type: 'text',
                        x: slot.x,
                        y: slot.y,
                        width: slot.width,
                        height: slot.height,
                        rotation: slot.rotation || 0,
                        zIndex: 10,
                        locked: false,
                        visible: true,
                        sourceRefs: [],
                        content: { text: placeholderText },
                        style: {
                            fontFamily: slot.role === 'title' ? surface.headingFont : surface.bodyFont,
                            fontSize: slotStyle.fontSize || 18,
                            fontWeight: slotStyle.fontWeight || 400,
                            color: isValidHex(slotStyle.color) ? slotStyle.color : surface.textColor,
                            align: slotStyle.align || 'left',
                            verticalAlign: slotStyle.verticalAlign || 'top',
                            lineHeight: slotStyle.lineHeight || 1.5,
                            italic: false,
                            underline: false,
                            bullet: false,
                            padding: 0,
                            ...slotStyle
                        },
                        animation: { type: 'none', durationMs: 0, delayMs: 0, direction: '' }
                    };
                    used.add(slot.id);
                    editable.push(newElem);
                }
            });
            if (master?.background) {
                slide.background = nextBg;
            }
            slide.elements = [...layers, ...editable];
            slide.type = layoutKind === 'cover' ? 'cover' : layoutKind === 'section' ? 'section' : 'content';
            slide.layoutId = layoutId;
            return;
        }
        const cw = Number(state.active?.content?.width || 1280);
        const padX = Math.round(cw * 0.0625);
        const contentW = cw - padX * 2;
        const gutter = Math.round(cw * 0.022);
        const textElements = slide.elements.filter(element => element.type === 'text').sort((a, b) => (b.style?.fontSize || 0) - (a.style?.fontSize || 0));
        const title = textElements[0];
        const body = textElements.filter(element => element !== title);
        const nonTitle = slide.elements.filter(element => element !== title);
        if (layoutId === 'cover' && title) {
            title.x = padX; title.y = 205; title.width = contentW; title.height = 96; title.style.align = 'center';
            const subW = Math.round(contentW * 0.82);
            body.forEach((element, index) => { element.x = Math.round((cw - subW) / 2); element.y = 345 + index * 72; element.width = subW; element.height = 54; if (element.type === 'text') element.style.align = 'center'; });
        }
        if (layoutId === 'section' && title) { title.x = padX + 20; title.y = 280; title.width = Math.max(200, contentW - 40); title.height = 100; title.style.align = 'center'; title.style.fontSize = Math.max(36, title.style.fontSize); }
        if (layoutId === 'title-content' && title) {
            title.x = padX; title.y = 50; title.width = contentW; title.height = 56; title.style.align = 'left';
            body.forEach((element, index) => { element.x = padX + 8; element.y = 165 + index * 120; element.width = Math.max(120, contentW - 16); element.height = index ? 150 : 390; });
        }
        if (layoutId === 'two-column' && title) {
            title.x = padX; title.y = 50; title.width = contentW; title.height = 56;
            const colW = Math.floor((contentW - gutter) / 2);
            nonTitle.forEach((element, index) => { const column = index % 2; const row = Math.floor(index / 2); element.x = padX + column * (colW + gutter); element.y = 165 + row * 250; element.width = colW; element.height = 220; });
        }
        if (layoutId === 'three-card' && title) {
            title.x = padX; title.y = 50; title.width = contentW; title.height = 56;
            const cardW = Math.floor((contentW - gutter * 2) / 3);
            nonTitle.forEach((element, index) => { element.x = padX + (index % 3) * (cardW + gutter); element.y = 165 + Math.floor(index / 3) * 240; element.width = cardW; element.height = 210; });
        }
        if (layoutId === 'image-focus' && title) {
            title.x = padX; title.y = 50; title.width = contentW; title.height = 56;
            const leftW = Math.round(contentW * 0.36);
            const rightW = contentW - leftW - gutter;
            nonTitle.forEach((element, index) => { element.x = index === 0 ? padX : padX + leftW + gutter; element.y = index === 0 ? 165 : 155; element.width = index === 0 ? leftW : rightW; element.height = index === 0 ? 445 : 465; });
        }
        if ((layoutId === 'chart' || layoutId === 'table') && title) {
            title.x = padX; title.y = 50; title.width = contentW; title.height = 56;
            const leftW = Math.round(contentW * 0.28);
            const rightW = contentW - leftW - gutter;
            nonTitle.forEach((element, index) => { element.x = index === 0 ? padX : padX + leftW + gutter; element.y = index === 0 ? 165 : 155; element.width = index === 0 ? leftW : rightW; element.height = index === 0 ? 445 : 465; });
        }
        if (layoutId === 'quote') {
            if (title) { title.x = padX; title.y = 50; title.width = contentW; title.height = 56; }
            const qW = Math.round(contentW * 0.8);
            nonTitle.forEach((element, index) => { element.x = Math.round((cw - qW) / 2); element.y = 200 + index * 200; element.width = qW; element.height = 170; if (element.type === 'text') element.style.align = 'center'; });
        }
        if (layoutId === 'summary' && title) {
            title.x = padX; title.y = 50; title.width = contentW; title.height = 56;
            nonTitle.forEach((element, index) => { element.x = padX + 8; element.y = 160 + index * 160; element.width = Math.max(120, contentW - 16); element.height = 125; });
        }
        slide.layoutId = layoutId;
    }

    function renderPresentationTextWithSvgIcons(container, rawText, style = {}, zoom = 1) {
        const mod = window.Pivot?.moduleApi?.('apps.presentations.textIcons');
        if (mod?.renderPresentationTextWithSvgIcons) return mod.renderPresentationTextWithSvgIcons(container, rawText, style, zoom);
        container.textContent = String(rawText || '');
    }

    window.Pivot?.exposeModule?.('apps.presentations.templates', {
        PRESENTATION_LAYOUT_LABELS,
        localizeLayoutDisplayName,
        resolveSlideThemeSurface,
        applyLayoutToSlide,
        buildEmptySlide,
        presentationLayoutLabel,
        ready: true,
        renderTemplatePanel,
        saveAsTemplate,
        submitCurrentTemplateReview,
        reviewCurrentTemplate,
        exportCurrentTemplate,
        downloadCurrentTemplateSource,
        reparseCurrentTemplateSource,
        importTemplatePackage,
        cancelTemplateImport,
        renderTemplates,
        handleTemplateClick,
        renderPresentationTextWithSvgIcons
    });
})();
