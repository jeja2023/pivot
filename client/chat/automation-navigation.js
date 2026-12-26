(function () {
    const personalSections = ['profile', 'memory', 'learning'];
    const executionSections = ['hooks', 'delegation-policies', 'packs', 'residency'];
    const harnessSections = new Set([...personalSections, 'skills', ...executionSections]);
    const contextHeadings = {
        personal: ['个人偏好与记忆', '维护个人偏好、记忆策略和工作经验。'],
        skills: ['技能管理', '导入、验证和发布自主任务可使用的技能。'],
        execution: ['执行设置', '管理生命周期动作及其运行策略。']
    };
    const headings = {
        inbox: ['待办中心', '处理审批、异常和运行通知。'],
        goals: ['持续目标', '管理需要持续跟踪的目标及其触发条件。'],
        channels: ['通知设置', '配置运行通知与审批消息的发送渠道。'],
        quality: ['运行质量', '查看近 30 天的执行质量、工具可靠性与评测。'],
        governance: contextHeadings.execution
    };

    function isHarnessSection(section) {
        return harnessSections.has(String(section || '').trim());
    }

    function normalizeHarnessSection(section) {
        const value = String(section || '').trim();
        return harnessSections.has(value) ? value : 'hooks';
    }

    function getHarnessContext(section) {
        if (personalSections.includes(section)) return 'personal';
        if (section === 'skills') return 'skills';
        return 'execution';
    }

    function isHarnessSectionInContext(context, section) {
        if (context === 'personal') return personalSections.includes(section);
        if (context === 'skills') return section === 'skills';
        return !personalSections.includes(section) && section !== 'skills';
    }

    function setHarnessContext(section) {
        const normalized = normalizeHarnessSection(section);
        const context = getHarnessContext(normalized);
        document.querySelector('.agent-harness-nav-tabs')?.classList.toggle('hidden', context === 'skills');
        try { sessionStorage.setItem('pivot.agent.harness_section', normalized); } catch (_) {}
        return context;
    }

    function updateHeading(subview, harnessSection) {
        const contextual = subview === 'governance' && contextHeadings[getHarnessContext(normalizeHarnessSection(harnessSection))];
        const [heading, description] = contextual || headings[subview];
        const title = document.getElementById('agent-workspace-title');
        const subtitle = document.getElementById('agent-workspace-subtitle');
        if (title) title.textContent = heading;
        if (subtitle) subtitle.textContent = description;
    }

    document.addEventListener('click', event => {
        const navTab = event.target.closest?.('[data-agent-harness-nav]');
        if (navTab && isHarnessSection(navTab.dataset.agentHarnessNav)) {
            try { sessionStorage.setItem('pivot.agent.harness_section', navTab.dataset.agentHarnessNav); } catch (_) {}
            return;
        }
        const newTaskButton = event.target.closest?.('[data-automation-new-task]');
        if (newTaskButton && !newTaskButton.closest('[inert]')) {
            window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench({ tab: 'tasks', create: true })
                .catch(error => showToast(error.message || '新建任务页面加载失败', 'error'));
            return;
        }
        const button = event.target.closest?.('[data-automation-jump]');
        if (!button || button.closest('[inert]')) return;
        const section = button.dataset.automationJump;
        const harnessSection = isHarnessSection(section) ? section : '';
        button.closest('details')?.removeAttribute('open');
        window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench({
            tab: 'workbench',
            subview: harnessSection ? 'governance' : section,
            harnessSection,
            returnTo: button.dataset.automationReturn
        }).catch(error => showToast(error.message || '功能加载失败', 'error'));
    });

    window.Pivot.exposeModule('workspaces.automationNavigation', {
        getHarnessContext,
        normalizeHarnessSection,
        setHarnessContext,
        isHarnessSectionInContext,
        normalizeSubview: subview => Object.hasOwn(headings, subview) ? subview : 'inbox',
        updateHeading
    });
})();
