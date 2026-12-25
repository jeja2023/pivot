(function () {
    if (window.Pivot?.moduleApi?.('apps.presentations.issues')?.ready) return;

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

    function reviewMessage(state) {
        const review = state.active?.validation?.visualReview;
        if (!review || review.status === 'not_requested') return '尚未进行视觉模型复核。';
        if (review.localRevision !== state.editRevision || review.localVersion !== state.active.version) return '文稿已变化，之前的视觉复核结果仅供参考，请重新复核。';
        return review.message;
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
        const effectiveHelpers = helpers || {};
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
        const effectiveHelpers = helpers || {};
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
        const effectiveHelpers = helpers || {};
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

    window.Pivot?.exposeModule?.('apps.presentations.issues', {
        ready: true,
        reviewMessage,
        issueKeyOf,
        elementPreviewLabel,
        formatAckTime,
        levelLabel,
        canEditIssues,
        syncIssueSummary,
        acknowledgeIssue,
        restoreIssue,
        renderDesignIssues
    });
})();
