/* 个人工作台：展示当前账号的可处理事项、自动化、最近工作与常用入口。 */
(function () {
    const ICONS = {
        chat: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>',
        'official-writing': '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/><line x1="10" x2="8" y1="9" y2="9"/></svg>',
        'modeling-3d': '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10"/></svg>',
        'data-analysis': '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="4" height="12" x="3" y="9" rx="1"/><rect width="4" height="18" x="10" y="3" rx="1"/><rect width="4" height="8" x="17" y="13" rx="1"/></svg>',
        knowledge: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/><path d="M6 6h10"/><path d="M6 10h10"/></svg>',
        workflows: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="6" rx="1.5"/><path d="M12 9v3"/><path d="M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2"/><rect x="3" y="16" width="6" height="6" rx="1.5"/><rect x="15" y="16" width="6" height="6" rx="1.5"/></svg>',
        regulations: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="M7 21h10"/><path d="M12 3v18"/><path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/></svg>',
        ocr: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3H5a2 2 0 0 0-2 2v2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M3 17v2a2 2 0 0 0 2 2h2"/><line x1="7" x2="17" y1="12" y2="12"/></svg>',
        'pdf-tools': '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><circle cx="12" cy="15" r="2"/></svg>',
        check: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
        sparkle: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>',
        fileText: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/></svg>',
        dataset: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>',
        presentation: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 18v3"/><path d="M7 14V10"/><path d="M11 14V7"/><path d="M15 14v-2"/></svg>',
        mindmap: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><circle cx="3" cy="6" r="2"/><circle cx="3" cy="18" r="2"/><circle cx="21" cy="6" r="2"/><circle cx="21" cy="18" r="2"/><path d="M5 6h4l3 6-3 6H5"/><path d="M19 6h-4l-3 6 3 6h4"/></svg>'
    };

    const shortcutIconNames = { presentations: 'presentation', mindmaps: 'mindmap', 'data-modeling': 'dataset' };

    const ARTIFACT_TYPE_LABELS = {
        presentation: 'PPT 演示文稿',
        ppt_master: 'PPT 智能制作',
        official_writing: '公文写作',
        mindmap: '思维导图',
        summary: '摘要文档',
        report: '分析报告',
        table: '数据表格',
        document: '文档成果',
        markdown: '文档成果',
        code: '代码成果',
        chart: '图表成果'
    };

    const shortcutOptions = () => state.dashboard?.shortcutOptions || [];
    const DISPLAY_LIMITS = {
        attention: 8,
        recentWork: 8,
        automationPlans: 2,
        automationWorkflows: 2,
        automationRecentRuns: 5,
        automationTotalRows: 6
    };
    const state = { dashboard: null, loading: false, requestId: 0, recentFilter: 'all', attentionFilter: 'all' };
    const ATTENTION_TITLE_MAP = {
        'dag run completed': '工作流执行完成', 'dag run failed': '工作流执行异常', 'dag run error': '工作流执行异常',
        'run completed': '自主任务执行完成', 'agent run completed': '自主任务执行完成', 'run failed': '自主任务运行失败',
        'agent run failed': '自主任务运行失败', 'run cancelled': '自主任务已停止', 'agent run cancelled': '自主任务已停止',
        'task completed with errors': '任务执行完成（含局部告警）', 'approval required': '任务需要审批'
    };
    const isActionAttention = item => ['approval', 'evolution', 'run'].includes(String(item?.sourceType || ''));
    const isUnreadNotice = item => Boolean(item?.unread) && ['notification', 'event'].includes(String(item?.sourceType || ''));
    const formatAttentionTitle = value => {
        const cleaned = sanitizeWorkbenchText(value);
        return cleaned ? (ATTENTION_TITLE_MAP[cleaned.toLowerCase()] || ATTENTION_TITLE_MAP[cleaned] || cleaned) : '待处理事项';
    };

    function sanitizeWorkbenchText(value) {
        let text = String(value || '');
        if (!text) return '';
        text = text.split(/\n---\s*\n【参考文档/)[0];
        text = text.replace(/!\[([^\]]*)\]\(\/uploads\/[^)]+\)/g, (_, alt) => {
            const cleanAlt = String(alt || '').trim();
            return cleanAlt ? `（图片：${cleanAlt}）` : '（图片）';
        });
        text = text.replace(/\[(?:附件|文件)[:：]\s*([^\]]+)\]\(\/uploads\/[^)]+\)/g, (_, name) => `（${String(name || '').trim()}）`);
        text = text.replace(/\[([^\]]+)\]\(\/uploads\/[^)]+\)/g, (_, name) => `（${String(name || '').trim()}）`);
        text = text.replace(/\/uploads\/[^\s)\]]+/g, '');
        return text.replace(/\s+/g, ' ').replace(/\s+（/g, '（').trim();
    }

    function formatRelativeTime(value) {
        const time = new Date(value || '').getTime();
        if (!Number.isFinite(time)) return '刚刚';
        const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
        if (minutes < 1) return '刚刚';
        if (minutes < 60) return `${minutes} 分钟前`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours} 小时前`;
        if (hours < 48) return '昨天';
        return `${Math.floor(hours / 24)} 天前`;
    }

    function formatScheduledTime(value) {
        const time = new Date(value || '').getTime();
        if (!Number.isFinite(time)) return '时间待定';
        const minutes = Math.round((time - Date.now()) / 60000);
        if (minutes <= 0) return '已到计划时间';
        if (minutes < 60) return `${minutes} 分钟后`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours} 小时后`;
        return `${Math.floor(hours / 24)} 天后`;
    }

    function formatWorkbenchDate() {
        const now = new Date();
        const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
        return `今天是${now.getFullYear()}年 ${now.getMonth() + 1} 月 ${now.getDate()} 日，${weekdays[now.getDay()]}`;
    }

    function getSearchShortcutLabel() {
        if (typeof navigator === 'undefined') return 'Ctrl K';
        const platform = String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '');
        return /Mac|iPhone|iPad|iPod/i.test(platform) ? '⌘ K' : 'Ctrl K';
    }

    function renderSearchShortcutLabel() {
        const shortcut = document.getElementById('personal-search-shortcut');
        if (shortcut) shortcut.textContent = getSearchShortcutLabel();
    }

    function createEmpty(message, options = {}) {
        const node = document.createElement('div');
        node.className = 'personal-empty';
        if (options.iconSvg) {
            const iconWrap = document.createElement('span');
            iconWrap.className = 'personal-empty-icon';
            PivotSafeHtml.setHtml(iconWrap, options.iconSvg);
            node.appendChild(iconWrap);
        }
        const text = document.createElement('p');
        text.className = 'personal-empty-text';
        text.textContent = message;
        node.appendChild(text);
        if (options.actionText && typeof options.onAction === 'function') {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-secondary personal-empty-action';
            btn.textContent = options.actionText;
            btn.addEventListener('click', options.onAction);
            node.appendChild(btn);
        }
        return node;
    }

    function clear(node) {
        if (node) node.replaceChildren();
    }

    function appendText(parent, tag, className, content) {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = content;
        parent.appendChild(node);
        return node;
    }

    function syncFilterTabs(selector, attr, value) {
        document.querySelectorAll(selector).forEach(tab => {
            const active = tab.dataset[attr] === value;
            tab.classList.toggle('is-active', active);
            tab.setAttribute('aria-selected', active ? 'true' : 'false');
        });
    }

    function renderAttention(items = [], unavailable = false) {
        const container = document.getElementById('personal-attention-list');
        if (!container) return;
        clear(container);
        syncFilterTabs('[data-personal-attention-filter]', 'personalAttentionFilter', state.attentionFilter);

        const allItems = Array.isArray(items) ? items : [];
        const filtered = state.attentionFilter === 'action'
            ? allItems.filter(isActionAttention)
            : state.attentionFilter === 'notice'
                ? allItems.filter(item => !isActionAttention(item))
                : allItems;
        const list = filtered.slice(0, DISPLAY_LIMITS.attention);
        const countBadge = document.getElementById('personal-attention-count');
        if (countBadge) {
            countBadge.textContent = allItems.length ? String(allItems.length) : '';
            countBadge.classList.toggle('hidden', allItems.length === 0);
        }
        const readAllBtn = document.getElementById('personal-attention-read-all');
        if (readAllBtn) readAllBtn.classList.toggle('hidden', !allItems.some(isUnreadNotice));
        if (!list.length) {
            const emptyMsg = unavailable
                ? '待办暂时无法读取。'
                : state.attentionFilter === 'action'
                    ? '暂无待审批或待提交事项。'
                    : state.attentionFilter === 'notice'
                        ? '暂无未读提醒。'
                        : '暂无待办，所有事项均已处理完毕。';
            return container.appendChild(createEmpty(emptyMsg, unavailable
                ? { actionText: '重试', onAction: () => loadPersonalWorkbench() }
                : { iconSvg: ICONS.check }));
        }

        list.forEach(item => {
            const wrapper = document.createElement('div');
            wrapper.className = 'personal-attention-item';
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'personal-row personal-attention-row';
            const sourceId = String(item.sourceId || item.id || '');
            const relatedSourceIds = Array.isArray(item.relatedSourceIds) && item.relatedSourceIds.length
                ? item.relatedSourceIds.map(String) : (sourceId ? [sourceId] : []);
            row.dataset.personalItemType = item.sourceType || '';
            row.dataset.personalRunId = item.runId || '';

            const isErrorNotice = item.sourceType === 'notification' && (item.type === 'error' || /(?:失败|异常|熔断|错误)/.test(String(item.title || '')));
            const risk = item.risk || (isErrorNotice ? 'high' : 'low');
            const dot = document.createElement('span');
            const riskClass = risk === 'high' ? 'personal-dot-danger' : risk === 'medium' ? 'personal-dot-warning' : 'personal-dot-success';
            dot.className = `personal-dot ${riskClass}`;
            dot.setAttribute('aria-hidden', 'true');

            const copy = document.createElement('span');
            copy.className = 'personal-row-copy';
            const titleText = formatAttentionTitle(item.title);
            const titleNode = appendText(copy, 'strong', 'personal-row-title', titleText);
            titleNode.title = titleText;

            let bodyText = sanitizeWorkbenchText(item.body);
            bodyText = bodyText.replace(/任务状态：\s*([a-zA-Z_]+)/g, (match, s) => {
                const statusLabel = window.Pivot?.moduleApi?.('agent.runUtils')?.statusLabel?.(s);
                return statusLabel ? `任务状态：${statusLabel}` : match;
            });
            const relTime = formatRelativeTime(item.updatedAt || item.createdAt);
            const duplicateCount = Math.max(1, Number(item.duplicateCount || 1));
            const metaParts = [bodyText || '等待处理', relTime, ...(duplicateCount > 1 ? [`同类提醒 ×${duplicateCount}`] : [])];
            const metaNode = appendText(copy, 'span', 'personal-row-meta', metaParts.join(' · '));
            metaNode.title = bodyText || titleText;

            const badgeText = item.badgeText || (
                item.sourceType === 'approval' ? '待审批'
                : item.sourceType === 'evolution' ? '待审核'
                : ['waiting_approval', 'approval_required', 'awaiting_approval'].includes(item.status) ? '待审批'
                    : item.status === 'awaiting_commit' ? '待提交'
                : isErrorNotice ? '执行异常'
                : risk === 'high' ? '高优先级'
                : item.unread ? '待查看'
                : '待处理'
            );
            const pillColorClass = risk === 'high' || badgeText === '高优先级' || badgeText === '执行异常'
                ? 'personal-pill-danger'
                : (risk === 'medium' || ['待查看', '待审批', '待审核', '待提交'].includes(badgeText))
                    ? 'personal-pill-warning'
                    : 'personal-pill-success';

            const badge = appendText(row, 'span', `personal-pill-badge ${pillColorClass}`, badgeText);
            badge.setAttribute('aria-label', badge.textContent);
            row.prepend(dot, copy);
            wrapper.appendChild(row);

            if (isUnreadNotice(item) && sourceId) {
                const dismiss = appendText(wrapper, 'button', 'btn-secondary personal-attention-dismiss', '已读');
                dismiss.type = 'button';
                dismiss.title = '标为已读';
                dismiss.setAttribute('aria-label', `将「${titleText}」标为已读`);
                dismiss.dataset.personalAttentionDismiss = '1';
                dismiss.dataset.personalItemType = item.sourceType || '';
                dismiss.dataset.personalItemId = sourceId;
                if (relatedSourceIds.length > 1) dismiss.dataset.personalRelatedIds = relatedSourceIds.join(',');
            }
            container.appendChild(wrapper);
        });
    }

    function renderAutomation({ workflows = [], plans = [], recentRuns = [] } = {}) {
        const container = document.getElementById('personal-automation-list');
        if (!container) return;
        clear(container);

        const visiblePlans = Array.isArray(plans) ? plans.slice(0, DISPLAY_LIMITS.automationPlans) : plans;
        const visibleWorkflows = Array.isArray(workflows) ? workflows.slice(0, DISPLAY_LIMITS.automationWorkflows) : workflows;
        const usedSlots = (Array.isArray(visiblePlans) ? visiblePlans.length : 0)
            + (Array.isArray(visibleWorkflows) ? visibleWorkflows.length : 0);
        const maxRecentRuns = Math.max(
            2,
            Math.min(DISPLAY_LIMITS.automationRecentRuns, DISPLAY_LIMITS.automationTotalRows - usedSlots)
        );

        const groups = [
            {
                title: '即将运行的计划', items: visiblePlans, empty: '暂无待执行计划。', action: 'open-schedules',
                description: item => formatScheduledTime(item.nextRunAt)
            },
            {
                title: '我发布的工作流', items: visibleWorkflows, empty: '暂无已发布工作流。', action: 'open-workflow',
                description: item => `已发布版本 ${item.version}`
            }
        ];
        for (const group of groups) {
            const section = document.createElement('section');
            section.className = 'personal-automation-group';
            const heading = document.createElement('header');
            heading.className = 'personal-automation-heading';
            appendText(heading, 'h4', '', group.title);
            if (group.action === 'open-schedules') {
                const button = appendText(heading, 'button', 'btn-secondary personal-card-link', '计划任务');
                button.type = 'button';
                button.dataset.personalAction = group.action;
            }
            section.appendChild(heading);
            if (!group.items?.length) appendText(section, 'p', 'personal-automation-empty', group.items ? group.empty : '暂时无法读取。');
            for (const item of group.items || []) {
                const row = document.createElement('div');
                row.className = 'personal-automation-row';
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'personal-row';
                button.dataset.personalAction = group.action;
                button.dataset.personalAutomationId = item.id;
                appendText(button, 'strong', 'personal-row-title', item.name);
                appendText(button, 'span', 'personal-row-meta', group.description(item));
                row.appendChild(button);
                if (item.lastRunId) {
                    const lastRun = appendText(row, 'button', 'btn-secondary personal-card-link', `上次：${item.lastRunStatus}`);
                    lastRun.type = 'button';
                    lastRun.dataset.personalRecentId = item.lastRunId;
                    lastRun.dataset.personalRecentKind = 'run';
                    lastRun.setAttribute('aria-label', `查看${item.name}上次运行：${item.lastRunStatus}`);
                }
                section.appendChild(row);
            }
            container.appendChild(section);
        }

        const runSection = document.createElement('section');
        runSection.className = 'personal-automation-group';
        const runHeading = document.createElement('header');
        runHeading.className = 'personal-automation-heading';
        appendText(runHeading, 'h4', '', '最近运行记录');
        const runsLink = appendText(runHeading, 'button', 'btn-secondary personal-card-link', '运行记录');
        runsLink.type = 'button';
        runsLink.dataset.personalAction = 'open-runs';
        runSection.appendChild(runHeading);
        if (Array.isArray(recentRuns) && recentRuns.length) {
            for (const run of recentRuns.slice(0, maxRecentRuns)) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'personal-row personal-automation-run-row';
                button.dataset.personalRecentId = run.id;
                button.dataset.personalRecentKind = 'run';
                setJobTarget(button, run.target);
                const copy = document.createElement('span');
                copy.className = 'personal-row-copy';
                appendText(copy, 'strong', 'personal-row-title', sanitizeWorkbenchText(run.title) || '未命名运行');
                appendText(copy, 'span', 'personal-row-meta', `${run.kind || '运行'} · ${formatRelativeTime(run.updatedAt)}`);
                const tone = ['failed', 'error'].includes(String(run.status || '')) ? 'personal-pill-danger'
                    : run.status === 'completed' ? 'personal-pill-success' : 'personal-pill-warning';
                const pill = appendText(button, 'span', `personal-pill-badge ${tone}`, run.statusText || '状态未知');
                button.prepend(copy);
                pill.setAttribute('aria-label', pill.textContent);
                runSection.appendChild(button);
            }
        } else {
            appendText(runSection, 'p', 'personal-automation-empty', '暂无近期运行记录。');
        }
        container.appendChild(runSection);
    }

    function syncRecentFilterTabs() {
        syncFilterTabs('[data-personal-recent-filter]', 'personalRecentFilter', state.recentFilter);
    }

    function setJobTarget(row, target) {
        if (target?.type !== 'job') return;
        row.dataset.personalJobApp = target.app;
        row.dataset.personalJobId = target.id;
    }

    function renderRecentWork(items = []) {
        const container = document.getElementById('personal-recent-list');
        if (!container) return;
        clear(container);
        syncRecentFilterTabs();

        const allItems = Array.isArray(items) ? items : [];
        const kinds = { session: ['session'], artifact: ['artifact', 'presentation'], task: ['run', 'job'] }[state.recentFilter];
        const filtered = kinds ? allItems.filter(item => kinds.includes(item.kind || 'session')) : allItems;
        const list = filtered.slice(0, DISPLAY_LIMITS.recentWork);
        if (!list.length) {
            if (state.recentFilter === 'task') return container.appendChild(createEmpty('暂无近期任务。可搜索历史作业和运行记录。', { iconSvg: ICONS.fileText }));
            const emptyMsg = state.recentFilter === 'session'
                ? '暂无最近对话记录。'
                : state.recentFilter === 'artifact'
                    ? '暂无最近应用文稿，前往应用中心新建一份即可在此续接。'
                    : '还没有可继续的工作。发起一次对话或打开专业应用即可在这里看到它。';
            return container.appendChild(createEmpty(emptyMsg, {
                iconSvg: state.recentFilter === 'artifact' ? ICONS.fileText : ICONS.chat,
                actionText: state.recentFilter === 'artifact' ? '打开应用中心' : '发起新对话',
                onAction: () => openShortcut(state.recentFilter === 'artifact' ? 'apps' : 'chat')
            }));
        }

        list.forEach(item => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'personal-row personal-recent-row';
            const kind = item.kind || 'session';
            const artifactType = String(item.artifactType || (kind === 'presentation' ? 'presentation' : ''));
            const targetId = item.targetId || item.id || '';
            row.dataset.personalRecentKind = kind;
            row.dataset.personalRecentId = targetId;
            setJobTarget(row, item.target);
            if (artifactType) row.dataset.personalRecentArtifactType = artifactType;
            if (item.targetId) row.dataset.personalRecentTargetId = item.targetId;
            if (item.runId) row.dataset.personalRecentRunId = item.runId;
            if (item.documentId) row.dataset.personalRecentDocumentId = item.documentId;
            if (item.masterTaskId) row.dataset.personalRecentMasterTaskId = item.masterTaskId;
            if (item.nativeDocumentId) row.dataset.personalRecentNativeDocumentId = item.nativeDocumentId;
            if (item.title) row.dataset.personalRecentTitle = item.title;

            const iconBox = document.createElement('span');
            const isPpt = kind === 'presentation' || artifactType === 'presentation' || artifactType === 'ppt_master';
            const isPptIcon = isPpt || artifactType === 'presentation_native' || /^presentation_[a-f0-9]{16}$/i.test(artifactType);
            const isDoc = artifactType === 'official_writing' || /^official_[a-z0-9_-]+$/i.test(artifactType);
            const isMindmap = artifactType === 'mindmap';
            const boxClass = item.iconBoxClass || (isPptIcon ? 'icon-box-blue' : isMindmap ? 'icon-box-purple' : kind === 'artifact' ? (isDoc ? 'icon-box-blue' : 'icon-box-purple') : kind === 'session' ? 'icon-box-green' : 'icon-box-amber');
            iconBox.className = `personal-row-icon-box ${boxClass}`;
            const iconSvg = item.iconSvg || (isPptIcon ? ICONS.presentation : isMindmap ? (ICONS.mindmap || ICONS.fileText) : (isDoc || kind === 'artifact') ? ICONS.fileText : kind === 'session' ? ICONS.chat : ICONS.dataset);
            PivotSafeHtml.setHtml(iconBox, iconSvg);
            iconBox.setAttribute('aria-hidden', 'true');

            const copy = document.createElement('span');
            copy.className = 'personal-row-copy';
            const fallbackTitle = isPpt ? '未命名演示文稿' : (isDoc ? '未命名公文' : (isMindmap ? '未命名思维导图' : '未命名工作'));
            appendText(copy, 'strong', 'personal-row-title', sanitizeWorkbenchText(item.title) || fallbackTitle);
            let metaText = String(item.meta || ARTIFACT_TYPE_LABELS[artifactType] || (isPpt ? 'PPT 演示文稿' : (isDoc ? '公文写作' : (isMindmap ? '思维导图' : '最近更新'))));
            if (Object.hasOwn(ARTIFACT_TYPE_LABELS, metaText.trim().toLowerCase())) {
                metaText = ARTIFACT_TYPE_LABELS[metaText.trim().toLowerCase()];
            }
            metaText = metaText.replace(/任务状态：\s*([a-zA-Z_]+)/g, (match, s) => {
                const statusLabel = window.Pivot?.moduleApi?.('agent.runUtils')?.statusLabel?.(s);
                return statusLabel ? `任务状态：${statusLabel}` : match;
            });
            appendText(copy, 'span', 'personal-row-meta', metaText);

            const timeStr = item.timeText || formatRelativeTime(item.updatedAt);
            const time = appendText(row, 'time', 'personal-row-time', timeStr);
            if (item.updatedAt) time.dateTime = item.updatedAt;

            row.prepend(iconBox, copy);
            container.appendChild(row);
        });
    }

    function renderShortcuts(shortcuts = []) {
        const container = document.getElementById('personal-shortcuts-list');
        if (!container) return;
        clear(container);

        const byId = new Map(shortcutOptions().map(option => [option.id, option]));
        const validShortcuts = shortcuts.filter(key => byId.has(key));
        container.style.setProperty('--shortcut-cols', String(Math.max(1, Math.min(validShortcuts.length || 1, 6))));

        validShortcuts.forEach(key => {
            const shortcut = byId.get(key);
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn-secondary personal-shortcut';
            button.dataset.personalShortcut = key;

            const icon = document.createElement('span');
            icon.className = `personal-shortcut-icon personal-shortcut-icon-${key}`;
            PivotSafeHtml.setHtml(icon, ICONS[shortcutIconNames[key] || key] || ICONS.fileText);
            icon.setAttribute('aria-hidden', 'true');
            button.appendChild(icon);

            const info = document.createElement('div');
            info.className = 'personal-shortcut-info';
            appendText(info, 'strong', 'personal-shortcut-title', shortcut.name);
            if (shortcut.hint) appendText(info, 'span', 'personal-shortcut-hint', shortcut.hint);
            button.appendChild(info);

            container.appendChild(button);
        });
    }

    function renderDashboard(dashboard = {}) {
        state.dashboard = dashboard;
        const user = getCurrentUser();
        const userName = user?.nickname || user?.username || '你';
        const hour = new Date().getHours();
        const greeting = hour < 12 ? '上午好' : hour < 18 ? '下午好' : '晚上好';
        const initial = String(userName).trim().slice(0, 1) || '我';

        const heroTitle = document.getElementById('personal-hero-title');
        if (heroTitle) heroTitle.textContent = `${greeting}，${userName}。今天想先处理什么？`;

        const date = document.getElementById('personal-workbench-date');
        if (date) date.textContent = formatWorkbenchDate();

        const railUserInitial = document.getElementById('personal-rail-user-initial');
        if (railUserInitial) railUserInitial.textContent = initial;

        renderAttention(dashboard.inbox, dashboard.inboxUnavailable);
        renderAutomation(dashboard.automation);
        renderRecentWork(dashboard.recentWork);
        renderShortcuts(dashboard.shortcuts);
    }

    async function loadPersonalWorkbench({ silent = false } = {}) {
        const userId = getCurrentUser()?.id;
        if (!userId || state.loading) return;
        const requestId = ++state.requestId;
        const isCurrent = () => requestId === state.requestId && getCurrentUser()?.id === userId;
        state.loading = true;
        try {
            const response = await apiFetch(`${API_BASE}/user/workbench-summary`);
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || '个人工作台数据加载失败');
            if (!isCurrent()) return;
            renderDashboard(data.dashboard || {});
        } catch (error) {
            if (!isCurrent()) return;
            if (!silent) window.Pivot.legacy.showToast?.(error.message || '个人工作台暂时无法加载', 'error');
        } finally {
            if (requestId === state.requestId) state.loading = false;
        }
    }

    function resetPersonalWorkbench() {
        state.requestId++;
        state.dashboard = null;
        state.loading = false;
        state.recentFilter = 'all';
        state.attentionFilter = 'all';
        syncRecentFilterTabs();
        syncFilterTabs('[data-personal-attention-filter]', 'personalAttentionFilter', 'all');
        document.getElementById('personal-attention-read-all')?.classList.add('hidden');
        closeShortcutEditor({ restoreFocus: false });
        closeUserProfileModal();
        for (const id of ['personal-attention-list', 'personal-automation-list', 'personal-recent-list',
            'personal-shortcuts-list']) {
            clear(document.getElementById(id));
        }
        const countBadge = document.getElementById('personal-attention-count');
        if (countBadge) { countBadge.textContent = ''; countBadge.classList.add('hidden'); }
        const input = document.getElementById('personal-quick-task');
        if (input) input.value = '';
        const title = document.getElementById('personal-hero-title');
        if (title) title.textContent = '今天想先处理什么？';
        const avatar = document.getElementById('personal-rail-user-initial');
        if (avatar) avatar.textContent = '我';
    }

    async function openPersonalWorkbench() {
        window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('personal');
        renderSearchShortcutLabel();
        await loadPersonalWorkbench({ silent: Boolean(state.dashboard) });
    }

    async function openShortcut(key) {
        if (key === 'chat') {
            window.Pivot.legacy.setChatSidebarDrawerOpen?.(true);
            window.Pivot.moduleApi?.('chat.sessions')?.clearActiveChatSession?.();
            return window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('chat');
        }
        if (key === 'automation') return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'workflows' });
        if (key === 'tasks') return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'tasks' });
        if (key === 'apps') return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({ home: true });
        if (key === 'knowledge') return window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.();
        if (key === 'workflows') return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'workflows' });
        if (shortcutOptions().some(option => option.id === key)) return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({ app: key });
    }

    async function startConversation() {
        const input = document.getElementById('personal-quick-task');
        const goal = String(input?.value || '').trim();
        await openShortcut('chat');
        const target = document.getElementById('user-input');
        if (!target) return;
        if (goal) {
            target.value = goal;
            target.dispatchEvent(new Event('input', { bubbles: true }));
            if (input) input.value = '';
        }
        target.focus();
    }

    function openShortcutEditor() {
        const modal = document.getElementById('personal-shortcuts-modal');
        const options = document.getElementById('personal-shortcuts-options');
        if (!modal || !options) return;
        const selected = new Set(state.dashboard?.shortcuts || []);
        const byId = new Map(shortcutOptions().map(option => [option.id, option]));
        clear(options);
        for (const key of new Set([...selected, ...byId.keys()])) {
            const shortcut = byId.get(key);
            if (!shortcut) continue;
            const option = document.createElement('label');
            option.className = 'personal-shortcuts-option';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = key;
            checkbox.checked = selected.has(key);
            const copy = document.createElement('span');
            appendText(copy, 'strong', 'personal-shortcuts-option-title', shortcut.name);
            if (shortcut.hint) appendText(copy, 'small', 'personal-shortcuts-option-hint', shortcut.hint);
            option.append(checkbox, copy);
            options.appendChild(option);
        }
        updateShortcutSelection();
        modal.classList.remove('hidden');
        options.querySelector('input')?.focus();
    }
    function closeShortcutEditor({ restoreFocus = true } = {}) {
        const modal = document.getElementById('personal-shortcuts-modal');
        if (!modal || modal.classList.contains('hidden')) return;
        modal.classList.add('hidden');
        if (restoreFocus) document.querySelector('[data-personal-action="edit-shortcuts"]')?.focus();
    }

    function updateShortcutSelection(showEmptyError = false) {
        const shortcuts = [...document.querySelectorAll('#personal-shortcuts-options input:checked')].map(input => input.value);
        const count = document.getElementById('personal-shortcuts-count');
        const error = document.getElementById('personal-shortcuts-error');
        const capacity = state.dashboard?.shortcutCapacity || 0;
        if (count) count.textContent = `已选择 ${shortcuts.length} / ${capacity}`;
        if (error) error.textContent = shortcuts.length > capacity
            ? `最多可保留 ${capacity} 个常用入口，请先取消 ${shortcuts.length - capacity} 个。`
            : showEmptyError && !shortcuts.length ? '请至少保留一个常用入口。' : '';
        return shortcuts;
    }
    async function saveShortcuts() {
        const shortcuts = updateShortcutSelection(true);
        if (!shortcuts.length || shortcuts.length > state.dashboard?.shortcutCapacity) return;
        const userId = getCurrentUser()?.id;
        const originalOrder = state.dashboard?.shortcuts || [];
        const ordered = [...new Set([...originalOrder.filter(key => shortcuts.includes(key)), ...shortcuts])];
        const response = await apiFetch(`${API_BASE}/agents/workbench/shortcuts`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shortcuts: ordered })
        });
        const data = await response.json().catch(() => ({}));
        if (getCurrentUser()?.id !== userId) return;
        if (!response.ok) throw new Error(data.error || '常用入口保存失败');
        state.dashboard = state.dashboard || {};
        state.dashboard.shortcuts = data.shortcuts || ordered;
        if (data.shortcutOptions) state.dashboard.shortcutOptions = data.shortcutOptions;
        if (data.shortcutCapacity !== undefined) state.dashboard.shortcutCapacity = data.shortcutCapacity;
        renderShortcuts(state.dashboard.shortcuts);
        closeShortcutEditor();
        window.Pivot.legacy.showToast?.('常用入口已保存');
    }

    function getCurrentUser() {
        return (typeof currentUser !== 'undefined' && currentUser) || window.Pivot?.legacy?.currentUser || null;
    }

    function openUserProfileModal() {
        const modal = document.getElementById('personal-user-modal');
        if (!modal) return;

        const user = getCurrentUser();
        const userName = user?.nickname || user?.username || '当前用户';
        const account = user?.username ? `@${user.username}` : '@user';
        const initial = String(userName).trim().slice(0, 1) || '我';

        let roleText = '普通用户';
        if (typeof isSuperAdminUser === 'function' && isSuperAdminUser(user)) {
            roleText = '超级管理员';
        } else if (typeof getPermissionLabel === 'function') {
            roleText = getPermissionLabel(user);
        } else if (typeof isAdminUser === 'function' && isAdminUser(user)) {
            roleText = '系统管理员';
        } else if (user?.role === 'admin') {
            roleText = '管理员';
        }

        const avatarLg = document.getElementById('personal-user-avatar-lg');
        if (avatarLg) avatarLg.textContent = initial;

        const nameEl = document.getElementById('personal-user-dialog-title');
        if (nameEl) nameEl.textContent = userName;

        const accountEl = document.getElementById('personal-user-account');
        if (accountEl) accountEl.textContent = account;

        const roleBadge = document.getElementById('personal-user-role-badge');
        if (roleBadge) {
            const isSuper = (typeof isSuperAdminUser === 'function' && isSuperAdminUser(user)) || user?.role === 'admin';
            clear(roleBadge);
            const pill = document.createElement('span');
            pill.className = isSuper ? 'personal-role-pill is-admin' : 'personal-role-pill';
            pill.textContent = roleText;
            roleBadge.appendChild(pill);
        }

        const unitEl = document.getElementById('personal-user-unit');
        if (unitEl) unitEl.textContent = user?.unit || '默认单位';

        const idEl = document.getElementById('personal-user-id');
        if (idEl) idEl.textContent = user?.id !== undefined && user?.id !== null ? String(user.id) : '-';

        const createdEl = document.getElementById('personal-user-created-at');
        if (createdEl) {
            if (user?.created_at) {
                try {
                    if (typeof formatDateToCN === 'function') {
                        createdEl.textContent = formatDateToCN(user.created_at);
                    } else {
                        const d = new Date(String(user.created_at).replace(' ', 'T'));
                        if (!Number.isNaN(d.getTime())) {
                            createdEl.textContent = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
                        } else {
                            createdEl.textContent = String(user.created_at);
                        }
                    }
                } catch {
                    createdEl.textContent = String(user.created_at);
                }
            } else {
                createdEl.textContent = '系统初始用户';
            }
        }

        modal.classList.remove('hidden');
    }

    function closeUserProfileModal() {
        const modal = document.getElementById('personal-user-modal');
        if (modal) modal.classList.add('hidden');
    }

    async function openWorkbenchRunDetail(runId) {
        try {
            await window.Pivot.moduleApi('chat.agentBridge').openChatAgentRunDetail(runId);
        } catch {
            showToast('任务详情加载失败，请再次点击重试。', 'warning');
        }
    }

    async function handleRecentWork(button) {
        if (button.dataset.personalJobId) {
            return window.Pivot.moduleApi('workspaces.workItems').openJob(button.dataset.personalJobApp, button.dataset.personalJobId);
        }
        const kind = button.dataset.personalRecentKind;
        const id = button.dataset.personalRecentId;
        const artifactType = button.dataset.personalRecentArtifactType;
        const targetId = button.dataset.personalRecentTargetId || id;
        const runId = button.dataset.personalRecentRunId;

        if (kind === 'session' && id) {
            window.Pivot.legacy.setChatSidebarDrawerOpen?.(true);
            return window.Pivot.moduleApi?.('chat.sessions')?.selectSession?.(id, undefined, { refreshSidebar: true });
        }
        if (kind === 'presentation' || artifactType === 'presentation') {
            return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
                app: 'presentations',
                presentationId: targetId
            });
        }
        if (artifactType === 'ppt_master') {
            const masterTaskId = button.dataset.personalRecentMasterTaskId;
            if (masterTaskId) {
                return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
                    app: 'presentations',
                    masterTaskId
                });
            }
            const artifactId = targetId || id;
            if (artifactId) {
                return (window.Pivot.moduleApi?.('workspaces.navigation')?.openAgentArtifact
                    || window.Pivot.moduleApi?.('agent.artifacts')?.openVersions)?.(artifactId);
            }
        }
        if (artifactType === 'presentation_native') {
            const nativeDocumentId = button.dataset.personalRecentNativeDocumentId;
            if (nativeDocumentId) {
                return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
                    app: 'presentations',
                    nativeDocumentId,
                    title: button.dataset.personalRecentTitle || ''
                });
            }
            const artifactId = targetId || id;
            if (artifactId) {
                return (window.Pivot.moduleApi?.('workspaces.navigation')?.openAgentArtifact
                    || window.Pivot.moduleApi?.('agent.artifacts')?.openVersions)?.(artifactId);
            }
        }
        if (artifactType === 'official_writing') {
            const documentId = button.dataset.personalRecentDocumentId;
            if (!documentId) return window.Pivot.moduleApi('agent.artifacts')?.openVersions?.(id);
            return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
                app: 'official-writing',
                docId: documentId
            });
        }
        if (/^official_[a-z0-9_-]+$/i.test(artifactType || '')) {
            const documentId = button.dataset.personalRecentDocumentId;
            if (documentId) {
                return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
                    app: 'official-writing',
                    docId: documentId
                });
            }
            if (id) {
                return (window.Pivot.moduleApi?.('workspaces.navigation')?.openAgentArtifact
                    || window.Pivot.moduleApi?.('agent.artifacts')?.openVersions)?.(id);
            }
        }
        if (artifactType === 'mindmap') {
            const artifactId = targetId || id;
            return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({ app: 'mindmaps', artifactId });
        }
        if (runId || (kind === 'run' && id)) {
            return openWorkbenchRunDetail(runId || id);
        }
        if (kind === 'artifact') {
            const artifactId = targetId || id;
            if (artifactId) {
                return (window.Pivot.moduleApi?.('workspaces.navigation')?.openAgentArtifact
                    || window.Pivot.moduleApi?.('agent.artifacts')?.openVersions
                    || window.Pivot.legacy?.loadAgentArtifactModal)?.(artifactId);
            }
            return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'tasks', status: 'completed' });
        }
        window.Pivot.legacy.setChatSidebarDrawerOpen?.(true);
        return window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('chat');
    }

    async function markAttentionItemRead(sourceType, sourceId, relatedIds = []) {
        const userId = getCurrentUser()?.id;
        const ids = [...new Set([String(sourceId || ''), ...relatedIds.map(String)].filter(Boolean))];
        if (!ids.length) return;
        const isNotification = sourceType === 'notification';
        try {
            const responses = await Promise.all(ids.map(id => apiFetch(
                isNotification ? `${API_BASE}/agents/inbox/notification/${encodeURIComponent(id)}/read`
                    : `${API_BASE}/agents/inbox/${encodeURIComponent(sourceType)}/${encodeURIComponent(id)}/read`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
            )));
            if (responses.some(response => !response.ok)) throw new Error('待办标记已读失败，请重试。');
            if (getCurrentUser()?.id === userId && state.dashboard) {
                const idSet = new Set(ids);
                state.dashboard.inbox = state.dashboard.inbox.filter(item =>
                    item.sourceType !== sourceType || !idSet.has(String(item.sourceId || item.id)));
                renderAttention(state.dashboard.inbox, state.dashboard.inboxUnavailable);
            }
        } catch (error) {
            if (getCurrentUser()?.id !== userId) return;
            window.Pivot.legacy.showToast?.(error.message || '待办标记已读失败，请重试。', 'warning');
        }
    }

    async function markAllAttentionNoticesRead(button) {
        const notices = (state.dashboard?.inbox || []).filter(isUnreadNotice);
        if (!notices.length || button?.disabled) return;
        if (button) button.disabled = true;
        try {
            await Promise.all(notices.map(item => markAttentionItemRead(
                item.sourceType,
                String(item.sourceId || item.id || ''),
                Array.isArray(item.relatedSourceIds) ? item.relatedSourceIds : []
            )));
            window.Pivot.legacy.showToast?.('已将未读提醒全部标为已读', 'success');
        } finally {
            if (button) button.disabled = false;
        }
    }

    document.addEventListener('click', async event => {
        const actionButton = event.target.closest('[data-personal-action]');
        const action = actionButton?.dataset.personalAction;
        if (action) {
            actionButton.closest('details')?.removeAttribute('open');
            if (action === 'refresh') return loadPersonalWorkbench();
            if (action === 'open-chat') {
                window.Pivot.legacy.setChatSidebarDrawerOpen?.(true);
                return openShortcut('chat');
            }
            if (action === 'new-chat') {
                window.Pivot.legacy.setChatSidebarDrawerOpen?.(true);
                return openShortcut('chat');
            }
            if (action === 'open-knowledge') return window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.();
            if (action === 'new-document') {
                await openShortcut('official-writing');
                return document.getElementById('official-writing-create-doc-btn')?.click();
            }
            if (action === 'open-search' || action === 'search-tasks') {
                const searchApi = window.Pivot?.moduleApi ? window.Pivot.moduleApi('sidebar.search') : null;
                if (searchApi?.open) return searchApi.open('', { scope: 'global', type: action === 'search-tasks' ? 'tasks' : 'sessions' });
                return document.getElementById('session-search-open')?.click();
            }
            if (action === 'open-apps' || action === 'open-app-catalog') return openShortcut('apps');
            if (action === 'open-automation') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'workflows' });
            }
            if (action === 'open-runs') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'tasks' });
            }
            if (action === 'open-schedules') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'schedules', scheduleId: actionButton.dataset.personalAutomationId });
            }
            if (action === 'open-workflow') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ workflowId: actionButton.dataset.personalAutomationId });
            }
            if (action === 'open-completed-tasks') return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'tasks', status: 'completed' });
            if (action === 'open-tools') return window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench?.();
            if (action === 'open-manual') return (window.Pivot?.moduleApi?.('workspaces.navigation')?.openManualWorkbench || window.Pivot?.legacy?.openManualWorkbench)?.();
            if (action === 'open-settings') return window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.();
            if (action === 'open-user-profile') return openUserProfileModal();
            if (action === 'close-user-modal') return closeUserProfileModal();
            if (action === 'user-to-manual') {
                closeUserProfileModal();
                return (window.Pivot?.moduleApi?.('workspaces.navigation')?.openManualWorkbench || window.Pivot?.legacy?.openManualWorkbench)?.();
            }
            if (action === 'user-to-settings') {
                closeUserProfileModal();
                return window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.();
            }
            if (action === 'logout') return window.Pivot.legacy.logout?.();
            if (action === 'open-inbox') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'inbox', subview: 'inbox' });
            }
            if (action === 'mark-all-attention-read') return markAllAttentionNoticesRead(actionButton);
            if (action === 'edit-shortcuts') return openShortcutEditor();
        }
        const attentionFilter = event.target.closest('[data-personal-attention-filter]')?.dataset.personalAttentionFilter;
        if (attentionFilter) {
            state.attentionFilter = attentionFilter;
            renderAttention(state.dashboard?.inbox, state.dashboard?.inboxUnavailable);
            return;
        }
        const attentionDismiss = event.target.closest('[data-personal-attention-dismiss]');
        if (attentionDismiss) {
            const sourceType = attentionDismiss.dataset.personalItemType;
            const sourceId = attentionDismiss.dataset.personalItemId;
            const relatedIds = String(attentionDismiss.dataset.personalRelatedIds || '').split(',').filter(Boolean);
            if (sourceId && sourceType) return markAttentionItemRead(sourceType, sourceId, relatedIds);
            return;
        }
        const recentFilter = event.target.closest('[data-personal-recent-filter]')?.dataset.personalRecentFilter;
        if (recentFilter) {
            state.recentFilter = recentFilter;
            renderRecentWork(state.dashboard?.recentWork);
            return;
        }
        const shortcut = event.target.closest('[data-personal-shortcut]')?.dataset.personalShortcut;
        if (shortcut) await openShortcut(shortcut);
        const example = event.target.closest('[data-personal-example]')?.dataset.personalExample;
        if (example) {
            const input = document.getElementById('personal-quick-task');
            if (input) { input.value = example; input.focus(); }
        }
        const recent = event.target.closest('[data-personal-recent-id]');
        if (recent) await handleRecentWork(recent);
        const attention = event.target.closest('.personal-attention-row[data-personal-item-type]');
        if (attention) {
            const runId = attention.dataset.personalRunId;
            const sourceType = attention.dataset.personalItemType;
            if (runId) return openWorkbenchRunDetail(runId);
            if (sourceType === 'approval' || sourceType === 'evolution') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'inbox', inboxFilter: sourceType });
            }
            const inboxFilter = sourceType === 'event' ? 'all' : 'notification';
            return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'inbox', inboxFilter });
        }
    });

    document.addEventListener('submit', event => {
        if (event.target?.id !== 'personal-quick-task-form') return;
        event.preventDefault();
        startConversation().catch(error => window.Pivot.legacy.showToast?.(error.message || '打开对话失败', 'error'));
    });

    document.getElementById('personal-shortcuts-modal')?.addEventListener('click', event => {
        if (event.target.id === 'personal-shortcuts-modal') closeShortcutEditor();
    });

    document.getElementById('personal-user-modal')?.addEventListener('click', event => {
        if (event.target.id === 'personal-user-modal') closeUserProfileModal();
    });

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            const userModal = document.getElementById('personal-user-modal');
            if (userModal && !userModal.classList.contains('hidden')) {
                closeUserProfileModal();
                return;
            }
            const shortcutsModal = document.getElementById('personal-shortcuts-modal');
            if (shortcutsModal && !shortcutsModal.classList.contains('hidden')) {
                closeShortcutEditor();
                return;
            }
        }
    });

    document.getElementById('personal-shortcuts-cancel')?.addEventListener('click', closeShortcutEditor);
    document.getElementById('personal-shortcuts-options')?.addEventListener('change', () => updateShortcutSelection());
    document.getElementById('personal-shortcuts-save')?.addEventListener('click', () => saveShortcuts().catch(error => {
        const message = document.getElementById('personal-shortcuts-error');
        if (message) message.textContent = error.message || '常用入口保存失败，请重试。';
    }));
    renderSearchShortcutLabel();
    window.Pivot?.exposeModule?.('workspaces.personal', { loadPersonalWorkbench, reset: resetPersonalWorkbench });
    window.Pivot?.exposeModule?.('workspaces.implementations', { openPersonalWorkbench });
})();
