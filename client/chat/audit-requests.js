(function () {
    'use strict';
    const categories = { business: '业务操作', security: '安全事件', access: '日常访问', task: '任务状态',
        background: '后台轮询', runtime: '系统运行', unknown: '未分类' };
    const categoryName = key => Object.hasOwn(categories, key) ? categories[key] : '未分类';
    const reasonLabels = {
        AUTH_MISSING: '请求未携带登录凭证',
        TOKEN_EXPIRED: '登录凭证已过期',
        TOKEN_INVALID: '登录凭证无效',
        REFRESH_TOKEN_MISSING: '缺少会话续期凭证',
        REFRESH_TOKEN_INVALID: '会话续期凭证已失效',
        AUTH_IP_MISMATCH: '会话来源 IP 已变更，请重新登录',
        AUTH_IP_BINDING_REQUIRED: '会话缺少来源 IP 信息，请重新登录',
        AUTH_ORIGIN_DENIED: '认证请求来源不匹配',
        CSRF_INVALID: '防跨站请求校验失败，校验信息缺失或不一致',
        AUTH_SERVICE_UNAVAILABLE: '认证服务暂时不可用',
        LOCAL_HELPER_PAIR_INVALID: '本机助手配对已失效，请重新配对',
        LOCAL_HELPER_BINDING_REQUIRED: '当前浏览器尚未绑定本机助手',
        PRESENTATION_NOT_FOUND: '演示文稿不存在或当前账号无权访问',
        HEALTH_DB_UNAVAILABLE: '数据库连接池尚未初始化',
        HEALTH_DB_TIMEOUT: '数据库健康检查超时，请检查连接池等待和数据库负载',
        HEALTH_DB_QUERY_FAILED: '数据库健康查询失败，请检查数据库连接',
        HEALTH_MEMORY_HIGH: '系统内存使用率达到 95% 或更高',
        SETTINGS_LOAD_FAILED: '客户端报告设置数据加载失败',
        CLIENT_CLOSED: '响应完成前连接已断开，未确认送达',
        OPENAI_NON_STREAM_TIMEOUT: 'OpenAI 兼容接口等待非流式模型结果超时',
        USER_STOPPED: '用户主动停止生成',
        CHAT_CANCELLED: '用户已中止本次生成',
        MODEL_ADMIN_STOPPED: '管理员已停止模型请求',
        MODEL_REQUEST_INACTIVE: '当前实例的模型请求已结束或不存在',
        CHAT_SESSION_DELETED: '会话已删除，停止生成并放弃保存',
        CHAT_SAVE_FAILED: '回复保存失败',
        CHAT_FINALIZE_FAILED: '回复处理失败',
        CHAT_REQUEST_CHANGED: '原提问或生成状态已变化',
        CHAT_REPLY_CHANGED: '原回复已更新或移除',
        CHAT_EDIT_CHANGED: '编辑期间会话历史已变化',
        MODEL_STREAM_INCOMPLETE: '模型提前结束，回复不完整',
        MODEL_STREAM_INTERRUPTED: '模型响应中断，回复不完整',
        MODEL_STREAM_ERROR: '模型生成异常',
        CONTENT_FILTERED: '模型按内容策略停止生成',
        MODEL_STREAM_IDLE_TIMEOUT: '模型流式响应空闲超时',
        MODEL_STREAM_MAX_DURATION: '对话生成超过最大时长上限',
        STREAM_INTERRUPTED: '上游模型流传输中断',
        MODEL_REQUEST_ERROR: '上游模型请求异常',
        CHAT_ERROR: '对话处理异常',
        OPERATION_FAILED: '业务操作执行失败',
        MODEL_EMPTY_RESPONSE: '模型未返回有效内容',
        EXPORT_TOO_LARGE: '导出范围过大',
        HTTP_400: '请求参数无效（400）',
        HTTP_401: '身份未认证（401）',
        HTTP_403: '无权访问（403）',
        HTTP_404: '目标资源不存在（404）',
        HTTP_409: '操作状态冲突（409）',
        HTTP_429: '请求过于频繁（429）',
        HTTP_499: '客户端已取消请求（499）',
        HTTP_500: '服务端内部异常（500）',
        HTTP_502: '上游服务网关异常（502）',
        HTTP_503: '服务暂时不可用（503）',
        HTTP_504: '上游响应超时（504）'
    };

    function localizeReason(rawReason) {
        const code = String(rawReason || '').trim();
        if (!code) return '';
        if (Object.hasOwn(reasonLabels, code)) return reasonLabels[code];
        if (code.startsWith('HEALTH_DB_') && code.endsWith('_MEMORY')) {
            const database = code.slice(0, -'_MEMORY'.length);
            if (Object.hasOwn(reasonLabels, database)) return reasonLabels[database] + '，' + reasonLabels.HEALTH_MEMORY_HIGH;
        }
        return code;
    }

    const views = {
        focus: {
            hint: '显示业务操作、安全事件和任务异常。查看设置访问、应用入口和日志查阅，请切换到「全部日志」。',
            categories: ['business', 'security', 'task'],
            datasets: ['audit', 'all', 'delivery', 'tools', 'analysis', 'api', 'mcp']
        },
        all: { hint: '显示所选记录来源的全部匹配项。选择「日常访问」可查看设置访问、应用入口和日志查阅。' },
        background: {
            hint: '显示任务状态、计划调度、后台轮询和健康检查。公告刷新、设备验证等被拒绝的请求也在这里。',
            categories: ['task', 'background', 'runtime'],
            datasets: ['audit', 'all', 'agent', 'delivery', 'usage']
        }
    };
    const $ = id => document.getElementById(id);
    const currentView = () => document.querySelector('[data-audit-view][aria-pressed="true"]').dataset.auditView;

    function updateOptions(select, allowed) {
        for (const option of select.options) {
            option.hidden = Boolean(option.value && allowed && !allowed.includes(option.value));
            option.disabled = option.hidden;
        }
        if (select.selectedOptions[0]?.disabled) select.selectedIndex = 0;
    }

    function setView(view) {
        const scope = views[view];
        updateOptions($('log-filter-category'), scope.categories);
        updateOptions($('log-filter-dataset'), scope.datasets);
        for (const button of document.querySelectorAll('[data-audit-view]')) {
            const selected = button.dataset.auditView === view;
            button.classList.toggle('active', selected);
            button.setAttribute('aria-pressed', String(selected));
        }
        $('audit-view-hint').textContent = scope.hint;
    }

    function bindViews() {
        const form = $('audit-filters');
        if (form.dataset.viewsBound) return;
        form.dataset.viewsBound = '1';
        for (const button of document.querySelectorAll('[data-audit-view]')) {
            button.onclick = () => {
                if (currentView() === button.dataset.auditView) return;
                setView(button.dataset.auditView);
                window.Pivot.legacy.loadLogs(1);
            };
        }
        setView(currentView());
    }

    window.Pivot.exposeModule('settings.auditRequests', { categoryName, localizeReason, currentView, setView, bindViews });
})();
