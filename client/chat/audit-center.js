/* global apiFetch, API_BASE, renderTableMessage, formatDateToCN, renderPagination, isSuperAdminUser, downloadFileByFetch, showToast, describeMonitorRoute */
(function () {
    'use strict';
    const $ = id => document.getElementById(id);
    const owner = () => window.Pivot.legacy.currentUser;
    const labels = {
        success: '成功', failed: '失败', pending: '待处理', denied: '拒绝', interrupted: '中断', unknown: '未知',
        cancelled: '已取消', skipped: '已跳过', partial: '部分完成', accepted: '已接纳',
        web: '网页', api: '接口', usage: '计量', mcp: '工具', worker: '后台', desktop: '桌面',
        tools: '任务工具调用', user: '用户', system: '系统', device: '设备', anonymous: '未登录', link: '受控链接',
        audit: '审计', chat: '对话', model: '模型', agent: '自动化', tool: '工具', settings: '设置',
        document: '文档', analysis: '数据分析', account: '账号', speech: '语音', delivery: '文件交付', knowledge: '知识库', other: '其他'
    };
    const label = key => Object.hasOwn(labels, key) ? labels[key] : '未知';
    const auditRequests = () => window.Pivot.moduleApi('settings.auditRequests');
    const categoryName = key => auditRequests().categoryName(key);
    const localizeReason = reason => auditRequests().localizeReason(reason);
    const eventTime = record => record.timestamp ? formatDateToCN(record.timestamp) : '时间未知';
    let request, account, boundary, applied = '', jobTimer, jobExpireTimer, jobId, jobExpiresAt = 0, jobVersion = 0, activeTrigger = null;
    const fields = () => Array.from(document.querySelectorAll('#audit-filters [id^="log-filter-"]'));
    let visit = null;
    async function sendVisit(event, endpoint) {
        try {
            const response = await apiFetch(API_BASE + '/admin/settings/' + endpoint, {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pivot-Settings-Visit': event.id },
                body: JSON.stringify({ tab: event.tab })
            });
            if (response.ok) return;
        } catch (_) {
            // 请求异常和服务端未确认写入都只提示，不阻断菜单加载。
        }
        if (event === visit && event.user === owner()) showToast('设置访问记录未能确认，请检查网络或联系系统管理员。', 'warning');
    }

    function recordVisit(tab) {
        const id = Array.from(window.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
        visit = { id, user: owner(), tab };
        return sendVisit(visit, 'visits');
    }

    function startLoad(tab) {
        const event = visit;
        if (!event || event.user !== owner() || event.tab !== tab) return;
        const load = event.load = {
            failed: false,
            finish(ok) {
                if (event !== visit || event.load !== load || event.user !== owner()) return;
                event.load = null;
                if ((ok === false || load.failed) && document.body.dataset.activeWorkspace === 'settings') {
                    void sendVisit(event, 'load-failures');
                }
            }
        };
        return load;
    }

    function requestVisit(url, method = 'GET') {
        if (!visit || visit.user !== owner() || document.body.dataset.activeWorkspace !== 'settings') return;
        // 只关联设置使用的站内接口，忽略实时通道、合规包轮询和上报本身。
        const path = String(url).split('?')[0];
        if (!/^\/api\/(?:admin|settings|models|memories|attachments|stats|auth\/keys|capabilities\/packages|apps\/ocr\/capabilities)(?:\/|$)/.test(path)
            || /^\/api\/admin\/(?:compliance\/jobs$|settings\/(?:visits|load-failures))/.test(path)) return;
        const load = visit.load;
        return { id: visit.id, failed() { if (load && method === 'GET') load.failed = true; } };
    }

    function filters() {
        const params = new URLSearchParams({ view: auditRequests().currentView() });
        for (const field of fields()) {
            const value = field.value.trim();
            const key = field.id.slice('log-filter-'.length);
            if (value && (key !== 'dataset' || isSuperAdminUser())) params.set(key === 'user' ? 'username' : key, value);
        }
        return params;
    }

    function closeDetailModal(restoreFocus = true) {
        const modal = $('audit-detail-modal');
        if (!modal || modal.classList.contains('hidden')) return;
        modal.classList.add('hidden');
        modal.setAttribute('aria-hidden', 'true');
        if (restoreFocus && activeTrigger?.isConnected) activeTrigger.focus();
        activeTrigger = null;
    }

    function bindDetailModal() {
        const modal = $('audit-detail-modal');
        if (!modal || modal.dataset.boundDetail === '1') return;
        modal.dataset.boundDetail = '1';
        $('audit-detail-close')?.addEventListener('click', () => closeDetailModal(true));
        modal.addEventListener('click', event => {
            if (event.target === modal) closeDetailModal(true);
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !modal.classList.contains('hidden')) {
                event.preventDefault();
                closeDetailModal(true);
            }
        });
    }

    function clearPackageTimers() {
        clearTimeout(jobTimer); jobTimer = null;
        clearTimeout(jobExpireTimer); jobExpireTimer = null;
    }

    function hidePackageBar({ clearJob = false } = {}) {
        clearTimeout(jobExpireTimer); jobExpireTimer = null;
        if (clearJob) {
            jobId = null;
            jobExpiresAt = 0;
        }
        const box = $('audit-package');
        if (box) box.hidden = true;
        if ($('audit-package-status')) $('audit-package-status').textContent = '';
        if ($('audit-download')) {
            $('audit-download').classList.add('hidden');
            $('audit-download').disabled = false;
            $('audit-download').onclick = null;
        }
        $('audit-retry')?.classList.add('hidden');
        if ($('audit-package-delete')) {
            $('audit-package-delete').classList.add('hidden');
            $('audit-package-delete').disabled = false;
            $('audit-package-delete').onclick = null;
        }
    }

    async function deleteServerPackage(id, { silent = false } = {}) {
        const user = owner();
        if (!id || !isSuperAdminUser()) {
            hidePackageBar({ clearJob: true });
            return true;
        }
        const deleteBtn = $('audit-package-delete');
        const dlBtn = $('audit-download');
        if (deleteBtn) deleteBtn.disabled = true;
        if (dlBtn) dlBtn.disabled = true;
        try {
            const res = await apiFetch(API_BASE + '/admin/compliance/jobs/' + encodeURIComponent(id), {
                method: 'DELETE',
                cache: 'no-store'
            });
            const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
            if (user !== owner()) return false;
            if (!res.ok && res.status !== 404) {
                throw new Error(data.error || '删除合规包失败');
            }
            hidePackageBar({ clearJob: true });
            if (!silent) showToast(res.status === 404 ? '合规包已过期或已清理' : '已删除服务端合规包');
            return true;
        } catch (error) {
            if (user !== owner()) return false;
            if (!silent) showToast(error.message || '删除合规包失败，请重试。', 'error');
            return false;
        } finally {
            if (user === owner()) {
                if (deleteBtn) deleteBtn.disabled = false;
                if (dlBtn) dlBtn.disabled = false;
            }
        }
    }

    function showPackageBar(message, { showDownload = false, showRetry = false, deleteJobId = null } = {}) {
        const box = $('audit-package');
        const status = $('audit-package-status');
        if (!status) return;
        status.textContent = message;
        if (box) box.hidden = false;
        $('audit-download')?.classList.toggle('hidden', !showDownload);
        $('audit-retry')?.classList.toggle('hidden', !showRetry);
        const deleteBtn = $('audit-package-delete');
        if (deleteBtn) {
            const showDelete = Boolean(deleteJobId);
            deleteBtn.classList.toggle('hidden', !showDelete);
            deleteBtn.disabled = false;
            deleteBtn.onclick = showDelete ? () => void deleteServerPackage(deleteJobId) : null;
        }
    }

    function resetFilters(view = 'focus') {
        const form = $('audit-filters');
        if (!form) return;
        form.reset();
        auditRequests().setView(view);
    }

    function reset() {
        visit = null;
        closeDetailModal(false);
        request?.abort(); clearPackageTimers(); jobVersion++;
        hidePackageBar({ clearJob: true });
        if ($('audit-package-btn')) $('audit-package-btn').disabled = false;
        account = null; boundary = null; applied = '';
        $('log-list-body')?.replaceChildren();
        resetFilters();
        $('pagination-logs')?.replaceChildren();
        for (const id of ['audit-summary','audit-health-detail','audit-health-status']) {
            if ($(id)) $(id).textContent = '';
        }
        if ($('audit-health')) $('audit-health').hidden = true;
    }

    function healthStatus(health) {
        const container = $('audit-health');
        container.hidden = !health;
        if (!health) return;
        const { queues, file } = health;
        const pending = queues.reduce((total, item) => total + item.pending, 0);
        const warning = (health.disk && health.disk.status !== 'ok') || health.cleanupFailed || health.recentDrops || queues.some(item => item.unhealthy) || !file.ready || file.lastError;
        container.classList.toggle('has-warning', Boolean(warning));
        $('audit-health-status').textContent = [
            warning ? '日志写入或清理需要检查' : '日志服务正常',
            '本实例待写 ' + pending + ' 条', '审计保留 ' + health.auditDays + ' 天',
            health.paused ? '已暂停审计清理' : '按期清理'
        ].join(' · ');
        const names = { auditLogs: '通用审计', apiCallLogs: '接口调用', mcpCallLogs: '工具调用', modelUsageEvents: '模型计量' };
        const lines = queues.map(q => [
            names[q.name] || q.name, '待写 ' + q.pending, '最久等待 ' + Math.ceil(q.oldestMs / 1000) + ' 秒',
            '累计丢弃 ' + q.dropped, q.persistenceFailed && '持久化失败', q.recoveryPending && '待恢复',
            q.lastFailureAt && '最近异常 ' + formatDateToCN(q.lastFailureAt),
            q.lastSuccessAt && '最近写入 ' + formatDateToCN(q.lastSuccessAt)
        ].filter(Boolean).join(' · '));
        lines.push(`运行日志${file.ready && !file.lastError ? '正常' : '异常'}，缓冲丢弃 ${file.dropped} 条，归档最多 ${file.maxArchives} 份，最长 ${file.archiveDays} 天。`);
        lines.push(`接口记录保留 ${health.apiDays} 天，工具记录保留 ${health.mcpDays} 天。审计清理${health.cleanupFailed ? '出现异常' : health.lastCleanup ? '最近完成于 ' + formatDateToCN(health.lastCleanup) : '暂无完成记录'}。`);
        if (health.disk?.freeBytes != null) lines.push('日志所在磁盘可用 ' + (health.disk.freeBytes / 1024 ** 3).toFixed(1) + ' GiB');
        $('audit-health-detail').replaceChildren(...lines.map(text => {
            const row = document.createElement('p'); row.textContent = text; return row;
        }));
    }

    function trace(key, value, objectType) {
        closeDetailModal(false);
        resetFilters('all');
        if (isSuperAdminUser()) $('log-filter-dataset').value = 'all';
        $('log-filter-' + key).value = value;
        if (key === 'objectId' && objectType) $('log-filter-objectType').value = objectType;
        document.querySelector('#audit-filters details').open = true;
        window.Pivot.legacy.loadLogs(1);
    }

    function hasTraceableRequest(record, m) {
        if (!m.requestId) return false;
        return String(m.code || '') !== 'audit.read';
    }

    function hasMultiStageOperation(record, m) {
        if (!m.operationId || m.runId === m.operationId || m.requestId === m.operationId) return false;
        if (record.dataset && record.dataset !== 'audit') return true;
        if (['accepted', 'partial', 'pending'].includes(m.result) || m.source === 'worker') return true;
        if (m.objectId && m.operationId === m.objectId) return true;
        const code = String(m.code || '');
        if (code === 'audit.read' || code.startsWith('GET ')) return false;
        return ['chat', 'agent', 'document', 'speech', 'analysis', 'delivery', 'tool', 'model'].includes(m.module);
    }

    const traceHints = {
        runId: '跨全部来源查看该智能体任务的完整执行与工具记录',
        requestId: '跨全部 8 类日志查看同一次 HTTP 请求触发的关联记录',
        operationId: '跨多次请求与后台异步阶段查看同一业务操作的完整记录',
        objectId: '按对象类型和编号查看关联记录',
        visitId: '查看本次设置访问、加载异常和管理操作'
    };

    function isTraceFilterActive(params) {
        return ['runId', 'requestId', 'operationId', 'objectId', 'visitId'].some(key => params.has(key));
    }

    function resultToneClass(result) {
        if (['denied', 'interrupted', 'failed'].includes(result)) return 'is-failed';
        if (result === 'success') return 'is-success';
        if (['partial', 'pending', 'cancelled', 'skipped'].includes(result)) return 'is-warning';
        if (result === 'accepted') return 'is-info';
        return 'is-unknown';
    }

    const objectTypeLabels = {
        audit: '审计日志',
        sessions: '会话',
        session: '会话',
        messages: '消息',
        message: '消息',
        models: '模型',
        model: '模型',
        users: '用户',
        user: '用户',
        'local-devices': '本机设备',
        deliveries: '文件交付',
        delivery: '文件交付',
        agent_runs: '智能体任务',
        runs: '智能体任务',
        agent_tool_calls: '任务工具调用',
        analysis_model: '分析模型',
        tools: '工具',
        schedules: '计划任务',
        workflows: '工作流',
        compliance: '合规包',
        settings: '系统设置',
        'settings-tab': '设置菜单',
        apps: '应用',
        packages: '工具包',
        'tool-policy': '工具策略',
        memories: '长期记忆',
        agent_artifact_delivery_intents: '文件交付',
        knowledge: '知识库',
        attachments: '附件',
        keys: '接口密钥',
        'api-keys': '接口密钥',
        announcements: '系统公告',
        other: '其他'
    };

    const fallbackRouteLabels = {
        '/api/health': '服务健康状态检测',
        '/api/announcements/active': '获取当前生效公告',
        '/api/announcements/history': '获取历史公告',
        '/api/events': '实时事件推送流',
        '/api/agents/local-devices/:deviceid/attest': '本机设备身份证明',
        '/api/agents/local-devices/challenge': '本机设备身份挑战',
        '/api/agents/local-devices': '本机设备管理',
        '/api/agents/deliveries/claim': '本机交付任务领取',
        '/api/admin/logs': '查阅审计日志',
        '/api/admin/logs/export': '导出审计日志',
        '/api/admin/compliance/jobs': '合规审计包任务管理',
        '/api/sessions': '会话管理',
        '/api/chat': '对话请求'
    };

    const actionCodeLabels = {
        'device.grants.changed': '变更本机工具授权',
        'app.visit': '访问应用',
        'settings.visit': '访问系统设置',
        'settings.load_failed': '设置数据加载失败',
        'audit.read': '查阅审计日志',
        'audit.api.read': '查阅接口调用记录',
        'audit.export': '导出审计日志',
        'chat.prompt.update': '更新会话提示词',
        'chat.export': '导出对话记录',
        'chat.share': '分享会话内容'
    };

    const methodLabels = {
        GET: '读取',
        POST: '提交',
        PUT: '更新',
        PATCH: '调整',
        DELETE: '删除'
    };

    const routeFeatureRules = [
        [/^\/api\/apps\/official-writing\/compare(?:\/|$)/, '公文比对'],
        [/^\/api\/apps\/official-writing(?:\/|$)/, '公文写作'],
        [/^\/api\/apps\/policy-review(?:\/|$)/, '政策合规审查'],
        [/^\/api\/apps\/presentations\/master(?:\/|$)/, 'PPT 智能制作（历史）'],
        [/^\/api\/apps\/presentations(?:\/|$)/, 'PPT 演示文稿'],
        [/^\/api\/apps\/mindmaps(?:\/|$)/, '思维导图'],
        [/^\/api\/apps\/data-analysis(?:\/|$)/, '数据分析'],
        [/^\/api\/apps\/data-modeling(?:\/|$)/, '数据建模'],
        [/^\/api\/apps\/regulations(?:\/|$)/, '法规查询'],
        [/^\/api\/apps\/ocr(?:\/|$)/, 'OCR 文字识别'],
        [/^\/api\/apps\/pdf(?:-tools)?(?:\/|$)/, 'PDF 工具'],
        [/^\/api\/apps\/transcription(?:\/|$)/, '音视频转写'],
        [/^\/api\/apps\/document-processing(?:\/|$)/, '文档解析处理'],
        [/^\/api\/apps(?:\/|$)/, '应用中心'],
        [/^\/api\/agents\/local-devices(?:\/|$)/, '本机设备管理'],
        [/^\/api\/agents\/deliveries(?:\/|$)/, '本机文件交付'],
        [/^\/api\/mcp\/(?:local-device|web-local-helper)(?:\/|$)/, '本机助手连接'],
        [/^\/api\/(?:workflows|workflow-templates|agents\/workflows)(?:\/|$)/, '工作流编排'],
        [/^\/api\/(?:agents\/schedules|schedules)(?:\/|$)/, '计划任务'],
        [/^\/api\/agents\/runs(?:\/|$)/, '智能体任务'],
        [/^\/api\/(?:agents\/workbench|user\/workbench-summary|user\/work-items)(?:\/|$)/, '个人工作台'],
        [/^\/api\/(?:agents\/evaluations|evaluation)(?:\/|$)/, '运行质量评测'],
        [/^\/api\/agents\/(?:hooks|delegation)(?:\/|$)/, '智能体治理'],
        [/^\/api\/(?:agents|orchestration|planning)(?:\/|$)/, '智能体自动化'],
        [/^\/api\/triggers(?:\/|$)/, '外部触发器'],
        [/^\/api\/(?:chat-shares|sessions\/[^/]+\/share)(?:\/|$)/, '会话分享'],
        [/^\/api\/(?:chat\/voice|speech)(?:\/|$)/, '语音交互'],
        [/^\/api\/(?:chat|sessions|messages)(?:\/|$)/, '智能对话'],
        [/^\/api\/prompts(?:\/|$)/, '提示词模板'],
        [/^\/api\/memories(?:\/|$)/, '长期记忆'],
        [/^\/api\/(?:rag\/graph|knowledge\/graph)(?:\/|$)/, '知识图谱'],
        [/^\/api\/(?:rag|knowledge|wiki)(?:\/|$)/, '知识库'],
        [/^\/api\/(?:tool-library|tools)(?:\/|$)/, '工具库'],
        [/^\/api\/mcp(?:\/|$)/, 'MCP 工具服务'],
        [/^\/v1(?:\/|$)/, 'OpenAI 兼容接口'],
        [/^\/api\/models(?:\/|$)/, '模型管理'],
        [/^\/api\/admin\/compliance(?:\/|$)/, '合规审计包'],
        [/^\/api\/admin\/logs(?:\/|$)/, '审计日志'],
        [/^\/api\/(?:stats\/monitor|stats\/ops|observability)(?:\/|$)/, '系统监控'],
        [/^\/api\/stats\/report(?:\/|$)/, '用量报表'],
        [/^\/api\/stats(?:\/|$)/, '用量统计'],
        [/^\/api\/(?:auth\/keys|api-keys)(?:\/|$)/, '接口密钥'],
        [/^\/api\/auth(?:\/|$)/, '账号认证'],
        [/^\/api\/admin\/users(?:\/|$)/, '用户管理'],
        [/^\/api\/announcements(?:\/|$)/, '系统公告'],
        [/^\/api\/settings\/ppt-master(?:\/|$)/, 'PPT 服务配置（已退役）'],
        [/^\/api\/settings\/ocr(?:\/|$)/, 'OCR 服务配置'],
        [/^\/api\/settings\/speech(?:\/|$)/, '语音服务配置'],
        [/^\/api\/(?:settings|admin\/settings)(?:\/|$)/, '系统设置'],
        [/^\/api\/artifacts(?:\/|$)/, '成果产物'],
        [/^\/(?:api\/upload|api\/attachments|uploads)(?:\/|$)/, '附件管理'],
        [/^\/api\/events(?:\/|$)/, '实时事件推送'],
        [/^\/api\/(?:health|metrics)(?:\/|$)/, '系统健康检查']
    ];

    const datasetFeatureLabels = {
        agent: '智能体任务',
        tools: '任务工具调用',
        analysis: '数据分析',
        delivery: '本机文件交付',
        api: 'OpenAI 兼容接口',
        mcp: 'MCP 工具服务',
        usage: '模型计量'
    };

    const actionKeywordFeatureRules = [
        [/公文比对/, '公文比对'],
        [/公文/, '公文写作'],
        [/政策|合规审查/, '政策合规审查'],
        [/PPT|演示文稿|幻灯片/i, 'PPT 演示文稿'],
        [/思维导图/, '思维导图'],
        [/数据建模/, '数据建模'],
        [/数据分析|数据集|透视|看板/, '数据分析'],
        [/法规/, '法规查询'],
        [/OCR|文字识别/i, 'OCR 文字识别'],
        [/PDF/i, 'PDF 工具'],
        [/转写/, '音视频转写'],
        [/语音|朗读/, '语音交互'],
        [/工作流/, '工作流编排'],
        [/计划任务/, '计划任务'],
        [/智能体|自主任务/, '智能体任务'],
        [/知识图谱/, '知识图谱'],
        [/知识库|向量|重排序|分块/, '知识库'],
        [/长期记忆/, '长期记忆'],
        [/提示词/, '提示词模板'],
        [/会话|对话|回答|消息/, '智能对话'],
        [/工具|MCP/i, '工具库'],
        [/设备|交付/, '本机文件交付'],
        [/合规包/, '合规审计包'],
        [/审计/, '审计日志'],
        [/模型/, '模型管理'],
        [/公告/, '系统公告'],
        [/登录|注册|密码|退出|令牌|密钥/, '账号认证'],
        [/用户/, '用户管理'],
        [/设置|配置/, '系统设置'],
        [/上传|下载|附件|导出/, '文件与附件']
    ];

    function extractRoutePath(value) {
        const text = String(value || '').trim();
        if (!text) return '';
        const methodRoute = /^(?:GET|POST|PUT|PATCH|DELETE)\s+(\/\S+)$/i.exec(text);
        if (methodRoute) return methodRoute[1].split('?')[0].trim().toLowerCase().replace(/\/+$/, '') || '/';
        if (/^\/(?:api|v1|uploads)(?:\/|$)/i.test(text)) {
            return text.split(/\s+/)[0].split('?')[0].trim().toLowerCase().replace(/\/+$/, '') || '/';
        }
        return '';
    }

    function resolveFeatureFromRoute(routePath) {
        const normalized = extractRoutePath(routePath);
        if (!normalized) return '';
        for (const [pattern, featureName] of routeFeatureRules) {
            if (pattern.test(normalized)) return featureName;
        }
        return '';
    }

    function resolveAuditFeature(record) {
        const m = record?.audit_meta || {};
        if (m.feature) return m.feature;
        const routeFromCode = extractRoutePath(m.code);
        const routeFromDetails = extractRoutePath(record?.details);
        const byRoute = resolveFeatureFromRoute(routeFromCode || routeFromDetails);
        if (byRoute) return byRoute;

        const code = String(m.code || '').trim().toLowerCase();
        if (code === 'settings.visit' && record.details) return record.details;
        if (code.startsWith('audit.')) return '审计日志';
        if (code.startsWith('chat.')) return '智能对话';
        if (code.startsWith('rag.') || code.startsWith('knowledge.')) return '知识库';
        if (code.startsWith('model.')) return '模型管理';
        if (code.startsWith('mcp.') || code.startsWith('tool.')) return '工具库';
        if (code.startsWith('delivery.')) return '本机文件交付';
        if (code.startsWith('analysis.')) return '数据分析';
        if (code.startsWith('workflow.')) return '工作流编排';
        if (code.startsWith('agent.')) return '智能体任务';

        if (record?.dataset && record.dataset !== 'audit' && Object.hasOwn(datasetFeatureLabels, record.dataset)) {
            return datasetFeatureLabels[record.dataset];
        }

        const actionText = String(record?.action || '').trim();
        for (const [pattern, featureName] of actionKeywordFeatureRules) {
            if (pattern.test(actionText)) return featureName;
        }

        const objectTypeKey = String(m.objectType || '').trim().toLowerCase();
        if (objectTypeKey && objectTypeKey !== 'other' && Object.hasOwn(objectTypeLabels, objectTypeKey)) {
            return objectTypeLabels[objectTypeKey];
        }

        if (m.module && m.module !== 'other' && m.module !== 'unknown' && Object.hasOwn(labels, m.module)) {
            return labels[m.module];
        }
        return '';
    }

    function localizeRoutePath(routePath) {
        const raw = String(routePath || '').trim();
        if (!raw) return '';
        const normalized = raw.split('?')[0].trim().toLowerCase().replace(/\/+$/, '') || '/';
        if (typeof describeMonitorRoute === 'function') {
            const described = describeMonitorRoute(raw);
            if (described && described !== '未登记的业务接口' && described !== '未登记的静态资源' && described !== '未匹配请求') {
                return described;
            }
        }
        if (Object.hasOwn(fallbackRouteLabels, normalized)) return fallbackRouteLabels[normalized];
        const featureName = resolveFeatureFromRoute(normalized);
        if (featureName) return `${featureName}接口`;
        if (normalized.startsWith('/api/')) return '业务接口请求';
        if (normalized.startsWith('/v1/')) return '兼容接口请求';
        if (normalized.startsWith('/uploads/')) return '附件资源访问';
        return raw;
    }

    function localizeDetailText(rawDetails) {
        const text = String(rawDetails || '').trim();
        if (!text) return '';
        if (text === '/api' || text === '/v1') return '未记录具体接口';
        const state = text.startsWith('状态 ') ? text.slice(3) : text;
        const statusNames = {
            retry_wait: '等待重试', awaiting_approval: '等待审批', waiting_approval: '等待审批', approval_required: '需要审批',
            claimed: '设备已领取', intent_created: '已创建交付任务', delivered: '设备已确认交付',
            digest_mismatch: '交付摘要不一致', failed: '失败', cancelled: '已取消', denied: '已拒绝',
            queued: '已进入队列', completed: '已完成', partial: '部分完成', error: '失败', interrupted: '中断'
        };
        if (Object.hasOwn(statusNames, state)) return statusNames[state];
        const methodRoute = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/(?:api|v1|uploads)\/\S+)$/i.exec(text);
        if (methodRoute) {
            const methodText = methodLabels[methodRoute[1].toUpperCase()] || methodRoute[1];
            return `${methodText} · ${localizeRoutePath(methodRoute[2])}`;
        }
        if (/^\/(?:api|v1|uploads)\/\S+$/i.test(text)) {
            return localizeRoutePath(text);
        }
        return text.replace(/\bToken\b/g, '令牌');
    }

    function localizeActionCode(rawCode) {
        const text = String(rawCode || '').trim();
        if (!text) return '';
        if (Object.hasOwn(actionCodeLabels, text)) return actionCodeLabels[text];
        const methodRoute = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/\S+)$/i.exec(text);
        if (methodRoute) {
            const methodText = methodLabels[methodRoute[1].toUpperCase()] || methodRoute[1];
            return `${methodText} · ${localizeRoutePath(methodRoute[2])}`;
        }
        return text;
    }

    function localizeObject(objectType, objectId) {
        const typeKey = String(objectType || '').trim();
        const idText = String(objectId || '').trim();
        const typeLabel = typeKey ? (objectTypeLabels[typeKey.toLowerCase()] || labels[typeKey.toLowerCase()] || typeKey) : '';
        if (typeLabel && idText) return `${typeLabel}（${idText}）`;
        return typeLabel || idText;
    }

    function buildMetaSection(title, items, wide = false) {
        const valid = items.filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '');
        if (!valid.length) return null;
        const section = document.createElement('section');
        section.className = 'audit-detail-section';
        const heading = document.createElement('h4');
        heading.className = 'audit-detail-section-title';
        heading.textContent = title;
        section.append(heading);
        const grid = document.createElement('dl');
        grid.className = 'audit-meta-grid' + (wide ? ' is-wide' : '');
        for (const [name, value, tooltip] of valid) {
            const item = document.createElement('div');
            item.className = 'audit-meta-item';
            const dt = document.createElement('dt');
            dt.textContent = name;
            const dd = document.createElement('dd');
            dd.textContent = String(value);
            dd.title = tooltip ? String(tooltip) : String(value);
            item.append(dt, dd);
            grid.append(item);
        }
        section.append(grid);
        return section;
    }

    function changeSection(changes) {
        const section = document.createElement('section');
        section.className = 'audit-detail-section';
        const heading = document.createElement('h4');
        heading.className = 'audit-detail-section-title';
        heading.textContent = '配置变更';
        const wrapper = document.createElement('div');
        wrapper.className = 'table-container';
        wrapper.tabIndex = 0;
        const table = document.createElement('table');
        table.className = 'data-table compact-table';
        table.setAttribute('aria-label', '配置变更对比');
        const header = table.createTHead().insertRow();
        for (const title of ['配置项', '修改前', '修改后']) {
            const th = document.createElement('th');
            th.scope = 'col'; th.textContent = title;
            header.append(th);
        }
        const body = table.createTBody();
        for (const item of changes) {
            const row = body.insertRow();
            for (const value of [item.label, item.before, item.after]) row.insertCell().textContent = value;
        }
        wrapper.append(table);
        section.append(heading, wrapper);
        return section;
    }

    function openDetailModal(record, trigger) {
        bindDetailModal();
        const modal = $('audit-detail-modal');
        const content = $('audit-detail-content');
        const footer = $('audit-detail-footer');
        const subtitle = $('audit-detail-subtitle');
        if (!modal || !content) return;
        activeTrigger = trigger || null;
        const m = record.audit_meta || {};
        const resultText = label(m.result);
        const userLabel = record.username || (m.actorType ? label(m.actorType) : '未标明');
        const displayUser = record.nickname ? `${userLabel}（${record.nickname}）` : userLabel;
        if (subtitle) {
            subtitle.replaceChildren();
            const metaText = document.createElement('span');
            metaText.textContent = [label(record.dataset) + ' #' + record.id, eventTime(record), displayUser].filter(Boolean).join(' · ');
            const badge = document.createElement('span');
            badge.className = 'audit-result-badge ' + resultToneClass(m.result);
            badge.textContent = resultText;
            subtitle.append(metaText, badge);
        }

        const localizedDetails = localizeDetailText(record.details);
        const detailTextForDisplay = localizedDetails && record.details && localizedDetails !== String(record.details).trim()
            ? `${localizedDetails}\n${extractRoutePath(record.details) ? '原始路径' : '原始记录'}：${String(record.details).trim()}`
            : (localizedDetails || '无详情说明');

        const sections = [];
        const textSection = document.createElement('section');
        textSection.className = 'audit-detail-section';
        const textHead = document.createElement('div');
        textHead.className = 'audit-detail-section-head';
        const textTitle = document.createElement('h4');
        textTitle.className = 'audit-detail-section-title';
        textTitle.textContent = '操作详情';
        textHead.append(textTitle);
        if (record.details) {
            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'btn-secondary audit-copy-btn';
            copyBtn.textContent = '复制详情';
            copyBtn.addEventListener('click', async () => {
                try {
                    const writer = window.Pivot?.legacy?.chatDialogHelpers?.writeTextToClipboard;
                    if (typeof writer === 'function') {
                        await writer(detailTextForDisplay);
                    } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                        await navigator.clipboard.writeText(detailTextForDisplay);
                    } else {
                        throw new Error('剪贴板不可用');
                    }
                    showToast('已复制详情内容', 'success');
                } catch (_) {
                    showToast('当前环境不支持自动复制，请手动选择复制', 'warning');
                }
            });
            textHead.append(copyBtn);
        }
        const pre = document.createElement('pre');
        pre.className = 'audit-detail-text-box';
        pre.textContent = detailTextForDisplay;
        textSection.append(textHead, pre);
        sections.push(textSection);
        if (Array.isArray(m.changes) && m.changes.length) sections.push(changeSection(m.changes));

        const baseSection = buildMetaSection('基础与执行信息', [
            ['记录', label(record.dataset) + ' #' + record.id],
            ['时间', eventTime(record)],
            ['时间依据', m.timeSource === 'enqueued' ? '原始入队时间，操作时间缺失'
                : m.timeSource === 'created' ? '原始创建时间' : !record.timestamp ? '无可核验的原始时间' : ''],
            ['用户', userLabel],
            ['显示名', record.nickname],
            ['执行者', m.actorType ? label(m.actorType) : ''],
            ['部门', m.unit || record.unit],
            ['类别', categoryName(record.category)],
            ['模块', label(m.module)],
            ['功能', resolveAuditFeature(record)],
            ['来源', label(m.source)],
            ['操作', record.action],
            ['结果', resultText],
            ['IP 地址', record.ip_address],
            ['响应状态', m.httpStatus],
            ['原因说明', localizeReason(m.reason), m.reason],
            ['原因码', localizeReason(m.reason) !== m.reason ? m.reason : ''],
            ['耗时', m.durationMs == null ? '' : m.durationMs + ' 毫秒'],
            ['尝试次数', m.attempt],
            ['发起人编号', m.initiatorId || record.user_id]
        ]);
        if (baseSection) sections.push(baseSection);

        const traceSection = buildMetaSection('关联与追踪标识', [
            ['操作类型', localizeActionCode(m.code), m.code],
            ['关联对象', localizeObject(m.objectType, m.objectId), [m.objectType, m.objectId].filter(Boolean).join(' ')],
            ['请求编号', m.requestId],
            ['操作编号', m.operationId],
            ['设置访问编号', m.visitId],
            ['任务编号', m.runId]
        ], true);
        if (traceSection) sections.push(traceSection);

        content.replaceChildren(...sections);

        if (footer) {
            footer.replaceChildren();
            const traceEntries = [
                ['runId', '任务', Boolean(m.runId)],
                ['requestId', '请求', hasTraceableRequest(record, m)],
                ['operationId', '操作', hasMultiStageOperation(record, m)],
                ['objectId', '对象', Boolean(m.objectId)],
                ['visitId', '访问', Boolean(m.visitId)]
            ];
            for (const [key, name, enabled] of traceEntries) {
                if (!enabled || !m[key]) continue;
                const button = document.createElement('button');
                button.className = 'btn-secondary';
                button.type = 'button';
                button.textContent = '追踪' + name;
                button.title = traceHints[key] || '';
                button.addEventListener('click', () => trace(key, m[key], m.objectType));
                footer.append(button);
            }
            footer.hidden = footer.childElementCount === 0;
        }

        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
        $('audit-detail-close')?.focus();
    }

    function row(record, index) {
        const m = record.audit_meta || {};
        const tr = document.createElement('tr');
        const cell = (value, cls) => {
            const td = document.createElement('td');
            td.textContent = value ?? '—'; td.title = td.textContent;
            if (cls) td.className = cls;
            tr.append(td); return td;
        };
        const unitText = String(m.unit || record.unit || '').trim();
        const ipText = String(record.ip_address || '').trim();
        const moduleText = label(m.module);
        const featureText = resolveAuditFeature(record);
        const sourceText = label(m.source);
        const resultText = label(m.result);
        cell(index, 'text-center audit-col-index');
        const timeCell = cell(eventTime(record), 'text-center audit-col-time');
        if (m.timeSource === 'enqueued') timeCell.title = '原始入队时间，操作时间缺失';
        cell(record.username || (m.actorType ? label(m.actorType) : '未标明'));
        cell(record.nickname || '—', record.nickname ? '' : 'audit-muted');
        cell(unitText || '—', 'audit-col-unit' + (unitText ? '' : ' audit-muted'));
        cell(ipText || '—', 'text-center audit-col-ip' + (ipText ? '' : ' audit-muted'));
        cell(moduleText, 'text-center' + (!m.module || m.module === 'unknown' ? ' audit-muted' : ''));
        cell(featureText || '—', 'audit-col-feature' + (featureText ? '' : ' audit-muted'));
        cell(sourceText, 'text-center' + (!m.source || m.source === 'unknown' ? ' audit-muted' : ''));
        cell(record.action, 'audit-col-action');

        const resultTd = cell(resultText, 'text-center audit-col-result ' + resultToneClass(m.result));
        resultTd.title = [categoryName(record.category), resultText, localizeReason(m.reason)].filter(Boolean).join(' · ');

        const detailTd = document.createElement('td');
        detailTd.className = 'audit-col-details';
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'audit-detail-trigger';
        const rawDetails = String(record.details || '').replace(/\s+/g, ' ').trim();
        const localized = localizeDetailText(rawDetails);
        const reason = localizeReason(m.reason);
        const chatOutcome = m.module === 'chat' && ['failed', 'interrupted', 'cancelled'].includes(m.result);
        const previewText = chatOutcome && (rawDetails.startsWith('状态 ') || rawDetails === '/api/chat')
            ? (reason && reason !== m.reason ? reason : localized)
            : [localized, ['failed', 'denied'].includes(m.result) ? reason : ''].filter(Boolean).join(' · ') || '查看详情';
        trigger.title = rawDetails && rawDetails !== previewText
            ? `${previewText}（${rawDetails}，点击查看完整详情）`
            : `${previewText}（点击查看完整详情）`;
        const textSpan = document.createElement('span');
        textSpan.className = 'audit-detail-text';
        textSpan.textContent = previewText;
        trigger.append(textSpan);
        trigger.addEventListener('click', () => openDetailModal(record, trigger));
        detailTd.append(trigger);
        tr.append(detailTd);
        return tr;
    }

    async function load(page, limit, { paginate = false } = {}) {
        if (!$('audit-filters')) return;
        if (account && account !== owner()) reset();
        account = owner();
        auditRequests().bindViews();
        const current = account, params = filters(), query = params.toString();
        const tbody = $('log-list-body');
        if (query !== applied || (page === 1 && !paginate)) boundary = null;
        if (query !== applied) page = 1;
        if (boundary) params.set('boundary', boundary);
        params.set('page', page); params.set('limit', limit);
        request?.abort();
        const controller = new AbortController();
        request = controller;
        $('audit-filters').onsubmit = event => { event.preventDefault(); window.Pivot.legacy.loadLogs(1); };
        $('audit-package-btn').onclick = createPackage;
        $('audit-retry').onclick = () => pollJob(jobId);
        $('logs-export-btn').disabled = true;
        $('audit-summary').textContent = '正在查询操作记录…';
        try {
            const res = await apiFetch(API_BASE + '/admin/logs?' + params, { signal: controller.signal, timeoutMs: 30000, cache: 'no-store' });
            const data = await res.json();
            if (controller.signal.aborted || owner() !== current) return;
            if (!res.ok) throw new Error(data.error || '查询失败，请重试。');
            boundary = data.boundary; applied = query;
            healthStatus(data.health);
            $('logs-export-btn').disabled = !isSuperAdminUser();
            const hint = isTraceFilterActive(params) && Number(data.total) === 1
                ? '当前追踪编号暂未发现其他跨表或后续阶段记录'
                : '点击详情可追踪关联事件';
            const offset = (page - 1) * limit;
            $('audit-summary').textContent = `共 ${data.total} 条 · ${data.asOf || '本次查询'} 已提交记录 · ${hint}`;
            if (data.data.length) tbody.replaceChildren(...data.data.map((record, index) => row(record, offset + index + 1)));
            else renderTableMessage(tbody, 12, params.get('view') === 'all'
                ? '暂无匹配的日志' : '当前视图暂无匹配的日志，可切换到「全部日志」查询');
            renderPagination('logs', data.total, page);
            if (jobExpiresAt && Date.now() >= jobExpiresAt) hidePackageBar({ clearJob: true });
            if (isSuperAdminUser() && !jobId && !jobTimer) void pollJob();
        } catch (error) {
            if (controller.signal.aborted || owner() !== current) return;
            $('audit-summary').textContent = '查询失败，请检查条件后重试。';
            healthStatus(null); renderTableMessage(tbody, 12, '暂时无法获取日志');
            renderPagination('logs', 0, 1);
            showToast(error.message || '日志查询失败', 'error');
        }
    }

    function clear() {
        resetFilters();
        return window.Pivot.legacy.loadLogs(1);
    }
    function download() {
        const params = filters();
        if (params.toString() !== applied) return showToast('筛选条件已改变，请先查询。', 'warning');
        if (boundary) params.set('boundary', boundary);
        return downloadFileByFetch(API_BASE + '/admin/logs/export?' + params, 'audit_logs.csv', { streamCsv: true });
    }

    async function pollJob(id, create = false) {
        clearPackageTimers();
        const ticket = ++jobVersion, user = owner();
        const current = () => ticket === jobVersion && user === owner();
        const status = $('audit-package-status');
        if (!status || !isSuperAdminUser()) return;
        const button = $('audit-package-btn'), link = $('audit-download');
        button.disabled = true;
        if (create) showPackageBar('正在提交合规包生成任务…');
        try {
            const url = API_BASE + '/admin/compliance/jobs' + (id ? '?id=' + encodeURIComponent(id) : '');
            const res = await apiFetch(url, create ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ start: $('log-filter-start').value, end: $('log-filter-end').value }) } : { cache: 'no-store' });
            const data = await res.json();
            if (!current()) return;
            if (!res.ok) throw new Error(data.error || '无法查询合规包');
            const job = data.job;
            jobId = job?.id || null;
            jobExpiresAt = job?.expires_at ? Date.parse(job.expires_at) : 0;
            if (!job) { hidePackageBar({ clearJob: true }); return; }
            if (job.status === 'queued') {
                showPackageBar('正在生成合规包，可离开页面，稍后返回查看。');
                jobTimer = setTimeout(() => pollJob(job.id), 2500);
                return;
            }
            if (job.status !== 'ready') {
                showPackageBar(
                    job.error_code === 'EXPORT_TOO_LARGE' ? '合规包过大，请缩小日期范围重新生成。' : '合规包生成失败，请重新生成。',
                    { deleteJobId: job.id }
                );
                return;
            }
            const hasExpiry = Number.isFinite(jobExpiresAt) && jobExpiresAt > 0;
            if (hasExpiry && jobExpiresAt <= Date.now()) {
                hidePackageBar({ clearJob: true });
                return;
            }
            const range = [job.filters?.start || '最早', job.filters?.end || '最新'].join(' 至 ');
            showPackageBar('全站合规包 · ' + range + ' · 有效期至 ' + formatDateToCN(job.expires_at), {
                showDownload: true,
                deleteJobId: job.id
            });
            if (hasExpiry) {
                const delay = Math.min(Math.max(jobExpiresAt - Date.now(), 0) + 50, 2147483647);
                jobExpireTimer = setTimeout(() => {
                    if (current()) hidePackageBar({ clearJob: true });
                }, delay);
            }
            link.onclick = async () => {
                if (!current() || link.disabled) return;
                const deleteBtn = $('audit-package-delete');
                link.disabled = true;
                if (deleteBtn) deleteBtn.disabled = true;
                try {
                    const ok = await downloadFileByFetch(
                        API_BASE + '/admin/compliance/jobs/' + encodeURIComponent(job.id) + '/download',
                        'pivot_compliance_audit.zip',
                        { streamZip: true }
                    );
                    if (!current()) return;
                    if (ok !== false) {
                        const deleted = await deleteServerPackage(job.id, { silent: true });
                        if (!current()) return;
                        if (!deleted) {
                            hidePackageBar({ clearJob: true });
                            showToast('合规包已下载，服务端清理暂未确认，可稍后刷新确认。', 'warning');
                        }
                    }
                } finally {
                    if (current()) {
                        link.disabled = false;
                        if (deleteBtn) deleteBtn.disabled = false;
                    }
                }
            };
        } catch (error) {
            if (!current()) return;
            showPackageBar(error.message || '请求失败，请重新查询。', { showRetry: true });
        } finally { if (current()) button.disabled = Boolean(jobTimer); }
    }

    async function createPackage() {
        if (!isSuperAdminUser()) return;
        if ($('tab-content-logs')?.classList.contains('hidden')) {
            await window.Pivot.legacy.switchTab('logs');
            return;
        }
        if (!$('audit-filters')?.reportValidity()) return;
        return pollJob(null, true);
    }
    window.Pivot.exposeModule('settings.audit', { recordVisit, requestVisit, startLoad, load, clear, download, createPackage, reset });
})();
