// 对话任务使用现有主题、按钮和安全 HTML，过程与最终回答分别更新。
(function initializeChatTaskRender() {
    const escape = value => escapeCodeHtml(String(value ?? ''));
    const attr = value => escapeAttrValue(String(value ?? ''));
    const displayTitle = value => String(value ?? '').replace(/^(?:断点续跑[:：]\s*)+/, '').replace(/^\s*@workspace\b[:：\s]*/i, '').trim() || String(value ?? '').trim();
    const model = () => window.Pivot.moduleApi('chat.taskState');
    const operationLabels = Object.freeze({ preparing: '准备中', running: '执行中', completed: '完成',
        failed: '失败', denied: '已阻止', waiting: '等待确认', rejected: '已拒绝', reused: '已复用', staged: '待提交', cancelled: '已停止', uncertain: '结果待确认' });

    function dateText(value) {
        const milliseconds = model().timestamp(value);
        return milliseconds ? new Date(milliseconds).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '';
    }

    function button(action, label, title, className = 'btn-secondary', extra = '', disabled = false) {
        return `<button type="button" class="${['btn-primary', 'btn-secondary', 'btn-danger-outline', 'chat-task-btn-danger'].includes(className) ? className : 'btn-secondary'}" data-task-action="${action}" title="${attr(title)}" aria-label="${attr(title)}" ${extra}${disabled ? ' disabled' : ''}>${escape(label)}</button>`;
    }

    function recordMarkup(record, state, compact = false) {
        const label = operationLabels[record.status] || '已记录';
        const symbol = ['failed', 'rejected', 'denied'].includes(record.status) ? '!' : record.status === 'uncertain' ? '?'
            : record.status === 'cancelled' ? '–' : ['running', 'preparing', 'waiting', 'staged'].includes(record.status) ? '·' : '✓';
        const elapsed = compact ? '' : model().duration(record.durationMs);
        const key = String(record.operationId || record.id);
        const open = state.disclosures?.has(key) ? ' open' : '';
        return `<li class="chat-task-operation ${compact ? 'chat-task-recent-record' : 'chat-task-record'} is-${attr(record.status)}" data-task-operation="${attr(key)}">
            <span class="chat-task-record-symbol" aria-hidden="true">${symbol}</span>
            <div class="chat-task-record-main"><div class="chat-task-record-line"><span class="chat-task-record-title"><span class="chat-task-record-title-text">${escape(record.title)}${record.attempt > 1 ? `（第 ${record.attempt} 次尝试）` : ''}</span>
                    ${record.location ? `<span class="chat-task-record-location">· ${escape(record.location)}</span>` : ''}</span>
                <span class="chat-task-record-meta">${escape(label)}${elapsed ? ` · ${escape(elapsed)}` : ''}</span></div>
                ${!compact && record.detail ? `<details class="chat-task-record-detail" data-task-disclosure="${attr(key)}"${open}><summary>查看说明</summary><p>${escape(record.detail)}</p></details>` : ''}
            </div></li>`;
    }

    const dockedApprovals = new Map();
    const dismissedControlDockKeys = new Set();
    let lastDockHtml = '';
    let lastControlDockHtml = '';

    function clearControlDock() {
        lastControlDockHtml = '';
        const dock = document.getElementById('chat-task-control-dock');
        if (!dock) return;
        dock.replaceChildren();
        dock.hidden = true;
    }

    function syncControlDock() {
        const dock = document.getElementById('chat-task-control-dock');
        if (!dock) return false;
        const entry = window.Pivot.moduleApi('chat.tasks')?.activeControlTarget?.() || null;
        if (!entry || entry.disposed || entry.state?.connection === 'forbidden') {
            clearControlDock();
            return true;
        }
        const { state } = entry;
        const status = state.run.status;
        const terminal = model().isTerminal(status);
        const dockKey = `${entry.runId}:${status}`;
        if (terminal && dismissedControlDockKeys.has(dockKey)) {
            clearControlDock();
            return true;
        }
        const resumable = ['partial', 'needs_input', 'error', 'failed'].includes(status);
        const canRetryDirect = !state.run.workspaceMode && Boolean(state.sessionId)
            && ['error', 'failed', 'completed_with_errors', 'partial'].includes(status);
        const hasApproval = Boolean(state.approval) && !terminal;
        const showBar = !hasApproval && (resumable || status === 'awaiting_commit' || state.connection === 'unavailable');
        if (!showBar) {
            clearControlDock();
            return true;
        }
        const control = (action, label, title, className = 'btn-secondary') => button(action,
            entry.busyAction === action ? ({ cancel: '正在停止…', pause: '正在暂停…', resume: '正在继续…', reverify: '正在重新核验…', 'retry-direct': '正在转普通问答…' })[action] || '处理中…' : label,
            title, className, '', entry.actionInFlight);
        const actions = [
            state.connection === 'unavailable' && button('refresh', terminal ? '刷新记录' : '重新连接', '重新获取任务最新状态'),
            canRetryDirect && control('retry-direct', '改用普通问答重试', '保留原任务记录，使用原问题直接进行普通问答回复', 'btn-secondary'),
            status === 'awaiting_commit' && commitButton(state.run),
            resumable && recoveryButton(state.run, terminal, control),
            terminal && button('dismiss-dock', '收起', '收起此任务提示条，任务记录保留在上方', 'btn-secondary')
        ].filter(Boolean).join('');
        if (!actions) {
            clearControlDock();
            return true;
        }
        const statusLabel = state.connection === 'unavailable' && !terminal
            ? '连接异常'
            : (state.run.statusText || model().labels[status] || '待继续');
        const cleanTitle = displayTitle(state.run.title);
        const tone = state.connection === 'unavailable' || ['partial', 'needs_input'].includes(status)
            ? 'warning' : ['error', 'failed'].includes(status) ? 'error' : 'neutral';
        const html = `<div class="chat-task-control-bar" data-tone="${tone}" data-task-control-run-id="${attr(entry.runId)}">
            <div class="chat-task-control-info">
                <span class="chat-task-control-badge">${escape(statusLabel)}</span>
                ${cleanTitle ? `<span class="chat-task-control-title" title="${attr(cleanTitle)}">${escape(cleanTitle)}</span>` : ''}
            </div>
            <div class="chat-task-control-actions">${actions}</div>
        </div>`;
        if (html === lastControlDockHtml && !dock.hidden) return true;
        PivotSafeHtml.setHtml(dock, html);
        lastControlDockHtml = html;
        dock.hidden = false;
        const bar = dock.querySelector('.chat-task-control-bar');
        if (bar) bar.onclick = event => {
            if (event.target?.closest?.('[data-task-action="dismiss-dock"]')) {
                dismissedControlDockKeys.add(dockKey);
                clearControlDock();
                return;
            }
            handleAction(entry, event);
        };
        return true;
    }

    function clearApprovalDock() {
        dockedApprovals.clear();
        lastDockHtml = '';
        const dock = document.getElementById('chat-task-approval-dock');
        if (!dock) return;
        dock.replaceChildren();
        dock.hidden = true;
    }

    function approvalMarkup(state, options = {}) {
        const approval = state.approval;
        if (!approval) return '';
        const expired = approval.expiresAt && model().timestamp(approval.expiresAt) <= Date.now();
        const rememberHtml = !expired && approval.projectRead
            ? '<label class="chat-task-approval-remember"><input type="checkbox" data-task-approval-remember="1"> <span>在本次授权有效期内，允许本轮继续只读查看项目规范、源码和差异。内容会发送给所选模型。</span></label>'
            : !expired && !approval.singleUse ? '<label class="chat-task-approval-remember"><input type="checkbox" data-task-approval-remember="1"> <span>在此次任务中信任该工具后续操作（免密继续）</span></label>' : '';
        const taskTag = options.docked && state.run.title ? `<span class="chat-task-approval-task" title="${attr(displayTitle(state.run.title))}">${escape(displayTitle(state.run.title))}</span>` : '';
        const runAttr = options.docked && options.runId ? ` data-task-run-id="${attr(options.runId)}"` : '';
        return `<section class="chat-task-approval${options.docked ? ' is-docked' : ''}"${runAttr} aria-label="操作授权">
            <div class="chat-task-approval-head"><strong>${escape(approval.title)}需要你的确认</strong>${taskTag}</div>
            <p>执行位置：${escape(approval.location)}。本次决定仅作用于当前操作和参数。</p>
            ${approval.fields?.length ? `<dl>${approval.fields.map(field => `<div><dt>${escape(field.label)}</dt><dd>${escape(field.value)}</dd></div>`).join('')}</dl>` : ''}
            ${approval.expiresAt ? `<p>${expired ? '本次请求已过期，请刷新任务状态后处理。' : `本次请求有效至 ${escape(dateText(approval.expiresAt))}。`}</p>` : ''}
            ${rememberHtml}
            <div class="chat-task-approval-actions">${expired ? button('renew-approval', '重新申请授权', '重新生成当前操作的授权请求', 'btn-primary') : button('approve', '本次允许', '允许当前操作并继续任务', 'btn-primary')}
                ${button('reject', '拒绝并停止', '拒绝当前操作并停止后续处理', 'btn-danger-outline')}
                ${button('details', '查看完整范围', '查看任务详情中的完整操作范围')}</div>
        </section>`;
    }

    function syncApprovalDock(entry) {
        const dock = document.getElementById('chat-task-approval-dock');
        if (!dock) return false;
        const activeRunId = entry?.runId;
        if (activeRunId != null) {
            const shouldDock = Boolean(entry.element?.isConnected && !entry.disposed && entry.state.connection !== 'forbidden'
                && entry.state.approval && !model().isTerminal(entry.state.run.status));
            if (shouldDock) dockedApprovals.set(String(activeRunId), entry);
            else dockedApprovals.delete(String(activeRunId));
        }
        for (const [id, item] of dockedApprovals.entries()) {
            if (!item || item.disposed || !item.element?.isConnected || item.state.connection === 'forbidden'
                || !item.state.approval || model().isTerminal(item.state.run.status)) {
                dockedApprovals.delete(id);
            }
        }
        const entries = Array.from(dockedApprovals.values());
        if (!entries.length) {
            clearApprovalDock();
            return true;
        }
        const html = entries.map(item => approvalMarkup(item.state, { docked: true, runId: item.runId })).join('');
        if (html === lastDockHtml && !dock.hidden) return true;
        const previousFocus = dock.contains(document.activeElement) ? document.activeElement : null;
        const focusRunId = previousFocus?.closest('[data-task-run-id]')?.dataset.taskRunId;
        const rememberedByRun = new Map();
        dock.querySelectorAll('[data-task-run-id]').forEach(node => {
            const checked = node.querySelector('[data-task-approval-remember]')?.checked;
            if (checked) rememberedByRun.set(node.dataset.taskRunId, true);
        });
        PivotSafeHtml.setHtml(dock, html);
        lastDockHtml = html;
        dock.hidden = false;
        entries.forEach(item => {
            const id = String(item.runId);
            const node = Array.from(dock.querySelectorAll('[data-task-run-id]')).find(el => el.dataset.taskRunId === id);
            if (!node) return;
            const binding = item.state.approval?.binding;
            const sameBinding = item.renderedApprovalBinding && binding && ['inputHash', 'key', 'requestedAt']
                .every(key => item.renderedApprovalBinding[key] === binding[key]);
            if (sameBinding && rememberedByRun.get(id)) {
                const checkbox = node.querySelector('[data-task-approval-remember]');
                if (checkbox) checkbox.checked = true;
            }
            node.onclick = event => handleAction(item, event);
        });
        if (focusRunId && previousFocus?.dataset.taskAction) {
            const targetNode = Array.from(dock.querySelectorAll('[data-task-run-id]')).find(el => el.dataset.taskRunId === focusRunId);
            const replacement = targetNode && Array.from(targetNode.querySelectorAll('[data-task-action]'))
                .find(el => !el.disabled && el.dataset.taskAction === previousFocus.dataset.taskAction
                    && el.getAttribute('aria-label') === previousFocus.getAttribute('aria-label'));
            replacement?.focus({ preventScroll: true });
        } else if (focusRunId && previousFocus?.hasAttribute('data-task-approval-remember')) {
            const targetNode = Array.from(dock.querySelectorAll('[data-task-run-id]')).find(el => el.dataset.taskRunId === focusRunId);
            targetNode?.querySelector('[data-task-approval-remember]')?.focus({ preventScroll: true });
        }
        return true;
    }

    function artifactMarkup(artifact) {
        const rendition = artifact.rendition;
        const format = String(rendition?.format || '').toUpperCase();
        const bytes = rendition?.byteSize || 0;
        const size = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes ? `${Math.max(1, Math.round(bytes / 1024))} KB` : '';
        const saved = artifact.delivery?.state === 'delivered';
        const delivery = artifact.delivery ? ({ delivered: '已保存到授权本机目录', confirmed: '已保存到授权本机目录',
            pending: '已加入本机保存队列', claimed: '正在保存到本机', failed: '本机保存失败，可查看详情', expired: '本机保存请求已过期', cancelled: '本机保存已取消' })[artifact.delivery.state] : '';
        const selector = `data-task-artifact="${attr(artifact.id)}" data-task-rendition="${attr(rendition?.id || '')}"`;
        const openOriginal = artifact.presentationId && format === 'PPTX' ? ['open-presentation', '在 PPT 应用中打开', '在 PPT 应用中打开源稿']
            : artifact.officialDocumentId ? ['open-official', '在公文写作中打开', '打开可编辑公文初稿']
                : artifact.type === 'mindmap' ? ['open-mindmap', '在思维导图中打开', '打开可编辑思维导图'] : null;
        return `<li class="chat-task-artifact">
            <div class="chat-task-artifact-info">
                <span class="chat-task-artifact-icon" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>
                </span>
                <strong class="chat-task-artifact-title">${escape(artifact.title)}</strong>
                <span class="chat-task-artifact-badge">${escape(format || '文件')}</span>
                <span class="chat-task-artifact-meta">${size ? `${escape(size)} · ` : ''}版本 ${escape(artifact.version)}</span>
                <span class="chat-task-artifact-status">${escape(delivery || (rendition?.ready ? '文件已生成，可下载' : rendition?.status === 'expired' ? '文件已过期' : '结果已记录，尚无可下载文件'))}</span>
            </div>
            <div class="chat-task-artifact-actions">
                ${openOriginal ? button(...openOriginal, 'btn-secondary', selector) : ''}
                ${!openOriginal || artifact.type === 'mindmap' ? button('preview', '预览', '查看结果内容与版本', 'btn-secondary', selector) : ''}
                ${rendition?.ready ? button('download', '下载', '下载已生成的结果文件', 'btn-secondary', selector) : ''}
                ${rendition?.ready && window.pivotDesktop?.getDeliveryStatus && !saved ? button('save-local', '保存到本机', '选择授权目录保存结果文件', 'btn-secondary', selector) : ''}
            </div>
        </li>`;
    }

    function applicationJobMarkup(job) {
        const label = job.application === 'ocr' ? '文字识别' : ({ merge: '合并 PDF', split: '拆分 PDF', rotate: '旋转 PDF',
            extract_text: '提取 PDF 文字', searchable_pdf: '生成可搜索 PDF' })[job.operation] || 'PDF 处理';
        const status = { queued: '等待处理', processing: `处理中 ${Number(job.progress)}%`, succeeded: '处理完成', failed: '处理失败',
            partial_success: '部分完成', needs_review: '待复核', cancelled: '已取消' }[job.status] || '待确认';
        const selector = `data-task-job="${attr(job.id)}"`;
        const downloads = (job.files || []).map(file => button('download-job-file', file.title, `下载 ${file.title}`, 'btn-secondary', `${selector} data-task-output="${attr(file.id)}"`));
        const coverage = [job.sourcePages > 0 ? `已处理 ${Number(job.processedPages)}/${Number(job.sourcePages)} 页` : '',
            job.failedPages > 0 ? `${Number(job.failedPages)} 页失败` : '', job.omittedPages > 0 ? `${Number(job.omittedPages)} 页未选` : ''].filter(Boolean);
        return `<li class="chat-task-app-job"><strong>${escape(label)} · ${escape(job.title)}</strong>
            <span class="chat-task-record-meta" role="status">${escape([status, ...coverage].join(' · '))}</span>${job.error ? `<p>${escape(job.error)}</p>` : ''}
            <div class="chat-task-artifact-actions">${button('open-app-job', '打开处理任务', '在应用工作台中打开处理任务', 'btn-secondary', selector)}
            ${['queued', 'processing'].includes(job.status) ? button('cancel-app-job', '取消处理', '取消该文档处理任务', 'btn-danger-outline', selector) : ''}
            ${downloads.join('')}</div></li>`;
    }

    function commitButton(run) {
        return run.recovery?.action === 'review_receipt'
            ? button('details', '核对回执', '查看待核对的外部操作', 'btn-primary')
            : button('details', '查看提交决定', '查看待提交操作并决定提交或回滚', 'btn-primary');
    }

    function recoveryButton(run, terminal, control) {
        if (run.workspaceMode) {
            const view = run.workspaceAction;
            if (view?.action === 'replace_materials') return control('workspace-replace', '替换附件并继续', '选择本轮全部资料后继续原任务', 'btn-primary');
            if (view?.action === 'confirm_paths') return control('workspace-paths', view.label, '指定允许修改的文件并按原目标继续', 'btn-primary');
            if (view?.action === 'continue_tree') return control('workspace-continue', view.label, view.label, 'btn-primary');
            if (view?.action === 'review_receipt') return control('workspace-receipt', '核对本机结果', '核对原始操作回执', 'btn-primary');
            if (terminal || !view || view.action === 'none') return control('details', '查看详情', '核对项目范围和剩余限制');
        }
        if (run.status === 'needs_input' && run.recovery) {
            if (run.recovery.action === 'reverify' && run.recovery.token) return control('reverify', run.recovery.reason === 'workspace_review_unavailable' ? '重试审查' : '重新核验', '重新核验原结果，保留已有文件', 'btn-primary');
            if (run.recovery.action === 'select_verifier') return control('details', '选择核验模型', '在任务详情选择容量更大的模型核验原结果', 'btn-primary');
            if (run.recovery.action === 'reauthorize' && run.recovery.token) return control('reverify', '复查授权', '恢复授权后重新核验原结果', 'btn-primary');
            if (run.recovery.action === 'review_receipt') return control('details', '核对回执', '查看原操作记录和事务状态', 'btn-primary');
            if (run.recovery.action === 'supplement') return control('steer', '补充信息', '补充缺少的业务信息', 'btn-primary');
            if (run.recovery.action !== 'resume') return control('details', '查看详情', '查看任务待处理事项', 'btn-primary');
        }
        return control('resume', terminal ? '续跑任务' : '继续', '从上次执行位置继续任务', 'btn-primary');
    }

    function controlsMarkup(entry, quick = false) {
        const { state } = entry;
        const status = state.run.status;
        const terminal = model().isTerminal(status);
        const waiting = model().isWaiting(status);
        const resumable = ['partial', 'needs_input', 'error', 'failed'].includes(status);
        const canRetryDirect = !state.run.workspaceMode && Boolean(state.sessionId)
            && ['error', 'failed', 'completed_with_errors', 'partial'].includes(status);
        const control = (action, label, title, className = 'btn-secondary') => button(action,
            entry.busyAction === action ? ({ cancel: '正在停止…', pause: '正在暂停…', resume: '正在继续…', reverify: '正在重新核验…', 'retry-direct': '正在转普通问答…' })[action] || '处理中…' : label,
            title, className, '', entry.actionInFlight);
        if (status === 'deleted') return '';
        const pendingHistorical = entry.historical && state.highWater < 0;
        if (pendingHistorical) {
            const safeButtons = quick
                ? [state.connection === 'unavailable' && button('refresh', '刷新记录', '重新获取任务最新状态')]
                : [button('details', '任务详情', '查看完整执行记录与诊断')];
            const safeMarkup = safeButtons.filter(Boolean).join('');
            return safeMarkup ? `<div class="chat-task-actions${quick ? ' chat-task-quick-actions' : ''}">${safeMarkup}</div>` : '';
        }
        const reusable = !state.run.workspaceMode && terminal && (status === 'completed' || state.run.final_answer);
        const controlDockPresent = Boolean(document.getElementById('chat-task-control-dock'))
            && window.Pivot.moduleApi('chat.tasks')?.activeControlTarget?.() === entry;
        const buttons = quick ? [
            state.connection === 'unavailable' && button('refresh', terminal ? '刷新记录' : '重新连接', '重新获取任务最新状态'),
            !controlDockPresent && canRetryDirect && control('retry-direct', '改用普通问答重试', '保留原任务记录，使用原问题直接进行普通问答回复', 'btn-secondary'),
            !controlDockPresent && resumable && recoveryButton(state.run, terminal, control),
            !controlDockPresent && status === 'awaiting_commit' && commitButton(state.run),
            !terminal && status !== 'awaiting_commit' && control('cancel', '停止任务', '停止当前任务的后续处理', 'chat-task-btn-danger')
        ] : [
            button('details', '任务详情', '查看完整执行记录与诊断'),
            !terminal && status !== 'awaiting_commit' && button('steer', '补充要求', '为当前任务补充要求'),
            !terminal && !waiting && control('pause', '暂停', '暂停当前任务，可随后继续'),
            reusable && button('create-schedule', '转为计划', '将本次调试成功的任务创建为周期计划'),
            reusable && button('save-template', '另存模板', '保存为常用智能体模板')
        ];
        const markup = buttons.filter(Boolean).join('');
        return markup ? `<div class="chat-task-actions${quick ? ' chat-task-quick-actions' : ''}">${markup}</div>` : '';
    }

    function handleAction(entry, event) {
        const target = event.target.closest('[data-task-action]');
        if (!target || !event.currentTarget.contains(target)) return;
        event.preventDefault();
        void window.Pivot.moduleApi('chat.taskActions').perform?.(entry, target.dataset.taskAction, target);
    }

    function renderArtifacts(entry) {
        const { element, state } = entry;
        let output = element.querySelector('.chat-task-artifacts');
        const jobs = state.applicationJobs || [];
        const canRerun = state.run.application === 'presentations' && model().isTerminal(state.run.status) && state.run.status !== 'deleted';
        const canModel = state.run.modelingScene === true && state.run.status === 'completed';
        if (!state.artifacts.length && !jobs.length && !canRerun && !canModel) {
            output?.remove();
            entry.renderedArtifactsHtml = '';
            return;
        }
        const scene = canModel ? `<div class="chat-task-artifact-actions chat-task-result-actions">
            ${button('model-preview', '交互预览', '预览本次建模参数')}
            ${button('model-open', '在三维建模中打开', '在三维建模中打开', 'btn-primary')}
            ${button('model-render', 'Blender 渲染', '用本次参数渲染 PNG')}
            ${button('model-glb', '导出 GLB', '用本次参数导出 GLB')}</div>` : '';
        const files = scene + (state.artifacts.length ? `<strong>结果文件<span>${state.artifacts.length} 份</span></strong><ul>${state.artifacts.map(artifactMarkup).join('')}</ul>` : '');
        const jobSection = jobs.length ? `<strong>文档处理任务</strong><ul>${jobs.map(applicationJobMarkup).join('')}</ul>` : '';
        const html = `${files}${jobSection}${canRerun ? `<div class="chat-task-artifact-actions chat-task-result-actions">${button('rerun', entry.busyAction === 'rerun' ? '正在重新制作…' : '重新制作 PPT', '重新制作 PPT，保留本次结果', 'btn-secondary', '', entry.actionInFlight)}</div>` : ''}`;
        if (!output) {
            output = document.createElement('section');
            output.className = 'chat-task-artifacts';
            element.insertBefore(output, element.querySelector('.message-footer'));
            output.addEventListener('click', event => handleAction(entry, event));
        } else if (entry.renderedArtifactsHtml === html) return;
        output.setAttribute('aria-label', state.artifacts.length ? '结果文件' : jobs.length ? '文档处理任务' : '任务结果');
        const focused = output.contains(document.activeElement) ? document.activeElement.dataset : null;
        PivotSafeHtml.setHtml(output, html);
        entry.renderedArtifactsHtml = html;
        if (focused) Array.from(output.querySelectorAll('[data-task-action]')).find(node => node.dataset.taskAction === focused.taskAction
            && node.dataset.taskArtifact === focused.taskArtifact && node.dataset.taskRendition === focused.taskRendition
            && node.dataset.taskJob === focused.taskJob && node.dataset.taskOutput === focused.taskOutput)?.focus({ preventScroll: true });
    }

    function render(entry) {
        const { state, element } = entry;
        if (!element) return;
        renderArtifacts(entry);
        let panel = element.querySelector('.chat-task-panel');
        if (!panel) {
            panel = document.createElement('section');
            panel.className = 'chat-task-panel';
            element.insertBefore(panel, element.querySelector('.text-body') || element.firstChild);
        }
        const rows = model().records(state);
        const terminal = model().isTerminal(state.run.status);
        const hasError = ['error', 'failed', 'completed_with_errors'].includes(state.run.status)
            || Boolean(state.run.error_message && ['partial', 'error', 'failed', 'cancelled'].includes(state.run.status));
        const waitingAction = ['needs_input', 'approval_required', 'waiting_approval', 'awaiting_approval', 'awaiting_commit'].includes(state.run.status)
            || Boolean(state.approval);
        const completedCleanly = state.run.status === 'completed' && !hasError && !waitingAction;
        const previousProcess = panel.querySelector('.chat-task-process');
        if (previousProcess && previousProcess.open !== entry.renderedExpanded) state.expanded = previousProcess.open;
        const expanded = state.expanded === true;

        const tools = rows.filter(row => row.kind === 'tool').length;
        const connectionProblem = state.connection === 'unavailable' && !terminal;
        const unavailable = state.connection === 'forbidden';
        const summary = connectionProblem || unavailable ? model().summary(state) : '';
        const tone = connectionProblem ? 'warning' : ['error', 'failed'].includes(state.run.status) ? 'error'
            : completedCleanly ? 'complete' : ['partial', 'completed_with_errors', 'needs_input'].includes(state.run.status) ? 'warning'
                : state.run.status === 'cancelled' ? 'cancelled' : 'active';
        panel.dataset.tone = tone;
        panel.dataset.taskCompleted = completedCleanly ? 'true' : 'false';
        const verification = state.verification;
        const showVerification = !unavailable && verification && ((terminal && state.run.status !== 'cancelled')
            || ['awaiting_commit', 'needs_input'].includes(state.run.status));
        const verificationMissingMarkup = showVerification && verification.missing?.length
            ? `<p class="chat-task-verification-missing">${verification.needsBusinessInput ? '请补充' : '待处理'}：${verification.missing.map(escape).join('；')}</p>` : '';
        const verificationBadgeMarkup = showVerification
            ? `<div role="status" class="chat-task-verification${verificationMissingMarkup ? ' has-missing' : ''}" data-verification-status="${attr(verification.status)}">${escape(verification.label || '暂无独立核验记录')}${verificationMissingMarkup}</div>` : '';
        const verificationMarkup = verificationBadgeMarkup;
        const showVerificationInline = showVerification && !completedCleanly && verification.status !== 'unknown';
        const waitingForDevice = state.run.workspaceMode && !terminal && !waitingAction && state.run.status === 'executing' &&
            state.activeOperations?.find(row => row.location?.startsWith('我的电脑'));
        const statusLabel = waitingForDevice && !connectionProblem ? '等待本机返回' + waitingForDevice.title : connectionProblem ? '连接异常' : state.run.statusText || model().labels[state.run.status] || '正在确认';
        const emptyText = connectionProblem ? '执行记录暂时无法读取。可以重新连接，或直接停止此任务。'
            : terminal ? '当前任务暂无执行记录。' : state.run.status === 'queued' ? '任务正在排队，开始后将显示操作记录。' : '正在等待第一条执行记录…';
        const countText = tools ? `${tools} 项操作` : rows.length ? `${rows.length} 条记录` : '';
        const start = model().timestamp(state.run.started_at || (!state.run.workspaceMode && state.run.created_at));
        const end = model().timestamp(state.run.completed_at || (!state.run.workspaceMode && state.run.updated_at));
        const elapsed = terminal && start && end > start ? model().duration(end - start) : '';
        const processMeta = [elapsed ? `用时 ${elapsed}` : state.run.workspaceMode && terminal ? '用时未知' : '', countText && state.older?.hasMore ? `已加载 ${countText}` : countText].filter(Boolean).join(' · ');
        const hasRounds = Boolean(state.progress?.totalRoundLimit && state.run.run_mode !== 'dag');
        const segmentRoundCount = Number(state.progress?.segmentRoundCount || 0);
        const segmentRoundLimit = Number(state.progress?.segmentRoundLimit || 0);
        const totalRoundCount = Number(state.progress?.totalRoundCount || 0);
        const totalRoundLimit = Number(state.progress?.totalRoundLimit || 0);
        const roundsText = hasRounds
            ? (segmentRoundCount === totalRoundCount && segmentRoundLimit === totalRoundLimit
                ? `${totalRoundCount}/${totalRoundLimit} 轮`
                : `本段 ${segmentRoundCount}/${segmentRoundLimit} · 累计 ${totalRoundCount}/${totalRoundLimit} 轮`)
            : '';
        const cleanTitle = displayTitle(state.run.title);
        const recent = !state.run.workspaceMode && !expanded && !terminal && !waitingAction && !connectionProblem && state.run.status !== 'verifying'
            ? model().recentOperations(rows, state.activeOperations) : [];
        const lastIssue = hasError && !state.run.error_message ? rows.findLast(row => ['failed', 'denied', 'rejected', 'uncertain'].includes(row.status)) : null;
        const terminalNote = state.run.error_message && (hasError || ['partial', 'cancelled'].includes(state.run.status))
            ? state.run.error_message : lastIssue?.detail || lastIssue?.title;
        const processTitle = attr(cleanTitle || '查看执行记录');
        const olderButton = state.older?.hasMore
            ? button('older', entry.busyAction === 'older' ? '正在加载更早记录…' : '加载更早记录', '加载更早的执行记录', 'btn-secondary', '', entry.busyAction === 'older')
            : '';
        const footerControls = controlsMarkup(entry);
        const footerVerification = showVerificationInline || verificationMissingMarkup ? '' : verificationBadgeMarkup;
        const footerMarkup = footerControls || footerVerification
            ? `<div class="chat-task-footer">${footerControls}${footerVerification}</div>` : '';
        const workspace = !unavailable && state.run.workspaceMode && window.Pivot.moduleApi('chat.workspaceTimeline');
        const stages = workspace ? workspace.timeline(rows, state, expanded) : '';
        const detailMarkup = expanded ? `<div class="chat-task-detail">
                ${olderButton ? `<div class="chat-task-older-bar">${olderButton}</div>` : ''}
                ${stages || (rows.length ? `<ol class="chat-task-records">${rows.map(row => recordMarkup(row, state)).join('')}</ol>` : `<p class="chat-task-empty">${escape(emptyText)}</p>`)}
                ${showVerificationInline || !verificationMissingMarkup ? '' : verificationMarkup}
                ${footerMarkup}</div>` : '';
        const dockActive = syncApprovalDock(entry);
        syncControlDock();
        window.Pivot.moduleApi('chat.generations')?.syncControls?.();
        const showApproval = !unavailable && Boolean(state.approval) && !terminal;
        const approvalInlineHtml = !showApproval ? '' : dockActive
            ? `<div class="chat-task-approval-hint is-docked">等待确认：${escape(state.approval.title)} · 请在输入框上方处理</div>`
            : approvalMarkup(state);
        const html = `<div class="chat-task-header"><details class="chat-task-process"${expanded ? ' open' : ''}>
                <summary title="${processTitle}"><span class="chat-task-process-label">执行记录</span><span class="chat-task-status-summary" role="status">${escape(statusLabel)}</span>${processMeta ? `<span class="chat-task-process-meta">${escape(processMeta)}</span>` : ''}${roundsText && (!workspace || expanded) ? `<span class="chat-task-process-rounds" title="执行轮次">${escape(roundsText)}</span>` : ''}</summary>
            </details>${controlsMarkup(entry, true)}</div>${detailMarkup}
            ${!expanded ? stages : ''}
            ${workspace ? workspace.changes(state.run, state, button) : ''}
            ${!stages && !unavailable && !terminal && state.run.workspaceProgress?.length ? `<div class="chat-task-current-action" role="status">${state.run.workspaceProgress.slice(0, expanded ? 6 : 1).map(escape).join('<br>')}</div>` : ''}
            ${recent.length ? `<ol class="chat-task-recent" aria-label="最近操作">${recent.map(row => recordMarkup(row, state, true)).join('')}</ol>` : ''}
            ${summary ? `<p class="chat-task-current-action" role="status">${connectionProblem && cleanTitle ? escape(cleanTitle) + ' · ' : ''}${escape(summary)}${connectionProblem && state.highWater >= 0 ? ` · 上次状态 ${escape(state.run.statusText || model().labels[state.run.status] || '')}` : ''}</p>` : ''}
            ${state.actionFeedback ? `<p class="chat-task-feedback" role="status">${escape(state.actionFeedback)}</p>` : ''}
            ${approvalInlineHtml}
            ${['waiting_approval', 'awaiting_approval'].includes(state.run.status) && !state.approval ? `<div class="chat-task-approval-hint">审批已发起 ${button('details', '查看审批进度', '查看审批对象与处理进度')}</div>` : ''}
            ${showVerificationInline ? verificationMarkup : ''}
            ${terminalNote ? `<p class="chat-task-result-note chat-task-error-note">${escape(terminalNote)}</p>` : ''}
            ${!unavailable && state.warnings?.length ? `<p class="chat-task-result-note">${state.warnings.map(item => escape(item.message)).join('；')}</p>` : ''}`;
        if (entry.renderedHtml === html) return;
        const selection = workspace && window.getSelection?.();
        if (selection && !selection.isCollapsed && (panel.contains(selection.anchorNode) || panel.contains(selection.focusNode))) {
            // 终态后可能不再有下一次刷新，松开选区时按最新状态补绘。
            if (!entry.pendingSelectionRender) {
                entry.pendingSelectionRender = () => {
                    entry.pendingSelectionRender = null;
                    if (panel.isConnected && entry.element === element) render(entry);
                };
                document.addEventListener('selectionchange', entry.pendingSelectionRender, { once: true });
            }
            return;
        }
        if (entry.pendingSelectionRender) {
            document.removeEventListener('selectionchange', entry.pendingSelectionRender);
            entry.pendingSelectionRender = null;
        }
        const focused = panel.contains(document.activeElement) ? document.activeElement : null;
        const disclosureKey = focused?.closest('[data-task-disclosure]')?.dataset.taskDisclosure;
        const keepProcessFocus = focused?.parentElement?.classList.contains('chat-task-process') && focused.matches('summary');
        const approvalBinding = state.approval?.binding;
        const sameApproval = entry.renderedApprovalBinding && approvalBinding && ['inputHash', 'key', 'requestedAt']
            .every(key => entry.renderedApprovalBinding[key] === approvalBinding[key]);
        const remember = sameApproval && panel.querySelector('[data-task-approval-remember]')?.checked;
        const previousRecords = panel.querySelector('.chat-task-records');
        const previousScroll = previousRecords?.scrollTop || 0;
        const followLatest = !terminal && (!previousRecords || previousRecords.scrollHeight - previousScroll - previousRecords.clientHeight < 8);
        PivotSafeHtml.setHtml(panel, html);
        entry.renderedHtml = html;
        entry.renderedExpanded = expanded;
        entry.renderedApprovalBinding = approvalBinding;
        const rememberInput = panel.querySelector('[data-task-approval-remember]');
        if (remember && rememberInput) rememberInput.checked = true;
        const process = panel.querySelector('.chat-task-process');
        const recordList = panel.querySelector('.chat-task-records');
        if (recordList && entry.busyAction !== 'older') recordList.scrollTop = followLatest ? recordList.scrollHeight : previousScroll;
        process?.addEventListener('toggle', () => {
            if (!process.isConnected || process.open === expanded) return;
            state.expanded = process.open;
            render(entry);
        });
        panel.querySelectorAll('[data-task-disclosure]').forEach(details => {
            details.addEventListener('click', event => {
                if (event.target.closest('summary')?.parentElement !== details) return;
                state.disclosures ||= new Set();
                state.workspaceClosed ||= new Set();
                if (details.open) state.workspaceClosed.add(details.dataset.taskDisclosure);
                else state.workspaceClosed.delete(details.dataset.taskDisclosure);
                if (details.open) state.disclosures.delete(details.dataset.taskDisclosure);
                else state.disclosures.add(details.dataset.taskDisclosure);
            });
        });
        panel.onclick = event => handleAction(entry, event);
        if (focused?.dataset.taskAction) {
            const replacement = Array.from(panel.querySelectorAll('[data-task-action]')).find(node => !node.disabled && node.dataset.taskAction === focused.dataset.taskAction
                && node.getAttribute('aria-label') === focused.getAttribute('aria-label'));
            (replacement || process?.querySelector('summary'))?.focus({ preventScroll: true });
        }
        else if (keepProcessFocus) process?.querySelector('summary')?.focus({ preventScroll: true });
        else if (disclosureKey) Array.from(panel.querySelectorAll('[data-task-disclosure]')).find(node => node.dataset.taskDisclosure === disclosureKey)
            ?.querySelector('summary')?.focus({ preventScroll: true });
        else if (sameApproval && focused?.hasAttribute('data-task-approval-remember')) rememberInput?.focus({ preventScroll: true });
    }

    window.Pivot.exposeModule('chat.taskRender', { render, dateText, clearApprovalDock, syncApprovalDock, clearControlDock, syncControlDock });
})();
