(function () {
    if (window.Pivot?.moduleApi?.('apps.presentations.design')?.ready) return;
    function reviewMessage(state) {
        const review = state.active?.validation?.visualReview;
        if (!review || review.status === 'not_requested') return '尚未进行视觉模型复核。';
        if (review.localRevision !== state.editRevision || review.localVersion !== state.active.version) return '文稿已变化，之前的视觉复核结果仅供参考，请重新复核。';
        return review.message;
    }
    function generationMessage(proposal = {}) {
        const pages = proposal.generatedPages || proposal.presentation?.slides?.length || 0;
        const split = proposal.plannedPages && pages > proposal.plannedPages ? `（大纲 ${proposal.plannedPages} 页，已完整保留内容拆页）` : '';
        const warnings = Array.isArray(proposal.warnings) ? proposal.warnings.filter(Boolean).length : 0;
        return `AI 初稿已生成，共 ${pages} 页${split}。${warnings ? `另有 ${warnings} 项提示，请在画布中核对。` : '可继续在画布中编辑。'}`;
    }
    function issueKeyOf(issue = {}) {
        return issue.key || `${String(issue.code || '')}::${String(issue.slideId || '')}::${String(issue.elementId || '')}`;
    }
    function elementPreviewLabel(state, issue) {
        if (!issue?.slideId || !issue?.elementId) return '';
        const slide = (state.active?.content?.slides || []).find(item => item.id === issue.slideId);
        if (!slide) return '';
        const firstId = String(issue.elementId).split(',')[0].trim();
        const element = (slide.elements || []).find(item => item.id === firstId);
        if (!element) return '';
        const raw = String(element.content?.text || element.title || element.alt || element.filename || '').replace(/\s+/g, ' ').trim();
        if (!raw) return '';
        return raw.length > 16 ? raw.slice(0, 16) + '…' : raw;
    }
    function formatAckTime(value) {
        if (!value) return '';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return String(value).slice(0, 16);
        const pad = n => String(n).padStart(2, '0');
        return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    function levelLabel(level) {
        return level === 'blocking' ? '阻断' : level === 'warning' ? '建议' : '提示';
    }
    function canEditIssues(state, helpers) {
        if (typeof helpers?.canEdit === 'function') return Boolean(helpers.canEdit());
        if (state.active?.isOwner === false && state.active?.collaboratorRole !== 'editor') return false;
        return true;
    }
    function syncIssueSummary(validation) {
        if (!validation) return;
        const active = Array.isArray(validation.issues) ? validation.issues : [];
        const acknowledged = Array.isArray(validation.acknowledgedIssues) ? validation.acknowledgedIssues : [];
        const blocking = active.filter(item => item.level === 'blocking').length;
        const warnings = active.filter(item => item.level === 'warning').length;
        const info = active.length - blocking - warnings;
        validation.summary = {
            ...(validation.summary || {}),
            blocking,
            warnings,
            info,
            acknowledged: acknowledged.length
        };
        validation.status = blocking ? 'blocked' : warnings ? 'warning' : 'passed';
    }
    async function acknowledgeIssue(issue, state, helpers) {
        const effectiveHelpers = helpers || activeDesignContext?.helpers || {};
        if (!state.active?.content || !canEditIssues(state, effectiveHelpers)) {
            effectiveHelpers.toast?.('当前文稿只读，无法标记人工核验结果。', 'warning');
            return false;
        }
        if (issue.dismissable === false) {
            effectiveHelpers.toast?.('该问题属于素材缺失、渲染异常或涉密风险，请修复后再检查。', 'warning');
            return false;
        }
        const promptFn = window.Pivot?.legacy?.showInputPrompt;
        const reason = typeof promptFn === 'function'
            ? await promptFn({
                title: '标记为人工核验无误',
                message: `${slideLabel(state, issue.slideId)} · ${issue.message}\n可填写核验说明（留空默认“人工核验无误”）。修改该元素后将自动重新检查。`,
                value: '人工核验显示正常',
                required: false,
                maxLength: 300,
                okText: '确认无误',
                width: 480
            })
            : '人工核验显示正常';
        if (reason === null) return false;
        const key = issueKeyOf(issue);
        const targetDigest = issue.targetDigest || '';
        if (!targetDigest) {
            effectiveHelpers.toast?.('当前检查结果缺少对象摘要，请先点击“立即体检”后再标记。', 'warning');
            return false;
        }
        const note = String(reason || '').trim() || '人工核验无误';
        const verifiedAt = new Date().toISOString();
        const verifiedBy = String(window.Pivot?.legacy?.currentUser?.id || window.Pivot?.legacy?.currentUser?.username || '');
        const metadata = state.active.content.metadata || (state.active.content.metadata = {});
        const existing = Array.isArray(metadata.issueAcknowledgements) ? metadata.issueAcknowledgements : [];
        const prevAcks = existing.slice();
        const prevValidation = state.active.validation ? JSON.parse(JSON.stringify(state.active.validation)) : state.active.validation;
        const record = {
            key,
            code: String(issue.code || ''),
            slideId: String(issue.slideId || ''),
            elementId: String(issue.elementId || ''),
            targetDigest,
            reason: note,
            verifiedAt,
            verifiedBy
        };
        metadata.issueAcknowledgements = [...existing.filter(item => item.key !== key), record];
        // 本地同步移动状态，保存完成后再由后端校验结果覆写为权威数据。
        const moveFrom = target => {
            if (!target || !Array.isArray(target.issues)) return;
            const matched = target.issues.find(item => issueKeyOf(item) === key);
            if (!matched) return;
            target.issues = target.issues.filter(item => issueKeyOf(item) !== key);
            const prevAck = Array.isArray(target.acknowledgedIssues) ? target.acknowledgedIssues : [];
            target.acknowledgedIssues = [
                ...prevAck.filter(item => issueKeyOf(item) !== key),
                { ...matched, acknowledgement: { reason: note, verifiedAt, verifiedBy, targetDigest } }
            ];
            syncIssueSummary(target);
        };
        moveFrom(state.active.validation);
        moveFrom(state.active.validation?.productionReview);
        try {
            if (typeof effectiveHelpers.saveActive === 'function') {
                state.dirty = true;
                await effectiveHelpers.saveActive({ force: true, note: '人工核验检查项' });
            } else {
                effectiveHelpers.recordHistory?.();
            }
        } catch (error) {
            if (prevAcks.length) metadata.issueAcknowledgements = prevAcks;
            else delete metadata.issueAcknowledgements;
            state.active.validation = prevValidation;
            if (typeof effectiveHelpers.renderIssues === 'function') effectiveHelpers.renderIssues();
            else renderDesignIssues(state, effectiveHelpers);
            throw error;
        }
        if (typeof effectiveHelpers.saveActive === 'function') effectiveHelpers.recordHistory?.();
        if (typeof effectiveHelpers.renderIssues === 'function') effectiveHelpers.renderIssues();
        else renderDesignIssues(state, effectiveHelpers);
        effectiveHelpers.toast?.('已标记为人工核验无误；该对象修改后将自动重新检查。', 'success');
        return true;
    }
    async function restoreIssue(issue, state, helpers) {
        const effectiveHelpers = helpers || activeDesignContext?.helpers || {};
        if (!state.active?.content || !canEditIssues(state, effectiveHelpers)) {
            effectiveHelpers.toast?.('当前文稿只读，无法恢复检查项。', 'warning');
            return false;
        }
        const key = issueKeyOf(issue);
        const metadata = state.active.content.metadata || {};
        const existing = Array.isArray(metadata.issueAcknowledgements) ? metadata.issueAcknowledgements : [];
        const prevAcks = existing.slice();
        const prevValidation = state.active.validation ? JSON.parse(JSON.stringify(state.active.validation)) : state.active.validation;
        metadata.issueAcknowledgements = existing.filter(item => item.key !== key);
        if (!metadata.issueAcknowledgements.length) delete metadata.issueAcknowledgements;
        const moveBack = target => {
            if (!target || !Array.isArray(target.acknowledgedIssues)) return;
            const matched = target.acknowledgedIssues.find(item => issueKeyOf(item) === key);
            if (!matched) return;
            target.acknowledgedIssues = target.acknowledgedIssues.filter(item => issueKeyOf(item) !== key);
            const { acknowledgement: _ignored, ...rest } = matched;
            target.issues = [...(target.issues || []), rest];
            syncIssueSummary(target);
        };
        moveBack(state.active.validation);
        moveBack(state.active.validation?.productionReview);
        try {
            if (typeof effectiveHelpers.saveActive === 'function') {
                state.dirty = true;
                await effectiveHelpers.saveActive({ force: true, note: '恢复检查项' });
            } else {
                effectiveHelpers.recordHistory?.();
            }
        } catch (error) {
            if (prevAcks.length) metadata.issueAcknowledgements = prevAcks;
            else delete metadata.issueAcknowledgements;
            state.active.validation = prevValidation;
            if (typeof effectiveHelpers.renderIssues === 'function') effectiveHelpers.renderIssues();
            else renderDesignIssues(state, effectiveHelpers);
            throw error;
        }
        if (typeof effectiveHelpers.saveActive === 'function') effectiveHelpers.recordHistory?.();
        if (typeof effectiveHelpers.renderIssues === 'function') effectiveHelpers.renderIssues();
        else renderDesignIssues(state, effectiveHelpers);
        effectiveHelpers.toast?.('已恢复该检查项。', 'success');
        return true;
    }
    function renderDesignIssues(state, helpers) {
        const effectiveHelpers = helpers || activeDesignContext?.helpers || {};
        const list = document.getElementById('presentation-issues-list'); if (!list) return;
        list.replaceChildren();
        const issues = state.active?.validation?.issues || [];
        const acknowledged = state.active?.validation?.acknowledgedIssues || [];
        const editable = canEditIssues(state, effectiveHelpers);
        const note = document.createElement('div'); note.className = 'presentation-empty-note'; note.textContent = reviewMessage(state); list.appendChild(note);
        const production = state.active?.validation?.productionReview;
        if (production) {
            const summary = document.createElement('div'); summary.className = 'presentation-evidence-card';
            const current = production.localRevision === state.editRevision && production.localVersion === state.active.version;
            const ackPart = production.summary?.acknowledged ? `、${production.summary.acknowledged}项已人工核验` : '';
            summary.textContent = current ? `交付检查：${production.summary.blocking}项阻断、${production.summary.warnings}项建议${ackPart}；原生文件${production.checks.native.status === 'passed' ? '核验通过' : '尚未通过'}。${production.scope}` : '文稿已变化，交付检查报告仅对应旧版本，请重新检查。';
            list.appendChild(summary);
        }
        if (!issues.length && !acknowledged.length) {
            const empty = document.createElement('div'); empty.className = 'presentation-empty-note'; empty.textContent = '暂无问题。导出前仍可再次执行质量检查。'; list.appendChild(empty); return;
        }
        if (!issues.length && acknowledged.length) {
            const empty = document.createElement('div'); empty.className = 'presentation-empty-note'; empty.textContent = `当前无待处理问题（另有 ${acknowledged.length} 项已人工核验无误）。`; list.appendChild(empty);
        }
        for (const issue of issues) {
            const level = issue.level || 'info';
            const item = el('div', `presentation-issue presentation-issue-card is-${level}`);
            item.dataset.presentationIssueSlide = issue.slideId || '';
            item.dataset.presentationIssueElement = issue.elementId || '';
            const meta = el('div', 'presentation-issue-meta');
            meta.append(
                el('span', `presentation-deck-task-badge is-${level === 'blocking' ? 'blocked' : level === 'warning' ? 'warning' : 'muted'}`, levelLabel(level)),
                el('span', 'presentation-issue-slide-tag', slideLabel(state, issue.slideId))
            );
            const targetText = elementPreviewLabel(state, issue);
            if (targetText) meta.appendChild(el('span', 'presentation-issue-target', targetText));
            const title = el('strong', '', issue.message);
            const tip = el('span', 'presentation-issue-tip', issue.suggestion || '');
            item.append(meta, title);
            if (issue.suggestion) item.appendChild(tip);
            const rowActions = el('div', 'presentation-issue-card-actions');
            const locateBtn = el('button', 'presentation-issue-mini-btn', '定位');
            locateBtn.type = 'button';
            locateBtn.dataset.presentationIssueSlide = issue.slideId || '';
            locateBtn.dataset.presentationIssueElement = issue.elementId || '';
            rowActions.appendChild(locateBtn);
            if (editable && issue.dismissable !== false) {
                const ackBtn = el('button', 'presentation-issue-mini-btn is-verify', '人工核验无误');
                ackBtn.type = 'button';
                ackBtn.addEventListener('click', event => {
                    event.stopPropagation();
                    void acknowledgeIssue(issue, state, effectiveHelpers).catch(error => effectiveHelpers.toast?.(error.message || '标记失败。', 'error'));
                });
                rowActions.appendChild(ackBtn);
            }
            item.appendChild(rowActions);
            list.appendChild(item);
        }
        if (acknowledged.length) {
            const section = el('details', 'presentation-acknowledged-section');
            const summary = el('summary', 'presentation-acknowledged-summary', `已人工核验无误（${acknowledged.length} 项）`);
            const body = el('div', 'presentation-acknowledged-list');
            for (const issue of acknowledged) {
                const row = el('div', 'presentation-acknowledged-item');
                const meta = el('div', 'presentation-issue-meta');
                meta.append(
                    el('span', 'presentation-deck-task-badge is-passed', '已核验'),
                    el('span', 'presentation-issue-slide-tag', slideLabel(state, issue.slideId))
                );
                const targetText = elementPreviewLabel(state, issue);
                if (targetText) meta.appendChild(el('span', 'presentation-issue-target', targetText));
                row.append(meta, el('strong', '', issue.message || ''));
                const ack = issue.acknowledgement || {};
                const ackDetail = [ack.reason || '人工核验无误', formatAckTime(ack.verifiedAt)].filter(Boolean).join(' · ');
                row.appendChild(el('span', 'presentation-issue-tip', ackDetail));
                const actions = el('div', 'presentation-issue-card-actions');
                if (issue.slideId) {
                    const locateBtn = el('button', 'presentation-issue-mini-btn', '定位');
                    locateBtn.type = 'button';
                    locateBtn.dataset.presentationIssueSlide = issue.slideId || '';
                    locateBtn.dataset.presentationIssueElement = issue.elementId || '';
                    actions.appendChild(locateBtn);
                }
                if (editable) {
                    const restoreBtn = el('button', 'presentation-issue-mini-btn is-restore', '恢复检查');
                    restoreBtn.type = 'button';
                    restoreBtn.addEventListener('click', event => {
                        event.stopPropagation();
                        void restoreIssue(issue, state, effectiveHelpers).catch(error => effectiveHelpers.toast?.(error.message || '恢复失败。', 'error'));
                    });
                    actions.appendChild(restoreBtn);
                }
                row.appendChild(actions);
                body.appendChild(row);
            }
            section.append(summary, body);
            list.appendChild(section);
        }
    }
    async function runVisualReview(state, helpers) {
        const { requirePresentationAiModel, beginAiRequest, endAiRequest, saveActive, activeContent, requestJson, aiJsonOptions, switchPanel, renderIssues, toast, isAiAbort } = helpers;
        if (!state.active?.id) return;
        const model = requirePresentationAiModel(); if (!model) return;
        const controller = beginAiRequest(), button = document.getElementById('presentation-visual-review-btn');
        button?.setAttribute('disabled', 'disabled');
        try {
            if (state.dirty) await saveActive();
            const activeId = state.active.id, revision = state.editRevision;
            const slideIndex = activeContent().slides.findIndex(slide => slide.id === state.selectedSlideId);
            const data = await requestJson(`/api/apps/presentations/${encodeURIComponent(activeId)}/visual-review`, aiJsonOptions({ model, slideIndex }, controller));
            if (state.active?.id !== activeId || state.editRevision !== revision) { toast('文稿已变化，请重新复核当前内容。', 'warning'); return; }
            const previous = state.active.validation || { issues: [] };
            state.active.validation = { ...previous, visualReview: { ...data.review, localRevision: state.editRevision, localVersion: state.active.version }, issues: [...(previous.issues || []).filter(issue => !(String(issue.code).startsWith('VISUAL_') && issue.slideId === data.review.slideId)), ...(data.review.issues || [])] };
            const toastType = data.review.status === 'passed' ? 'success' : 'warning';
            switchPanel('issues'); renderIssues(); toast(data.review.message, toastType);
        } catch (error) { if (!isAiAbort(error, controller)) throw error; }
        finally { endAiRequest(controller); button?.removeAttribute('disabled'); }
    }
    const running = task => ['working', 'input_required'].includes(task?.status);
    const taskUrl = (id, taskId = '') => `/api/apps/presentations/${encodeURIComponent(id)}/design-tasks${taskId ? '/' + encodeURIComponent(taskId) : ''}`;
    const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const STATUS_LABELS = { passed: '已通过', warning: '有建议', blocked: '未通过', not_checked: '未检查', stale: '已过期', incomplete: '未完成' };
    const STATUS_TONES = { passed: 'passed', warning: 'warning', blocked: 'blocked', not_checked: 'muted', stale: 'warning', incomplete: 'warning' };
    function el(tag, className = '', text = '') {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text) node.textContent = text;
        return node;
    }
    function slideLabel(state, slideId) {
        if (!slideId) return '整稿';
        const slides = state.active?.content?.slides || [];
        const index = slides.findIndex(slide => slide.id === slideId);
        return index >= 0 ? `第 ${index + 1} 页` : '指定页面';
    }
    function formatReportTime(value) {
        if (!value) return '';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return String(value).slice(0, 16);
        const pad = n => String(n).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }
    function deckTaskBadge(task) {
        if (task.stale) return { text: '已过期', tone: 'warning' };
        if (running(task)) return { text: '检查中', tone: 'working' };
        if (task.status === 'cancelled') return { text: '已取消', tone: 'muted' };
        if (task.status === 'failed' || task.error) return { text: '未完成', tone: 'blocked' };
        const production = task.result?.productionReview;
        if (production?.summary) {
            if (production.summary.blocking > 0) return { text: `${production.summary.blocking} 项阻断`, tone: 'blocked' };
            if (production.summary.warnings > 0) return { text: `${production.summary.warnings} 项建议`, tone: 'warning' };
            return { text: '核验通过', tone: 'passed' };
        }
        if (task.result?.proposal) return { text: '有优化建议', tone: 'working' };
        const visualStatus = task.result?.visualStatus;
        if (visualStatus) return { text: STATUS_LABELS[visualStatus] || '已完成', tone: STATUS_TONES[visualStatus] || 'muted' };
        return { text: '已完成', tone: 'passed' };
    }
    function openDeckReportModal(task, state, helpers) {
        if (!document.body) { helpers.switchPanel?.('issues'); return; }
        document.getElementById('presentation-deck-report-modal')?.remove();
        const production = task.result?.productionReview || null;
        const reviews = Array.isArray(task.result?.reviews) ? task.result.reviews : [];
        const getActiveIssues = () => production?.issues || reviews.flatMap(review => review.issues || []) || state.active?.validation?.issues || [];
        const getAcknowledgedIssues = () => production?.acknowledgedIssues || state.active?.validation?.acknowledgedIssues || [];
        let allIssues = getActiveIssues();
        let acknowledgedIssues = getAcknowledgedIssues();
        let blockingCount = production?.summary?.blocking ?? allIssues.filter(item => item.level === 'blocking').length;
        let warningCount = production?.summary?.warnings ?? allIssues.filter(item => item.level === 'warning').length;
        const slideCount = production?.summary?.slides ?? (reviews.length || state.active?.content?.slides?.length || 0);

        const overlay = el('div', 'modal-overlay presentation-deck-report-overlay');
        overlay.id = 'presentation-deck-report-modal';
        const dialog = el('section', 'workspace-modal presentation-deck-report-dialog');
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-label', '整稿检查结果');

        const close = () => {
            document.removeEventListener('keydown', onKeydown);
            overlay.remove();
        };
        const onKeydown = event => { if (event.key === 'Escape') close(); };
        document.addEventListener('keydown', onKeydown);
        // 整稿检查结果弹窗点击弹窗外遮罩层不执行操作也不关闭。
        overlay.addEventListener('click', event => { if (event.target === overlay) event.stopPropagation(); });

        const head = el('div', 'presentation-create-dialog-head presentation-deck-report-head');
        const titleRow = el('div', 'presentation-create-dialog-title-row');
        const titleGroup = el('div', 'presentation-create-dialog-title-group');
        const checkedTime = formatReportTime(production?.checkedAt || task.completedAt || task.updatedAt);
        titleGroup.append(
            el('h3', '', production ? '整稿交付检查报告' : '整稿视觉复核报告'),
            el('p', '', checkedTime ? `检查时间：${checkedTime}${production?.scope ? ` · ${production.scope}` : ''}` : (production?.scope || task.result?.message || '查看本次整稿检查的各维度状态与问题明细。'))
        );
        const closeTopBtn = el('button', 'btn-secondary workspace-modal-close', '关闭');
        closeTopBtn.type = 'button';
        closeTopBtn.addEventListener('click', close);
        titleRow.append(titleGroup, closeTopBtn);
        head.appendChild(titleRow);

        const body = el('div', 'workspace-modal-body presentation-deck-report-body');

        // 概览指标
        const stats = el('div', 'presentation-deck-report-stats');
        const renderStats = () => {
            stats.replaceChildren();
            const conclusion = blockingCount > 0 ? { text: '存在阻断', tone: 'blocked' } : warningCount > 0 ? { text: '存在建议', tone: 'warning' } : { text: '核验通过', tone: 'passed' };
            for (const [label, value, tone] of [
                ['检查页数', `${slideCount} 页`, 'muted'],
                ['阻断项', `${blockingCount} 项`, blockingCount > 0 ? 'blocked' : 'passed'],
                ['优化建议', `${warningCount} 项`, warningCount > 0 ? 'warning' : 'passed'],
                ['整体结论', conclusion.text, conclusion.tone]
            ]) {
                const card = el('div', `presentation-deck-report-stat is-${tone}`);
                card.append(el('span', 'presentation-deck-report-stat-label', label), el('strong', 'presentation-deck-report-stat-val', value));
                stats.appendChild(card);
            }
        };
        renderStats();
        body.appendChild(stats);

        // 交付检查维度明细
        if (production?.checks) {
            const section = el('section', 'presentation-deck-report-section');
            section.appendChild(el('h4', 'presentation-deck-report-section-title', '核验范围与维度状态'));
            const grid = el('div', 'presentation-deck-report-checks');
            const checks = production.checks;
            const missingAssets = (checks.assets || []).filter(item => item.status !== 'available').length;
            const rows = [
                {
                    name: '结构与字体测量',
                    status: checks.layout?.status || 'passed',
                    detail: checks.layout?.textMeasurement === 'measured' ? '已完成真实字体与版面容量测量' : '已完成基础版面与结构检查'
                },
                {
                    name: '原生 PPTX 回读核验',
                    status: checks.native?.status || 'not_checked',
                    detail: checks.native?.message || (checks.native?.status === 'passed' ? '导出 PPTX 内部对象与结构核验通过' : '原生导出文件存在阻断项，请核对下方明细')
                },
                {
                    name: '视觉模型复核',
                    status: checks.visual?.status || 'not_checked',
                    detail: checks.visual?.status === 'not_checked'
                        ? '尚未执行整稿视觉模型复核'
                        : checks.visual?.status === 'stale'
                            ? '文稿已修改，之前的视觉复核已过期'
                            : `已复核 ${checks.visual?.checkedSlides || 0} / ${slideCount} 页`
                },
                {
                    name: '办公软件渲染核验',
                    status: checks.office?.status || 'not_checked',
                    detail: checks.office?.message || '尚未针对最终文件执行办公软件渲染核验'
                },
                {
                    name: '素材与字体可用性',
                    status: missingAssets > 0 ? 'blocked' : 'passed',
                    detail: (checks.assets || []).length
                        ? (missingAssets > 0 ? `共 ${checks.assets.length} 项引用，其中 ${missingAssets} 项缺失` : `共 ${checks.assets.length} 项引用均可用`)
                        : '当前文稿无外部素材引用'
                },
                {
                    name: '字号可读性标准',
                    status: allIssues.some(item => item.code === 'PRODUCTION_READABILITY') ? 'warning' : 'passed',
                    detail: `目标最小正文字号：${production.summary?.minimumBodyFontPt || 18} 磅`
                }
            ];
            for (const row of rows) {
                const item = el('div', 'presentation-deck-report-check-item');
                const top = el('div', 'presentation-deck-report-check-top');
                top.append(
                    el('strong', '', row.name),
                    el('span', `presentation-deck-task-badge is-${STATUS_TONES[row.status] || 'muted'}`, STATUS_LABELS[row.status] || row.status)
                );
                item.append(top, el('p', '', row.detail));
                grid.appendChild(item);
            }
            section.appendChild(grid);
            body.appendChild(section);
        }

        // 逐页视觉复核记录
        if (reviews.length) {
            const section = el('section', 'presentation-deck-report-section');
            section.appendChild(el('h4', 'presentation-deck-report-section-title', `逐页视觉复核记录（共 ${reviews.length} 页）`));
            const list = el('div', 'presentation-deck-report-reviews');
            for (const review of reviews) {
                const row = el('div', 'presentation-deck-report-check-item');
                const top = el('div', 'presentation-deck-report-check-top');
                top.append(
                    el('strong', '', slideLabel(state, review.slideId)),
                    el('span', `presentation-deck-task-badge is-${STATUS_TONES[review.status] || 'muted'}`, STATUS_LABELS[review.status] || review.status || '已完成')
                );
                row.append(top, el('p', '', review.message || '该页复核已完成。'));
                list.appendChild(row);
            }
            section.appendChild(list);
            body.appendChild(section);
        }

        // 问题明细（支持筛选、定位与人工核验）
        const issueSection = el('section', 'presentation-deck-report-section');
        const issueHead = el('div', 'presentation-deck-report-issues-head');
        const issueHeading = el('h4', 'presentation-deck-report-section-title', `问题明细（共 ${allIssues.length} 项）`);
        issueHead.appendChild(issueHeading);
        const filters = el('div', 'presentation-deck-report-filters');
        const issueList = el('div', 'presentation-deck-report-issues-list');
        const editable = canEditIssues(state, helpers);
        let activeFilter = 'all';
        const refreshModalIssues = () => {
            allIssues = getActiveIssues();
            acknowledgedIssues = getAcknowledgedIssues();
            blockingCount = allIssues.filter(item => item.level === 'blocking').length;
            warningCount = allIssues.filter(item => item.level === 'warning').length;
            issueHeading.textContent = `问题明细（共 ${allIssues.length} 项${acknowledgedIssues.length ? `，已核验 ${acknowledgedIssues.length} 项` : ''}）`;
            renderStats();
            renderFilterButtons();
            renderFilteredIssues();
        };
        const renderFilteredIssues = () => {
            issueList.replaceChildren();
            const filtered = activeFilter === 'acknowledged'
                ? acknowledgedIssues
                : activeFilter === 'all'
                    ? allIssues
                    : allIssues.filter(item => item.level === activeFilter);
            if (!filtered.length) {
                issueList.appendChild(el('p', 'presentation-deck-report-empty', '当前筛选条件下暂无问题项。'));
                return;
            }
            for (const issue of filtered) {
                const isAck = activeFilter === 'acknowledged';
                const level = issue.level || 'info';
                const row = el('div', `presentation-deck-report-issue is-${isAck ? 'passed' : level}`);
                const meta = el('div', 'presentation-deck-report-issue-meta');
                meta.append(
                    el('span', `presentation-deck-task-badge is-${isAck ? 'passed' : level === 'blocking' ? 'blocked' : level === 'warning' ? 'warning' : 'muted'}`, isAck ? '已核验' : levelLabel(level)),
                    el('span', 'presentation-deck-report-slide-tag', slideLabel(state, issue.slideId))
                );
                if (issue.slideId) {
                    const locateBtn = el('button', 'presentation-deck-report-locate-btn', '定位该页');
                    locateBtn.type = 'button';
                    locateBtn.addEventListener('click', () => {
                        state.selectedSlideId = issue.slideId;
                        const elementId = String(issue.elementId || '').split(',')[0];
                        if (elementId) state.selectedElementId = elementId;
                        helpers.renderEditor?.();
                        helpers.switchPanel?.('issues');
                        close();
                    });
                    meta.appendChild(locateBtn);
                }
                if (editable && !isAck && issue.dismissable !== false && issue.targetDigest) {
                    const ackBtn = el('button', 'presentation-deck-report-locate-btn is-verify', '人工核验无误');
                    ackBtn.type = 'button';
                    ackBtn.addEventListener('click', async () => {
                        const ok = await acknowledgeIssue(issue, state, helpers);
                        if (ok) {
                            if (production && Array.isArray(production.issues)) {
                                const key = issueKeyOf(issue);
                                const moved = production.issues.find(item => issueKeyOf(item) === key);
                                if (moved) {
                                    production.issues = production.issues.filter(item => issueKeyOf(item) !== key);
                                    production.acknowledgedIssues = [...(production.acknowledgedIssues || []).filter(item => issueKeyOf(item) !== key), { ...moved, acknowledgement: (state.active?.validation?.acknowledgedIssues || []).find(item => issueKeyOf(item) === key)?.acknowledgement }];
                                    syncIssueSummary(production);
                                }
                            }
                            refreshModalIssues();
                        }
                    });
                    meta.appendChild(ackBtn);
                }
                if (editable && isAck) {
                    const restoreBtn = el('button', 'presentation-deck-report-locate-btn is-restore', '恢复检查');
                    restoreBtn.type = 'button';
                    restoreBtn.addEventListener('click', async () => {
                        const ok = await restoreIssue(issue, state, helpers);
                        if (ok) {
                            if (production && Array.isArray(production.acknowledgedIssues)) {
                                const key = issueKeyOf(issue);
                                const moved = production.acknowledgedIssues.find(item => issueKeyOf(item) === key);
                                if (moved) {
                                    production.acknowledgedIssues = production.acknowledgedIssues.filter(item => issueKeyOf(item) !== key);
                                    const { acknowledgement: _ignored, ...rest } = moved;
                                    production.issues = [...(production.issues || []), rest];
                                    syncIssueSummary(production);
                                }
                            }
                            refreshModalIssues();
                        }
                    });
                    meta.appendChild(restoreBtn);
                }
                const title = el('strong', 'presentation-deck-report-issue-title', issue.message || '');
                row.append(meta, title);
                if (isAck && issue.acknowledgement) {
                    row.appendChild(el('p', 'presentation-deck-report-issue-tip', [issue.acknowledgement.reason || '人工核验无误', formatAckTime(issue.acknowledgement.verifiedAt)].filter(Boolean).join(' · ')));
                } else if (issue.suggestion) {
                    row.appendChild(el('p', 'presentation-deck-report-issue-tip', issue.suggestion));
                }
                issueList.appendChild(row);
            }
        };
        const renderFilterButtons = () => {
            filters.replaceChildren();
            const entries = [
                ['all', `全部 (${allIssues.length})`],
                ['blocking', `阻断 (${blockingCount})`],
                ['warning', `建议 (${warningCount})`]
            ];
            if (acknowledgedIssues.length) entries.push(['acknowledged', `已核验 (${acknowledgedIssues.length})`]);
            for (const [key, label] of entries) {
                const btn = el('button', 'presentation-deck-report-filter-btn' + (key === activeFilter ? ' is-active' : ''), label);
                btn.type = 'button';
                btn.addEventListener('click', () => {
                    activeFilter = key;
                    filters.querySelectorAll('.presentation-deck-report-filter-btn').forEach(item => item.classList.toggle('is-active', item === btn));
                    renderFilteredIssues();
                });
                filters.appendChild(btn);
            }
        };
        renderFilterButtons();
        issueHead.appendChild(filters);
        issueSection.append(issueHead, issueList);
        renderFilteredIssues();
        body.appendChild(issueSection);

        const footer = el('div', 'presentation-deck-report-footer');
        const jumpListBtn = el('button', 'btn-secondary', '定位到检查列表');
        jumpListBtn.type = 'button';
        jumpListBtn.addEventListener('click', () => {
            close();
            helpers.switchPanel?.('issues');
            document.getElementById('presentation-issues-list')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        });
        footer.appendChild(jumpListBtn);

        dialog.append(head, body, footer);
        overlay.appendChild(dialog);
        document.body.appendChild(overlay);
    }

    function showDeckTask(task, state, helpers, id) {
        const isProduction = (task.mode || task.result?.mode) === 'production';
        const panel = document.getElementById(isProduction ? 'presentation-production-task-status' : 'presentation-design-task-status'); if (!panel) return;
        panel.replaceChildren();
        const badgeInfo = deckTaskBadge(task);
        const card = el('div', `presentation-deck-task-card is-${badgeInfo.tone}`);
        const head = el('div', 'presentation-deck-task-head');
        head.append(
            el('strong', 'presentation-deck-task-title', isProduction ? '交付检查摘要' : '整稿检查摘要'),
            el('span', `presentation-deck-task-badge is-${badgeInfo.tone}`, badgeInfo.text)
        );
        card.appendChild(head);

        const progress = task.progress || {};
        const messageText = task.stale ? '文稿已变化，此检查仅对应旧版本，请重新检查。' : running(task)
            ? task.modelQueueMessage || `${progress.phase === 'layout' ? '正在分析排版' : '正在检查整稿'}：${progress.completed || 0} / ${progress.total || 0} 页`
            : task.status === 'cancelled' ? '检查已取消，已完成的检查记录保留。' : task.error?.message || task.result?.message || '检查已结束。';
        const text = el('p', 'presentation-deck-task-msg', messageText);
        card.appendChild(text);

        const summary = !task.stale && !running(task) ? task.result?.productionReview?.summary : null;
        if (summary) {
            const metrics = el('div', 'presentation-deck-task-metrics');
            metrics.append(
                el('span', 'presentation-deck-task-metric', `共 ${summary.slides} 页`),
                el('span', `presentation-deck-task-metric${summary.blocking > 0 ? ' is-blocked' : ''}`, `阻断 ${summary.blocking}`),
                el('span', `presentation-deck-task-metric${summary.warnings > 0 ? ' is-warning' : ''}`, `建议 ${summary.warnings}`)
            );
            card.appendChild(metrics);
        }

        const actions = el('div', 'presentation-deck-task-actions');
        if (running(task)) {
            const stop = el('button', 'btn-secondary presentation-deck-task-btn', '停止整稿检查'); stop.type = 'button';
            stop.addEventListener('click', async () => {
                stop.disabled = true;
                try { const data = await helpers.requestJson(taskUrl(id, task.id) + '/cancel', post()); showDeckTask(data.task, state, helpers, id); }
                catch (error) { helpers.toast(error.message, 'error'); stop.disabled = false; }
            });
            actions.appendChild(stop);
        } else if (task.status === 'completed' && !task.stale && task.result?.proposal) {
            const apply = el('button', 'btn-primary presentation-deck-task-btn', '应用排版优化建议'); apply.type = 'button';
            apply.addEventListener('click', async () => {
                apply.disabled = true;
                try {
                    if (state.active?.id !== id || state.dirty) throw new Error('文稿已有新修改，请保存后重新检查。');
                    const checked = await helpers.requestJson(taskUrl(id, task.id));
                    const latest = await helpers.requestJson(`/api/apps/presentations/${encodeURIComponent(id)}`);
                    if (checked.task?.stale || state.active?.id !== id || state.dirty || Number(state.active.version) !== Number(latest.presentation.version)
                        || JSON.stringify(state.active.content) !== JSON.stringify(latest.presentation.content)) throw new Error('文稿已变化，请重新检查最新内容后再应用。');
                    state.active.content = checked.task.result.proposal.content;
                    state.active.validation = checked.task.result.validation || { issues: [] };
                    helpers.recordHistory(); helpers.renderEditor();
                    panel.replaceChildren();
                    const doneCard = el('div', 'presentation-deck-task-card is-passed');
                    doneCard.appendChild(el('p', 'presentation-deck-task-msg', '已应用优化建议，可撤销；请检查并导出最新文稿。'));
                    panel.appendChild(doneCard);
                } catch (error) { helpers.toast(error.message, 'error'); apply.disabled = false; }
            });
            actions.appendChild(apply);
        }
        if (task.status === 'completed' && !task.stale && !task.result?.proposal && (task.result?.reviews?.length || task.result?.productionReview)) {
            const view = el('button', 'btn-secondary presentation-deck-task-btn', '查看整稿检查结果'); view.type = 'button';
            view.addEventListener('click', () => openDeckReportModal(task, state, helpers));
            actions.appendChild(view);
        }
        if (actions.childNodes.length) card.appendChild(actions);
        panel.appendChild(card);
    }

    async function followDeckTask(task, state, helpers, id, revision, sequence) {
        const owner = window.Pivot?.legacy?.currentUser?.id;
        while (state.active?.id === id && state.designTaskSequence === sequence && owner === window.Pivot?.legacy?.currentUser?.id) {
            showDeckTask(task, state, helpers, id);
            if (!running(task)) {
                if (!task.stale && !state.dirty && state.editRevision === revision && task.status === 'completed') {
                    const previous = state.active.validation || { issues: [] };
                    if (task.result?.productionReview) {
                        state.active.validation = { ...previous, ...task.result.validation, visualReview: previous.visualReview,
                            productionReview: { ...task.result.productionReview, localRevision: state.editRevision, localVersion: state.active.version } };
                        helpers.renderIssues(); return;
                    }
                    const issues = (task.result?.reviews || []).flatMap(review => review.issues || []);
                    const proposal = Boolean(task.result?.proposal);
                    state.active.validation = { ...previous, visualReview: { status: proposal ? 'proposal' : task.result?.visualStatus,
                        message: proposal ? '本次复核针对排版建议，确认应用前不代表当前文稿已通过。' : task.result?.message,
                        localRevision: state.editRevision, localVersion: state.active.version },
                    issues: proposal ? previous.issues : [...(previous.issues || []).filter(issue => !String(issue.code).startsWith('VISUAL_')), ...issues] };
                    helpers.renderIssues();
                }
                return;
            }
            await new Promise(resolve => window.setTimeout(resolve, 1000));
            const data = await helpers.requestJson(taskUrl(id, task.id));
            if (!data.task) return;
            task = data.task;
        }
    }

    async function startDeckTask(state, helpers, mode) {
        if (!state.active?.id) return;
        const needsModel = ['visual', 'visual_repair'].includes(mode);
        const model = needsModel ? helpers.requirePresentationAiModel() : ''; if (needsModel && !model) return;
        const buttons = ['presentation-deck-review-btn', 'presentation-deck-layout-btn', 'presentation-production-review-btn'].map(id => document.getElementById(id));
        buttons.forEach(button => { if (button) button.disabled = true; });
        try {
            if (state.dirty) await helpers.saveActive();
            if (state.dirty) throw new Error('文稿尚未保存，请先保存后再检查。');
            const id = state.active.id, revision = state.editRevision, sequence = state.designTaskSequence = (state.designTaskSequence || 0) + 1;
            const data = await helpers.requestJson(taskUrl(id), post({ mode, model }));
            await followDeckTask(data.task, state, helpers, id, revision, sequence);
        } catch (error) { helpers.toast(error.message, 'error'); }
        finally { buttons.forEach(button => { if (button) button.disabled = false; }); }
    }

    let activeDesignContext = null;
    let contactSheetBound = false;

    const CONTACT_SHEET_LAYOUT_OPTIONS = [
        ['two-column', '双栏对比'],
        ['three-card', '三栏卡片'],
        ['key-metrics', '关键指标'],
        ['grid-cards', '多格卡片'],
        ['comparison', '方案对比'],
        ['roadmap', '路线图'],
        ['timeline', '时间轴'],
        ['process', '流程步骤'],
        ['chart', '数据图表'],
        ['table', '结构表格'],
        ['quote', '金句引用'],
        ['summary', '总结收尾']
    ];

    async function fetchContactSheetBlobUrl(presentationId) {
        const res = await fetch(`/api/apps/presentations/${encodeURIComponent(presentationId)}/contact-sheet?columns=3`, {
            credentials: 'same-origin',
            cache: 'no-store'
        });
        if (!res.ok) {
            const detail = await res.json().catch(() => ({}));
            throw new Error(detail.error || '生成拼图审稿预览失败。');
        }
        const blob = await res.blob();
        return URL.createObjectURL(blob);
    }

    async function openContactSheet(state, helpers) {
        if (!state?.active?.id || !document.body) return;
        const btn = document.getElementById('presentation-contact-sheet-btn');
        if (btn) btn.disabled = true;
        let objectUrl = '';
        try {
            if (state.dirty && typeof helpers.saveActive === 'function') await helpers.saveActive();
            const id = state.active.id;
            objectUrl = await fetchContactSheetBlobUrl(id);
            document.getElementById('presentation-contact-sheet-modal')?.remove();

            const overlay = el('div', 'modal-overlay presentation-deck-report-overlay');
            overlay.id = 'presentation-contact-sheet-modal';
            const dialog = el('section', 'workspace-modal presentation-deck-report-dialog');
            dialog.setAttribute('role', 'dialog');
            dialog.setAttribute('aria-modal', 'true');
            dialog.setAttribute('aria-label', '整稿拼图审稿');

            const close = () => {
                document.removeEventListener('keydown', onKeydown);
                if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = ''; }
                overlay.remove();
            };
            const onKeydown = event => { if (event.key === 'Escape') close(); };
            document.addEventListener('keydown', onKeydown);
            overlay.addEventListener('click', event => { if (event.target === overlay) event.stopPropagation(); });

            const head = el('div', 'presentation-create-dialog-head presentation-deck-report-head');
            const titleRow = el('div', 'presentation-create-dialog-title-row');
            const titleGroup = el('div', 'presentation-create-dialog-title-group');
            const slides = state.active?.content?.slides || [];
            titleGroup.append(
                el('h3', '', '整稿拼图审稿'),
                el('p', '', `当前展示前 ${Math.min(18, slides.length)} / ${slides.length} 页缩略图拼图，可直接应用受控结构化审稿补丁。`)
            );
            const closeBtn = el('button', 'btn-secondary workspace-modal-close', '关闭');
            closeBtn.type = 'button';
            closeBtn.addEventListener('click', close);
            titleRow.append(titleGroup, closeBtn);
            head.appendChild(titleRow);

            const body = el('div', 'workspace-modal-body presentation-deck-report-body');
            const previewSection = el('section', 'presentation-deck-report-section');
            const img = el('img', 'presentation-contact-sheet-img');
            img.src = objectUrl;
            img.alt = '演示文稿整稿拼图预览';
            previewSection.appendChild(img);
            body.appendChild(previewSection);

            const applyPatchesAndRefresh = async patchesToApply => {
                const data = await helpers.requestJson(`/api/apps/presentations/${encodeURIComponent(id)}/contact-sheet/patches`, post({ patches: patchesToApply }));
                if (data.presentation) {
                    state.active = data.presentation;
                    helpers.recordHistory?.();
                    helpers.renderEditor?.();
                }
                const nextUrl = await fetchContactSheetBlobUrl(id);
                if (objectUrl) URL.revokeObjectURL(objectUrl);
                objectUrl = nextUrl;
                img.src = objectUrl;
                helpers.toast?.(`已应用 ${data.applied?.length || 0} 条拼图审稿补丁并重排。`, 'success');
            };

            const aiSection = el('section', 'presentation-deck-report-section');
            const aiHead = el('div', 'presentation-deck-report-issues-head');
            aiHead.appendChild(el('h4', 'presentation-deck-report-section-title', '可选 AI 一次拼图视觉审稿'));
            const aiBtn = el('button', 'btn-secondary', '生成 AI 拼图建议');
            aiBtn.type = 'button';
            aiHead.appendChild(aiBtn);
            const aiSummary = el('p', 'presentation-deck-report-empty', '点击「生成 AI 拼图建议」，将整稿拼图提交至当前视觉模型，生成最多 8 条受控结构化优化补丁。');
            const aiList = el('div', 'presentation-deck-report-issues-list');
            aiSection.append(aiHead, aiSummary, aiList);
            aiBtn.addEventListener('click', async () => {
                const modelId = document.getElementById('presentation-ai-model')?.value || '';
                aiBtn.disabled = true;
                aiSummary.textContent = '正在调用视觉模型分析整稿拼图…';
                aiList.replaceChildren();
                try {
                    const data = await helpers.requestJson(`/api/apps/presentations/${encodeURIComponent(id)}/contact-sheet/review`, post({ model: modelId, columns: 3 }));
                    const review = data.review || {};
                    aiSummary.textContent = review.summary || review.message || '拼图审稿已完成。';
                    const patches = Array.isArray(review.patches) ? review.patches : [];
                    if (!patches.length) return;
                    const applyAllBtn = el('button', 'btn-primary', `应用全部 ${patches.length} 条建议`);
                    applyAllBtn.type = 'button';
                    applyAllBtn.addEventListener('click', async () => {
                        applyAllBtn.disabled = true;
                        try { await applyPatchesAndRefresh(patches); }
                        catch (err) { helpers.toast?.(err.message || '应用全部建议失败。', 'error'); }
                        finally { applyAllBtn.disabled = false; }
                    });
                    aiList.appendChild(applyAllBtn);
                    const actionLabels = { switch_layout: '切换版式', toggle_emphasis: '切换底色强调', shorten_copy: '精简正文', split_page: '拆分页面' };
                    const emphasisLabels = { dark: '深色强强调', tint: '浅色柔强调', light: '标准亮底' };
                    const layoutLabelMap = Object.fromEntries(CONTACT_SHEET_LAYOUT_OPTIONS);
                    const templatesMod = window.Pivot?.moduleApi?.('apps.presentations.templates');
                    patches.forEach(patch => {
                        const item = el('div', 'presentation-deck-report-issue is-warning');
                        const meta = el('div', 'presentation-deck-report-issue-meta');
                        meta.append(
                            el('span', 'presentation-deck-task-badge is-warning', actionLabels[patch.action] || '结构优化'),
                            el('span', 'presentation-deck-report-slide-tag', `第 ${patch.slideIndex + 1} 页`)
                        );
                        const applyOne = el('button', 'btn-secondary presentation-deck-report-locate-btn', '应用此条');
                        applyOne.type = 'button';
                        applyOne.addEventListener('click', async () => {
                            applyOne.disabled = true;
                            try { await applyPatchesAndRefresh([patch]); }
                            catch (err) { helpers.toast?.(err.message || '应用补丁失败。', 'error'); }
                            finally { applyOne.disabled = false; }
                        });
                        meta.appendChild(applyOne);
                        const targetLayoutName = layoutLabelMap[patch.targetLayout]
                            || templatesMod?.presentationLayoutLabel?.(patch.targetLayout)
                            || patch.targetLayout;
                        const detail = patch.action === 'switch_layout' ? `切换版式 → ${targetLayoutName}`
                            : patch.action === 'toggle_emphasis' ? `切换强调底色 → ${emphasisLabels[patch.emphasis] || patch.emphasis}`
                                : patch.action === 'shorten_copy' ? `精简正文至 ${patch.maxChars} 字以内` : '拆分拥挤页面';
                        item.append(meta, el('strong', 'presentation-deck-report-issue-title', detail));
                        if (patch.reason) item.appendChild(el('p', 'presentation-deck-report-issue-tip', patch.reason));
                        aiList.appendChild(item);
                    });
                } catch (err) {
                    aiSummary.textContent = err.message || 'AI 拼图审稿失败。';
                    helpers.toast?.(err.message || 'AI 拼图审稿失败。', 'error');
                } finally {
                    aiBtn.disabled = false;
                }
            });
            body.appendChild(aiSection);

            const patchSection = el('section', 'presentation-deck-report-section');
            patchSection.appendChild(el('h4', 'presentation-deck-report-section-title', '手动应用结构化审稿补丁'));
            const form = el('form', 'presentation-contact-sheet-patch-form');
            const row = el('div', 'presentation-contact-sheet-patch-row');

            const slideSelect = el('select', 'form-input');
            slideSelect.setAttribute('aria-label', '选择目标页面');
            slides.forEach((slide, idx) => {
                const opt = document.createElement('option');
                opt.value = String(idx);
                opt.textContent = `第 ${idx + 1} 页`;
                slideSelect.appendChild(opt);
            });

            const actionSelect = el('select', 'form-input');
            actionSelect.setAttribute('aria-label', '选择审稿补丁动作');
            for (const [val, label] of [
                ['switch_layout', '切换推荐版式'],
                ['toggle_emphasis', '切换底色强调'],
                ['shorten_copy', '精简过长正文'],
                ['split_page', '自动拆分拥挤页']
            ]) {
                const opt = document.createElement('option');
                opt.value = val;
                opt.textContent = label;
                actionSelect.appendChild(opt);
            }

            const layoutSelect = el('select', 'form-input');
            layoutSelect.setAttribute('aria-label', '目标版式');
            for (const [val, label] of CONTACT_SHEET_LAYOUT_OPTIONS) {
                const opt = document.createElement('option');
                opt.value = val;
                opt.textContent = label;
                layoutSelect.appendChild(opt);
            }

            const emphasisSelect = el('select', 'form-input hidden');
            emphasisSelect.setAttribute('aria-label', '底色强调');
            for (const [val, label] of [['dark', '深色强强调'], ['tint', '浅色柔强调'], ['light', '标准亮底']]) {
                const opt = document.createElement('option');
                opt.value = val;
                opt.textContent = label;
                emphasisSelect.appendChild(opt);
            }

            const maxCharsInput = el('input', 'form-input hidden');
            maxCharsInput.type = 'number';
            maxCharsInput.min = '20';
            maxCharsInput.max = '240';
            maxCharsInput.value = '120';
            maxCharsInput.setAttribute('aria-label', '正文最大字数');

            const syncParamControls = () => {
                const action = actionSelect.value;
                layoutSelect.classList.toggle('hidden', action !== 'switch_layout');
                emphasisSelect.classList.toggle('hidden', action !== 'toggle_emphasis');
                maxCharsInput.classList.toggle('hidden', action !== 'shorten_copy');
            };
            actionSelect.addEventListener('change', syncParamControls);
            syncParamControls();

            const submitBtn = el('button', 'btn-primary', '应用审稿补丁');
            submitBtn.type = 'submit';

            row.append(slideSelect, actionSelect, layoutSelect, emphasisSelect, maxCharsInput, submitBtn);
            form.appendChild(row);
            form.addEventListener('submit', async event => {
                event.preventDefault();
                submitBtn.disabled = true;
                try {
                    const patch = {
                        action: actionSelect.value,
                        slideIndex: Number(slideSelect.value) || 0,
                        ...(actionSelect.value === 'switch_layout' ? { targetLayout: layoutSelect.value } : {}),
                        ...(actionSelect.value === 'toggle_emphasis' ? { emphasis: emphasisSelect.value } : {}),
                        ...(actionSelect.value === 'shorten_copy' ? { maxChars: Number(maxCharsInput.value) || 120 } : {})
                    };
                    await applyPatchesAndRefresh([patch]);
                } catch (error) {
                    helpers.toast?.(error.message || '应用审稿补丁失败。', 'error');
                } finally {
                    submitBtn.disabled = false;
                }
            });

            patchSection.appendChild(form);
            body.appendChild(patchSection);
            dialog.append(head, body);
            overlay.appendChild(dialog);
            document.body.appendChild(overlay);
        } catch (error) {
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            helpers.toast?.(error.message || '打开拼图审稿失败。', 'error');
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    function bindContactSheetButton() {
        if (contactSheetBound || typeof document === 'undefined') return;
        const view = document.getElementById('presentations-view');
        if (!view) return;
        contactSheetBound = true;
        view.addEventListener('click', event => {
            if (!event.target?.closest?.('#presentation-contact-sheet-btn')) return;
            if (activeDesignContext) void openContactSheet(activeDesignContext.state, activeDesignContext.helpers);
        });
    }

    async function restoreDeckTask(state, helpers) {
        activeDesignContext = { state, helpers };
        bindContactSheetButton();
        const id = state.active?.id; if (!id) return;
        const revision = state.editRevision, sequence = state.designTaskSequence = (state.designTaskSequence || 0) + 1;
        document.getElementById('presentation-design-task-status')?.replaceChildren();
        document.getElementById('presentation-production-task-status')?.replaceChildren();
        try {
            const data = await helpers.requestJson(taskUrl(id, 'latest'));
            if (data.task && state.active?.id === id) await followDeckTask(data.task, state, helpers, id, revision, sequence);
        } catch (_) { /* 检查记录不可用不阻断文稿编辑。 */ }
    }

    window.Pivot?.exposeModule?.('apps.presentations.design', { ready: true, runVisualReview, reviewMessage, generationMessage, renderDesignIssues, acknowledgeIssue, restoreIssue, startDeckTask, restoreDeckTask, openContactSheet });
})();
