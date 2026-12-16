(function () {
    'use strict';
    const categories = { business: '业务操作', security: '安全事件', background: '后台轮询', runtime: '系统运行', unknown: '未分类' };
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
        CLIENT_CLOSED: '客户端主动断开连接',
        USER_STOPPED: '用户主动停止生成',
        CHAT_CANCELLED: '用户已中止本次生成',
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

    // 旧记录只说明拒绝原因相同，不能据此推断具体接口。登录尝试始终逐条显示。
    function repeatKey(record) {
        const m = record.audit_meta || {};
        const sessionDenial = record.category === 'security' && m.result === 'denied'
            && ((m.code === 'POST /api' && m.reason === 'CSRF_INVALID' && m.httpStatus === 403)
                || (m.code === 'POST /api/auth/refresh' && ['REFRESH_TOKEN_INVALID', 'REFRESH_TOKEN_MISSING'].includes(m.reason)));
        if ((!sessionDenial && !['background', 'runtime'].includes(record.category)) || !['failed', 'denied'].includes(m.result)
            || !record.ip_address || !m.code || !m.reason || !record.timestamp || m.timeSource === 'enqueued') return '';
        const code = ['GET /api/announcements/active', 'GET /api/announcements/history'].includes(m.code)
            ? 'announcements' : m.code;
        return JSON.stringify([record.dataset, record.category, code, record.ip_address, record.user_id, record.username,
            m.actorType, m.source, m.result, m.httpStatus, m.reason, m.objectId, m.runId, m.visitId]);
    }

    function groupTime(earliest, latest) {
        if (earliest === latest) return latest;
        // 同组最多相隔五分钟，跨零点时仍需标明日期变化。
        const end = earliest.slice(0, 10) === latest.slice(0, 10) ? '' : '次日 ';
        return earliest + '–' + end + latest.slice(11);
    }

    function renderAuditRows(tbody, records, offset, { row, label, eventTime, resolveAuditFeature, localizeActionCode }) {
        const rows = [];
        let groups = 0;
        for (let start = 0; start < records.length;) {
            const first = records[start], key = repeatKey(first);
            let end = start + 1;
            while (key && end < records.length && repeatKey(records[end]) === key
                && Math.abs(Date.parse(first.timestamp) - Date.parse(records[end].timestamp)) <= 5 * 60 * 1000) end++;
            const items = records.slice(start, end).map((record, index) => row(record, offset + start + index + 1));
            if (items.length > 1) {
                groups++;
                // 保留最新一条的全部单元格和详情入口，展开时仅显示其余原始记录。
                const [head, ...rest] = items;
                const m = first.audit_meta, earliest = eventTime(records[end - 1]), latest = eventTime(first);
                const timeCell = head.querySelector('.audit-col-time');
                const range = groupTime(earliest, latest);
                const times = '首次 ' + earliest + ' · 末次 ' + latest;
                const toggle = document.createElement('button');
                toggle.type = 'button';
                toggle.className = 'audit-group-toggle';
                toggle.textContent = items.length + ' 条';
                const subject = m.code === 'POST /api' ? '未记录具体接口' : resolveAuditFeature(first) || localizeActionCode(m.code);
                const title = [`${items.length} 条${label(m.result)}`, categoryName(first.category),
                    label(m.source), first.ip_address, subject, localizeReason(m.reason), times].join(' · ');
                const expand = open => {
                    toggle.setAttribute('aria-expanded', String(open));
                    toggle.title = (open ? '收起' : '展开') + ' ' + title;
                    toggle.setAttribute('aria-label', toggle.title);
                    timeCell.textContent = open ? latest : range;
                    timeCell.title = open ? latest : times;
                    rest.forEach(item => item.classList.toggle('hidden', !open));
                };
                expand(false);
                toggle.addEventListener('click', () => expand(toggle.getAttribute('aria-expanded') !== 'true'));
                head.querySelector('.audit-col-index').append(' ', toggle);
            }
            rows.push(...items);
            start = end;
        }
        tbody.replaceChildren(...rows);
        return groups;
    }

    window.Pivot.exposeModule('settings.auditRequests', { categoryName, localizeReason, renderAuditRows });
})();
