'use strict';

(function () {
    function formatWorkbenchDate() {
        const now = new Date();
        const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
        return `今天是 ${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日，${weekdays[now.getDay()]}`;
    }

    function render(dashboard, user) {
        const userName = user?.nickname || user?.username || '你';
        const hour = new Date().getHours();
        const greeting = hour < 12 ? '上午好' : hour < 18 ? '下午好' : '晚上好';
        const initial = String(userName).trim().slice(0, 1) || '我';

        const pageTitle = document.getElementById('personal-workbench-title');
        if (pageTitle) pageTitle.textContent = '个人工作台';

        const heroTitle = document.getElementById('personal-hero-title');
        if (heroTitle) heroTitle.textContent = `${greeting}，${userName}`;

        const inboxList = Array.isArray(dashboard.inbox) ? dashboard.inbox : [];
        const inboxUnavailable = Boolean(dashboard.inboxUnavailable);
        const automation = dashboard.automation || {};
        const workflowCount = Array.isArray(automation.workflows) ? automation.workflows.length : 0;
        const planCount = Array.isArray(automation.plans) ? automation.plans.length : 0;
        const recentRunCount = Array.isArray(automation.recentRuns) ? automation.recentRuns.length : 0;
        const recentWorkCount = Array.isArray(dashboard.recentWork) ? dashboard.recentWork.length : 0;

        const heroSummary = document.getElementById('personal-hero-summary');
        if (heroSummary) {
            if (inboxUnavailable) {
                heroSummary.textContent = `待办统计暂不可用 · ${workflowCount} 个已发布工作流 · ${recentWorkCount} 条近期工作`;
            } else if (inboxList.length > 0) {
                heroSummary.textContent = `当前有 ${inboxList.length} 项待处理 · ${planCount} 个待执行计划 · ${recentWorkCount} 条工作可继续`;
            } else {
                heroSummary.textContent = `今日暂无待办 · ${workflowCount} 个已发布工作流 · 可直接继续下方近期工作`;
            }
        }

        const setKpi = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.textContent = String(value);
        };
        setKpi('personal-kpi-attention', inboxUnavailable ? '—' : inboxList.length);
        setKpi('personal-kpi-runs', recentRunCount);
        setKpi('personal-kpi-workflows', workflowCount);
        setKpi('personal-kpi-recent', recentWorkCount);

        const date = document.getElementById('personal-workbench-date');
        if (date) date.textContent = formatWorkbenchDate();

        const railUserInitial = document.getElementById('personal-rail-user-initial');
        if (railUserInitial) railUserInitial.textContent = initial;
    }

    function reset() {
        const title = document.getElementById('personal-hero-title');
        if (title) title.textContent = '今天想先处理什么？';
        const avatar = document.getElementById('personal-rail-user-initial');
        if (avatar) avatar.textContent = '我';
        const summary = document.getElementById('personal-hero-summary');
        if (summary) summary.textContent = '常用应用、待处理事项与自动化工作流一屏总览';
        for (const key of ['attention', 'runs', 'workflows', 'recent']) {
            const count = document.getElementById('personal-kpi-' + key);
            if (count) count.textContent = '—';
        }
    }

    window.Pivot.exposeModule('workspaces.personalHeader', { render, reset });
})();
