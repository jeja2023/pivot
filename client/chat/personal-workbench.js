/* 个人工作台：展示当前账号的可处理事项、自动化、最近工作与常用入口。 */
(function () {
    const ICONS = {
        chat: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>',
        'official-writing': '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/><line x1="10" x2="8" y1="9" y2="9"/></svg>',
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

    const shortcutCatalog = {
        presentations: { label: 'PPT 制作', hint: 'AI 生成与结构化演示文稿', iconSvg: ICONS.presentation },
        'official-writing': { label: '公文写作', hint: '起草、润色与规范排版', iconSvg: ICONS['official-writing'] },
        'data-analysis': { label: '数据分析', hint: '导入、透视与 AI 图表', iconSvg: ICONS['data-analysis'] },
        ocr: { label: '文字识别', hint: '图片与扫描件高精提取', iconSvg: ICONS.ocr },
        'pdf-tools': { label: 'PDF 工具', hint: '快速拆合、重排与提取', iconSvg: ICONS['pdf-tools'] },
        mindmaps: { label: '思维导图', hint: '梳理大纲、方案与结构化脑图', iconSvg: ICONS.mindmap },
        regulations: { label: '法规查询', hint: '条文分级与制度检索', iconSvg: ICONS.regulations },
        workflows: { label: '工作流', hint: '编排可复用自动化', iconSvg: ICONS.workflows }
    };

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

    const defaultShortcuts = ['presentations', 'official-writing', 'data-analysis', 'ocr', 'pdf-tools', 'workflows'];
    const state = { dashboard: null, loading: false, requestId: 0, recentFilter: 'all' };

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

    function renderAttention(items = [], unavailable = false) {
        const container = document.getElementById('personal-attention-list');
        if (!container) return;
        clear(container);

        const list = Array.isArray(items) ? items : [];
        const countBadge = document.getElementById('personal-attention-count');
        if (countBadge) {
            countBadge.textContent = list.length ? String(list.length) : '';
            countBadge.classList.toggle('hidden', list.length === 0);
        }
        if (!list.length) {
            return container.appendChild(createEmpty(unavailable ? '待办暂时无法读取。' : '暂无待办，所有事项均已处理完毕。', unavailable
                ? { actionText: '重试', onAction: () => loadPersonalWorkbench() }
                : { iconSvg: ICONS.check }));
        }

        list.forEach(item => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'personal-row personal-attention-row';
            row.dataset.personalItemType = item.sourceType || '';
            row.dataset.personalRunId = item.runId || '';
            row.dataset.personalItemId = item.sourceId || item.id || '';
            row.dataset.personalUnread = item.unread ? '1' : '0';

            const dot = document.createElement('span');
            const riskClass = item.risk === 'high' ? 'personal-dot-danger' : item.risk === 'medium' ? 'personal-dot-warning' : 'personal-dot-success';
            dot.className = `personal-dot ${riskClass}`;
            dot.setAttribute('aria-hidden', 'true');

            const copy = document.createElement('span');
            copy.className = 'personal-row-copy';
            appendText(copy, 'strong', 'personal-row-title', sanitizeWorkbenchText(item.title) || '待处理事项');

            let bodyText = sanitizeWorkbenchText(item.body);
            bodyText = bodyText.replace(/任务状态：\s*([a-zA-Z_]+)/g, (match, s) => {
                const statusLabel = window.Pivot?.moduleApi?.('agent.runUtils')?.statusLabel?.(s);
                return statusLabel ? `任务状态：${statusLabel}` : match;
            });

            const baseMetaText = bodyText
                ? (bodyText.includes('·') ? bodyText : `${bodyText} · ${formatRelativeTime(item.updatedAt || item.createdAt)}`)
                : `等待处理 · ${formatRelativeTime(item.updatedAt || item.createdAt)}`;
            const duplicateCount = Math.max(1, Number(item.duplicateCount || 1));
            const metaText = duplicateCount > 1 ? `${baseMetaText} · 同类提醒 ×${duplicateCount}` : baseMetaText;
            appendText(copy, 'span', 'personal-row-meta', metaText);

            const badgeText = item.badgeText || (
                item.sourceType === 'approval' ? '待审批'
                : item.sourceType === 'evolution' ? '待审核'
                : ['waiting_approval', 'approval_required', 'awaiting_approval'].includes(item.status) ? '待审批'
                    : item.status === 'awaiting_commit' ? '待提交'
                : item.risk === 'high' ? '高优先级'
                : item.unread ? '待查看'
                : '待处理'
            );
            const pillColorClass = item.risk === 'high' || badgeText === '高优先级'
                ? 'personal-pill-danger'
                : (item.risk === 'medium' || badgeText === '待查看' || badgeText === '待审批' || badgeText === '待审核')
                    ? 'personal-pill-warning'
                    : 'personal-pill-success';

            const badge = appendText(row, 'span', `personal-pill-badge ${pillColorClass}`, badgeText);
            badge.setAttribute('aria-label', badge.textContent);

            row.prepend(dot, copy);
            container.appendChild(row);
        });
    }

    function renderAutomation({ workflows = [], plans = [], recentRuns = [] } = {}) {
        const container = document.getElementById('personal-automation-list');
        if (!container) return;
        clear(container);

        const groups = [
            {
                title: '即将运行的计划', items: plans, empty: '暂无待执行计划。', action: 'open-schedules',
                description: item => formatScheduledTime(item.nextRunAt)
            },
            {
                title: '我发布的工作流', items: workflows, empty: '暂无已发布工作流。', action: 'open-workflow',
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

        if (Array.isArray(recentRuns) && recentRuns.length) {
            const runSection = document.createElement('section');
            runSection.className = 'personal-automation-group';
            const runHeading = document.createElement('header');
            runHeading.className = 'personal-automation-heading';
            appendText(runHeading, 'h4', '', '最近运行记录');
            const runsLink = appendText(runHeading, 'button', 'btn-secondary personal-card-link', '运行记录');
            runsLink.type = 'button';
            runsLink.dataset.personalAction = 'open-runs';
            runSection.appendChild(runHeading);
            for (const run of recentRuns.slice(0, 3)) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'personal-row personal-automation-run-row';
                button.dataset.personalRecentId = run.id;
                button.dataset.personalRecentKind = 'run';
                const copy = document.createElement('span');
                copy.className = 'personal-row-copy';
                appendText(copy, 'strong', 'personal-row-title', sanitizeWorkbenchText(run.title) || '未命名运行');
                appendText(copy, 'span', 'personal-row-meta', `${run.kind || '运行'} · ${formatRelativeTime(run.updatedAt)}`);
                const tone = ['failed', 'error'].includes(String(run.status || '')) ? 'personal-pill-danger'
                    : ['waiting_approval', 'approval_required', 'awaiting_commit', 'running', 'queued'].includes(String(run.status || '')) ? 'personal-pill-warning'
                        : 'personal-pill-success';
                const pill = appendText(button, 'span', `personal-pill-badge ${tone}`, run.statusText || '已完成');
                button.prepend(copy);
                pill.setAttribute('aria-label', pill.textContent);
                runSection.appendChild(button);
            }
            container.appendChild(runSection);
        }

        const footer = document.createElement('div');
        footer.className = 'personal-automation-footer';
        const newWorkflowBtn = appendText(footer, 'button', 'btn-secondary personal-automation-action', '管理工作流');
        newWorkflowBtn.type = 'button';
        newWorkflowBtn.dataset.personalAction = 'open-automation';
        const runsBtn = appendText(footer, 'button', 'btn-secondary personal-automation-action', '运行记录');
        runsBtn.type = 'button';
        runsBtn.dataset.personalAction = 'open-runs';
        container.appendChild(footer);
    }

    function openAssistantSection(section = 'profile') {
        const open = window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'workbench', subview: 'governance' });
        return Promise.resolve(open).then(() => {
            document.querySelector(`[data-agent-harness-nav="${CSS.escape(section)}"]`)?.click();
        });
    }

    function renderAssistant(assistant = {}) {
        const container = document.getElementById('personal-assistant-list');
        if (!container) return;
        clear(container);
        const items = [
            {
                action: 'open-assistant-profile',
                title: assistant.displayName ? `个人偏好：${assistant.displayName}` : '个人偏好',
                meta: '无需预先配置即可使用；可随时修改称呼、表达偏好和常见任务',
                icon: ICONS.sparkle,
                status: '按需管理',
                statusClass: 'status-active'
            },
            {
                action: 'open-assistant-memory',
                title: assistant.memoryEnabled === false ? '我的记忆已暂停' : `我的记忆：${Number(assistant.activeMemories || 0)} 条活跃`,
                meta: assistant.memoryEnabled === false ? '不会自动提取、检索或注入新的长期记忆，可随时恢复' : (Number(assistant.disabledMemories || 0) ? `${Number(assistant.disabledMemories)} 条已暂停；可查看来源、暂停或删除` : '只在相关且符合你的策略时注入任务上下文'),
                icon: ICONS.knowledge,
                status: assistant.memoryEnabled === false ? '已暂停' : '管理记忆',
                statusClass: assistant.memoryEnabled === false ? 'status-warning' : 'status-active'
            },
            {
                action: 'open-assistant-learning',
                title: `我的经验：${Number(assistant.experiences || 0)} 项已验证`,
                meta: Number(assistant.pendingExperiences || 0) ? `${Number(assistant.pendingExperiences)} 项待确认改进` : (assistant.autoLearning ? '完成重复任务后会在低风险范围内沉淀经验' : '自动学习已暂停，可随时恢复'),
                icon: ICONS.workflows,
                status: Number(assistant.pendingExperiences || 0) ? '待确认' : '查看经验',
                statusClass: Number(assistant.pendingExperiences || 0) ? 'status-warning' : 'status-active'
            }
        ];
        items.forEach(item => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'personal-row personal-assistant-row';
            row.dataset.personalAction = item.action;
            const icon = document.createElement('span');
            icon.className = 'personal-row-icon-box icon-box-green';
            PivotSafeHtml.setHtml(icon, item.icon);
            icon.setAttribute('aria-hidden', 'true');
            const copy = document.createElement('span');
            copy.className = 'personal-row-copy';
            appendText(copy, 'strong', 'personal-row-title', item.title);
            appendText(copy, 'span', 'personal-row-meta', item.meta);
            appendText(row, 'span', `personal-status-text ${item.statusClass}`, item.status);
            row.prepend(icon, copy);
            container.appendChild(row);
        });
    }

    function syncRecentFilterTabs() {
        document.querySelectorAll('[data-personal-recent-filter]').forEach(tab => {
            const active = tab.dataset.personalRecentFilter === state.recentFilter;
            tab.classList.toggle('is-active', active);
            tab.setAttribute('aria-selected', active ? 'true' : 'false');
        });
    }

    function renderRecentWork(items = []) {
        const container = document.getElementById('personal-recent-list');
        if (!container) return;
        clear(container);
        syncRecentFilterTabs();

        const allItems = Array.isArray(items) ? items : [];
        const filtered = state.recentFilter === 'session'
            ? allItems.filter(item => (item.kind || 'session') === 'session')
            : state.recentFilter === 'artifact'
                ? allItems.filter(item => ['artifact', 'presentation'].includes(item.kind || ''))
                : allItems;
        const list = filtered.slice(0, 5);
        if (!list.length) {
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
            if (artifactType) row.dataset.personalRecentArtifactType = artifactType;
            if (item.targetId) row.dataset.personalRecentTargetId = item.targetId;
            if (item.runId) row.dataset.personalRecentRunId = item.runId;
            if (item.documentId) row.dataset.personalRecentDocumentId = item.documentId;

            const iconBox = document.createElement('span');
            const isPpt = kind === 'presentation' || artifactType === 'presentation' || artifactType === 'ppt_master';
            const isDoc = artifactType === 'official_writing';
            const isMindmap = artifactType === 'mindmap';
            const boxClass = item.iconBoxClass || (isPpt ? 'icon-box-blue' : isMindmap ? 'icon-box-purple' : kind === 'artifact' ? (isDoc ? 'icon-box-blue' : 'icon-box-purple') : kind === 'session' ? 'icon-box-green' : 'icon-box-amber');
            iconBox.className = `personal-row-icon-box ${boxClass}`;
            const iconSvg = item.iconSvg || (isPpt ? ICONS.presentation : isMindmap ? (ICONS.mindmap || ICONS.fileText) : (isDoc || kind === 'artifact') ? ICONS.fileText : kind === 'session' ? ICONS.chat : ICONS.dataset);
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

        const activeShortcuts = shortcuts.length ? shortcuts : defaultShortcuts;
        const validShortcuts = activeShortcuts.filter(key => shortcutCatalog[key]).slice(0, 6);
        container.style.setProperty('--shortcut-cols', String(Math.max(1, Math.min(validShortcuts.length || 1, 6))));

        validShortcuts.forEach(key => {
            const shortcut = shortcutCatalog[key];
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn-secondary personal-shortcut';
            button.dataset.personalShortcut = key;

            // 功能分类图标容器
            const icon = document.createElement('span');
            icon.className = `personal-shortcut-icon personal-shortcut-icon-${key}`;
            PivotSafeHtml.setHtml(icon, shortcut.iconSvg);
            icon.setAttribute('aria-hidden', 'true');
            button.appendChild(icon);

            // 底部：入口标题与功能简介说明
            const info = document.createElement('div');
            info.className = 'personal-shortcut-info';
            appendText(info, 'strong', 'personal-shortcut-title', shortcut.label);
            appendText(info, 'span', 'personal-shortcut-hint', shortcut.hint);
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
        renderAssistant(dashboard.assistant);
        renderRecentWork(dashboard.recentWork);
        renderShortcuts(dashboard.shortcuts);
    }

    async function loadPersonalWorkbench({ silent = false } = {}) {
        const stateNode = document.getElementById('personal-workbench-state');
        const userId = getCurrentUser()?.id;
        if (!userId || state.loading) return;
        const requestId = ++state.requestId;
        const isCurrent = () => requestId === state.requestId && getCurrentUser()?.id === userId;
        state.loading = true;
        if (stateNode && !silent) stateNode.textContent = '正在加载个人工作台…';
        try {
            const response = await apiFetch(`${API_BASE}/user/workbench-summary`);
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || '个人工作台数据加载失败');
            if (!isCurrent()) return;
            renderDashboard(data.dashboard || {});
            if (stateNode) stateNode.textContent = '';
        } catch (error) {
            if (!isCurrent()) return;
            if (stateNode) stateNode.textContent = error.message || '个人工作台暂时无法加载';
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
        syncRecentFilterTabs();
        closeShortcutEditor({ restoreFocus: false });
        closeUserProfileModal();
        for (const id of ['personal-attention-list', 'personal-automation-list', 'personal-recent-list',
            'personal-shortcuts-list', 'personal-assistant-list', 'personal-workbench-state']) {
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
        if (key === 'official-writing') return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({ app: 'official-writing' });
        if (key === 'knowledge') return window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.();
        if (key === 'workflows') return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'workflows' });
        if (Object.hasOwn(shortcutCatalog, key)) return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({ app: key });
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
        const selected = new Set(state.dashboard?.shortcuts || defaultShortcuts);
        clear(options);
        for (const key of new Set([...selected, ...Object.keys(shortcutCatalog)])) {
            const shortcut = shortcutCatalog[key];
            if (!shortcut) continue;
            const option = document.createElement('label');
            option.className = 'personal-shortcuts-option';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = key;
            checkbox.checked = selected.has(key);
            const copy = document.createElement('span');
            appendText(copy, 'strong', 'personal-shortcuts-option-title', shortcut.label);
            appendText(copy, 'small', 'personal-shortcuts-option-hint', shortcut.hint);
            option.append(checkbox, copy);
            options.appendChild(option);
        }
        modal.classList.remove('hidden');
        options.querySelector('input')?.focus();
    }

    function closeShortcutEditor({ restoreFocus = true } = {}) {
        const modal = document.getElementById('personal-shortcuts-modal');
        if (!modal || modal.classList.contains('hidden')) return;
        modal.classList.add('hidden');
        if (restoreFocus) document.querySelector('[data-personal-action="edit-shortcuts"]')?.focus();
    }

    async function saveShortcuts() {
        const shortcuts = [...document.querySelectorAll('#personal-shortcuts-options input:checked')].map(input => input.value);
        if (!shortcuts.length) {
            window.Pivot.legacy.showToast?.('请至少保留一个常用入口', 'warning');
            return;
        }
        if (shortcuts.length > 6) {
            window.Pivot.legacy.showToast?.('最多可保留 6 个常用入口。', 'warning');
            return;
        }
        const userId = getCurrentUser()?.id;
        const originalOrder = state.dashboard?.shortcuts || defaultShortcuts;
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

    async function handleRecentWork(button) {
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
        if (artifactType === 'official_writing') {
            const documentId = button.dataset.personalRecentDocumentId;
            if (!documentId) return window.Pivot.moduleApi('agent.artifacts')?.openVersions?.(id);
            return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({
                app: 'official-writing',
                docId: documentId
            });
        }
        if (artifactType === 'mindmap') {
            const artifactId = targetId || id;
            return window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.({ app: 'mindmaps', artifactId });
        }
        if (runId || (kind === 'run' && id)) {
            return window.Pivot.moduleApi('agent.detailLoader')?.openFromChat?.(runId || id);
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

    async function markAttentionItemRead(rowEl, sourceType, sourceId) {
        const userId = getCurrentUser()?.id;
        const isNotification = sourceType === 'notification';
        const url = isNotification
            ? `${API_BASE}/agents/inbox/notification/${encodeURIComponent(sourceId)}/read`
            : `${API_BASE}/agents/inbox/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}/read`;
        rowEl.dataset.personalUnread = '0';
        try {
            const response = await apiFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            if (!response.ok) throw new Error('待办标记已读失败，请重试。');
            if (getCurrentUser()?.id === userId && state.dashboard) {
                state.dashboard.inbox = state.dashboard.inbox.filter(item =>
                    item.sourceType !== sourceType || String(item.sourceId || item.id) !== sourceId);
                renderAttention(state.dashboard.inbox, state.dashboard.inboxUnavailable);
            }
        } catch (error) {
            if (getCurrentUser()?.id !== userId) return;
            rowEl.dataset.personalUnread = '1';
            window.Pivot.legacy.showToast?.(error.message || '待办标记已读失败，请重试。', 'warning');
        }
    }

    document.addEventListener('click', async event => {
        const actionButton = event.target.closest('[data-personal-action]');
        const action = actionButton?.dataset.personalAction;
        if (action) {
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
            if (action === 'open-search') {
                const searchApi = window.Pivot?.moduleApi ? window.Pivot.moduleApi('sidebar.search') : null;
                if (searchApi?.open) return searchApi.open('', { scope: 'global' });
                return document.getElementById('session-search-open')?.click();
            }
            if (action === 'open-apps' || action === 'open-app-catalog') return openShortcut('apps');
            if (action === 'open-automation') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'workflows' });
            }
            if (action === 'open-runs') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'tasks' });
            }
            if (action === 'open-schedules') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ tab: 'schedules', scheduleId: actionButton.dataset.personalAutomationId });
            }
            if (action === 'open-workflow') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ workflowId: actionButton.dataset.personalAutomationId });
            }
            if (action === 'open-assistant-profile') return openAssistantSection('profile');
            if (action === 'open-assistant-memory') return openAssistantSection('memory');
            if (action === 'open-assistant-learning') return openAssistantSection('learning');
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
            if (action === 'edit-shortcuts') return openShortcutEditor();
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
        const attention = event.target.closest('[data-personal-item-type]');
        if (attention) {
            const runId = attention.dataset.personalRunId;
            const sourceType = attention.dataset.personalItemType;
            const sourceId = attention.dataset.personalItemId;
            const isUnread = attention.dataset.personalUnread === '1';

            if (isUnread && sourceId && ['notification', 'event'].includes(sourceType)) {
                void markAttentionItemRead(attention, sourceType, sourceId);
            }

            if (runId) return window.Pivot.moduleApi('agent.detailLoader')?.openFromChat?.(runId);
            if (sourceType === 'approval' || sourceType === 'evolution') {
                return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'inbox', subview: sourceType === 'approval' ? 'approvals' : 'proposals' });
            }
            return window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'inbox', subview: 'inbox' });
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
    document.getElementById('personal-shortcuts-save')?.addEventListener('click', () => {
        saveShortcuts().catch(error => window.Pivot.legacy.showToast?.(error.message || '常用入口保存失败', 'error'));
    });
    renderSearchShortcutLabel();
    window.Pivot?.exposeModule?.('workspaces.personal', { loadPersonalWorkbench, reset: resetPersonalWorkbench });
    window.Pivot?.exposeModule?.('workspaces.implementations', { openPersonalWorkbench });
})();
