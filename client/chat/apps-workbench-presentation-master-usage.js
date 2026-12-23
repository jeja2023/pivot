(function () {
    const MODEL_ERROR_REASONS = {
        PPT_MASTER_BUDGET_EXHAUSTED: '累计模型预算不足', PPT_MASTER_QUOTA_EXCEEDED: '模型今日额度已用完',
        PPT_MASTER_MODEL_UNAVAILABLE: '所选制作模型不可用',
        PPT_MASTER_UPSTREAM_CONTEXT_LIMIT: '模型服务拒绝了本轮上下文',
        MODEL_ADMIN_STOPPED: '管理员已停止本次模型请求',
        PPT_MASTER_MODEL_TIMEOUT: '模型请求超时',
        PPT_MASTER_MODEL_RATE_LIMIT: '模型服务暂时限流',
        PPT_MASTER_MODEL_PROVIDER_QUOTA: '模型服务额度不足',
        PPT_MASTER_MODEL_AUTH: '模型服务拒绝授权',
        PPT_MASTER_MODEL_CONNECTION: '模型服务连接中断或暂不可用',
        PPT_MASTER_MODEL_REQUEST_REJECTED: '模型服务拒绝请求',
        AI_QUEUE_FULL: '模型请求队列已满',
        AI_QUEUE_TIMEOUT: '模型请求排队超时',
        AI_OVERLOADED: '模型请求暂未获准进入队列，请稍后重试',
        AI_ENDPOINT_CIRCUIT_OPEN: '模型端点处于熔断保护期，本次未发起推理'
    };

    function formatDuration(ms) {
        if (!Number.isFinite(ms) || ms < 0) return '';
        if (ms < 1000) return `${Math.round(ms)} 毫秒`;
        const tenths = Math.round(ms / 100);
        if (tenths < 600) return `${tenths / 10} 秒`;
        const totalSeconds = Math.round(ms / 1000);
        const minutes = Math.floor(totalSeconds / 60), seconds = totalSeconds % 60;
        return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
    }

    function timingLabel({ startedAt, durationMs, queueMs, providerMs }) {
        const timestamp = typeof startedAt === 'string' ? startedAt.trim() : '';
        const time = timestamp.match(/\d{2}:\d{2}:\d{2}/)?.[0];
        const duration = formatDuration(durationMs) || '未记录';
        const timings = [Number.isFinite(queueMs) && `排队 ${formatDuration(queueMs)}`,
        Number.isFinite(providerMs) && `模型端点请求 ${formatDuration(providerMs)}`].filter(Boolean);
        const detail = timings.length ? ' · ' + timings.join(' · ') : '';
        return {
            text: `开始 ${time || '未记录'} · 用时 ${duration}${detail}`,
            title: `开始时间（北京时间）：${time ? timestamp : '未记录'}\n用时：${duration}${detail}`
        };
    }

    function formatTokens(tokens, estimated) {
        return tokens == null ? '未知' : `${tokens}${estimated ? '（估算）' : ''}`;
    }

    function formatMetrics(item) {
        const input = formatTokens(item.inputTokens, item.inputEstimated);
        const output = formatTokens(item.outputTokens, item.outputEstimated);
        const total = item.reportedTotal ? '，本轮端点总量 ' + item.reportedTotal : '';
        return `输入 ${input}，输出 ${output}${total}，累计已记录 ${item.cumulativeTokens}` + (item.zeroReport ? '（端点用量为零，已按估算分配用量）' : '');
    }

    function formatModelError(code, kind, timeoutMs) {
        const limit = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? `（${timeoutMs / 1000} 秒）` : '';
        const detail = {
            connection_reset: '模型连接提前关闭，未收到完整回复', gateway_error: '模型服务或上游网关返回服务器错误',
            local_timeout: '模型请求达到 Pivot 的等待时限' + limit, upstream_timeout: '上游模型网关返回 HTTP 504',
            transport_timeout: '模型请求在连接或传输过程中超时'
        };
        const reason = Object.prototype.hasOwnProperty.call(MODEL_ERROR_REASONS, code) ? MODEL_ERROR_REASONS[code] : '模型调用未完成';
        return (detail[kind] || reason) + '。';
    }

    const PAGE_ERROR_REASONS = {
        PPT_MASTER_OUTLINE_AI_SVG_TRUNCATED: '模型返回的页面被截断', PPT_MASTER_OUTLINE_AI_SVG_INVALID: '未返回完整有效的 SVG',
        PPT_MASTER_PAGE_SOURCE_REVIEW_REQUIRED: '页面文字与已核对清单不一致', PPT_MASTER_OUTLINE_PAGE_LAYOUT: '矢量版式检查未通过',
        PPT_MASTER_OUTLINE_PAGE_READABILITY: '页面可读性检查未通过', PPT_MASTER_OUTLINE_PAGE_COMPOSITION: '页面构图未通过检查'
    };

    function preparationDiagnostic(item) {
        if (item.pageRejected) return `第 ${item.precisionPage} 页${PAGE_ERROR_REASONS[item.errorCode] || '候选稿未通过'}，请在逐页检查中查看详情。`;
        const batchIssues = { range: '分批清单的起始页、批次大小或总页数不符', identity: '分批清单的项目或方案说明与前一批不一致',
            capacity: '分批清单累计条目超出整稿容量', stage: '当前阶段不能提交分批清单' };
        if (Object.hasOwn(batchIssues, item.batchIssue)) {
            return (item.fieldMessage || batchIssues[item.batchIssue] + '。') + (item.outcome === 'retry' ? '已请求模型修正。' : '');
        }
        if (item.correctionKind === 'plan_body') return item.fieldMessage || '正文要点未通过校验。';
        if (item.correctionKind === 'action_fields') return item.fieldMessage || `同批第 ${item.actionIndex} 项制作动作含不支持的参数（${item.actionType}）。`;
        const project = (item.actions || []).find(entry => entry.projectIssues?.length);
        if (project) {
            const labels = { design: '设计规范', lock: '执行锁', communication: '沟通字段', layout: '模板版式或资源引用', other: '项目结构' };
            const summary = '项目校验未通过。请核对' + project.projectIssues.map(kind => labels[kind]).filter(Boolean).join('、') + '。';
            return project.projectDetails?.length ? summary + project.projectDetails.join('；') + '。' : summary;
        }
        if (item.correctionKind === 'citation_patch' && item.outcome !== 'citation_placeholder') return '引文修正未命中当前待核对项，请使用当前条目标识与原文。';
        if (item.correctionKind === 'plan_page_count' && item.outcome !== 'citation_placeholder') return '模型提交的清单页数不足或超出制作要求。';
        if (item.errorCode === 'PPT_MASTER_AUTHORING_READ_LIMIT') return '仍无首张页面回执，需写入规范或页面，或完成必要校验。';
        const action = (item.actions || []).find(entry => entry.svgCheckPages?.length || entry.pageCheck);
        const pages = action?.svgCheckPages || item.hostSvgCheckPages;
        if (pages?.length) return (action ? 'SVG 检查未通过' : '宿主自动复检未通过') + '。' + pages.map(({ page, reasons }) => `第 ${page} 页${reasons.join('、')}`).join('，') + '。';
        const check = action?.pageCheck;
        if (check) {
            const reasons = {
                source_path: '源文件名或目录与清单页序不符', first_page_pending: '须先完成对应页面及首张检查',
                source_xml: 'SVG 格式无效', source_content: '源稿的标题或正文与清单不一致', first_page_layout: '首张 SVG 版式检查未通过'
            };
            return (check.page ? `第 ${check.page} 页` : '') + (reasons[check.kind] || '源稿检查未通过') + '。';
        }
        return '';
    }

    function mountProductionSummary(panel, value, node) {
        if (value.outlinePlanId || !value.usageDiagnostics?.length) return;
        const actions = value.actionSummary;
        const rounds = value.usageDiagnostics;
        const timed = rounds.filter(item => Number.isFinite(item.durationMs));
        const zeroReports = rounds.filter(item => item.zeroReport).length;
        const repeated = rounds.filter(item => item.repeated || item.outcome === 'stalled').length;
        const unknown = rounds.filter(item => item.inputTokens == null || item.outputTokens == null).length;
        const largest = Math.max(...rounds.map(item => Number(item.inputEstimate) || 0));
        const reused = value.productionStats || {};
        const details = [
            rounds[0].call > 1 ? '最近 ' + rounds.length + ' 轮' : '模型调用 ' + rounds.length + ' 轮',
            timed.length && '已记录请求耗时 ' + (timed.reduce((sum, item) => sum + item.durationMs, 0) / 1000).toFixed(1) + ' 秒',
            actions?.uniquePages && '已写入 ' + actions.uniquePages + ' 页，重写 ' + actions.pageRewrites + ' 次',
            repeated && '重复检查或读取 ' + repeated + ' 轮',
            largest && '单轮最高预计输入 ' + largest.toLocaleString('zh-CN') + ' 令牌',
            unknown && '用量不完整 ' + unknown + ' 轮',
            reused.reusedChecks && '复用检查 ' + reused.reusedChecks + ' 次',
            reused.reusedReferences && '复用指引 ' + reused.reusedReferences + ' 次',
            reused.reusedWrites && '省去相同写入 ' + reused.reusedWrites + ' 次',
            reused.protectedWrites && '保留通过版本 ' + reused.protectedWrites + ' 次',
            reused.repairedImageTables && '已修复空图片清单 ' + reused.repairedImageTables + ' 次',
            reused.componentPages && '按视觉方案排版 ' + reused.componentPages + ' 页',
            zeroReports && '端点用量异常 ' + zeroReports + ' 轮，已标记估算'
        ].filter(Boolean);
        panel.appendChild(node('p', 'presentation-master-task-summary', details.join(' · ')));
    }

    function observationStatus(item, failReason) {
        if (item.preserved) return '已保留通过版本，本轮未覆盖';
        if (item.reused) return '版本未变，复用已有结果';
        if (item.confirmed) return '已确认写入';
        if (item.unavailable) return '记录尚未生成';
        if (!item.failed) return '';
        if (Number.isInteger(item.exitCode)) return `未通过（退出码 ${item.exitCode}）`;
        return '未通过' + (failReason ? '（' + failReason + '）' : '');
    }

    function contextLabel(item) {
        const b = item.breakdown;
        const parts = b ? `（初始指引及任务 ${b.initial}，历史消息 ${b.history}，工具结果 ${b.toolResults || 0}，图片 ${b.images}）` : '';
        return `预计输入 ${item.inputEstimate}${parts}，收敛前预计 ${item.originalEstimate}，压缩 ${item.compactedWrites} 条历史写入。`;
    }

    function citationDetailsOpen(panel, id) {
        return panel.dataset.taskId === String(id) && panel.querySelector('.presentation-master-citation-details')?.open === true;
    }

    function mountCitationDetails(panel, citations, open, node) {
        if (!citations?.length) return;
        const issues = node('details', 'presentation-master-task-summary presentation-master-citation-details');
        issues.open = Boolean(open);
        const pages = new Set(citations.map(issue => issue.page));
        issues.appendChild(node('summary', '', `${pages.size} 页有 ${citations.length} 处待核对，已在初稿清单中标记。`));
        for (const issue of citations) {
            const label = issue.titleClaim ? '标题' : '第 ' + issue.item + ' 项';
            issues.appendChild(node('p', '', `第 ${issue.page} 页${label} · ${issue.reason}`));
        }
        panel.appendChild(issues);
    }

    function mountOutlinePages(panel, pages, { openPages, openHistory, openList, node, retry, fromOutline, pageStrategy }) {
        if (!pages?.length) return;
        const list = node('details', 'presentation-master-outline-pages');
        list.open = openList;
        const passedCount = pages.filter(page => page.status === 'passed').length;
        const aiCount = pages.filter(page => page.renderMode === 'ai').length;
        const fallbackCount = pages.filter(page => page.renderMode === 'fallback').length;
        const structuredCount = pages.filter(page => page.renderMode === 'structured').length;
        const attempts = pages.reduce((sum, page) => sum + (page.aiAttempts || 0), 0);
        const chartCount = pages.filter(page => page.renderMode === 'chart').length;
        const modes = [aiCount && 'AI 精排 ' + aiCount + ' 页', chartCount && '原生图表 ' + chartCount + ' 页',
            structuredCount && '方案排版 ' + structuredCount + ' 页', fallbackCount && '保底 ' + fallbackCount + ' 页',
            attempts && '精排尝试 ' + attempts + ' 次'].filter(Boolean);
        const modeNote = pageStrategy ? `（AI 精排 ${aiCount} 页 · 程序排版 ${structuredCount} 页 · 保底 ${fallbackCount} 页）`
            : modes.length ? '（' + modes.join(' · ') + '）' : '';
        const listSummary = node('summary', 'presentation-master-outline-pages-summary');
        listSummary.append(
            node('span', 'presentation-master-outline-pages-title', '查看逐页检查'),
            node('span', 'presentation-master-outline-pages-count' + (passedCount === pages.length ? ' is-all-passed' : ''), `${fromOutline ? '制稿检查通过' : '已通过'} ${passedCount} / ${pages.length} 页${modeNote}`)
        );
        list.appendChild(listSummary);
        const body = node('div', 'presentation-master-outline-pages-list');
        const labels = { pending: '待制作', checking: '检查中', written: '已写入，等待检查',
            passed: fromOutline ? '制稿检查通过' : '已通过', needs_attention: '需处理', unknown: '无检查记录' };
        for (const page of pages) {
            const status = page.status || 'unknown';
            const row = node('details', 'presentation-master-outline-page');
            row.dataset.outlineReviewPage = String(page.page);
            row.dataset.pageStatus = status;
            row.open = openPages.has(String(page.page));
            const rowSummary = node('summary', 'presentation-master-outline-page-summary');
            rowSummary.append(
                node('span', 'presentation-master-outline-page-num', `第 ${page.page} 页`),
                node('span', 'presentation-master-outline-page-title', page.title || '未命名页面'),
                node('span', 'presentation-master-outline-page-badge is-' + status, page.projectBlocked ? '项目规范阻断' : labels[status] || '无检查记录')
            );
            if (fromOutline && page.renderMode === 'ai') {
                rowSummary.appendChild(node('span', 'presentation-master-outline-page-badge is-ai', 'AI 模板精排'));
            } else if (fromOutline && page.renderMode === 'structured') {
                rowSummary.appendChild(node('span', 'presentation-master-outline-page-badge is-ai', pageStrategy ? '程序排版' : '按视觉方案排版'));
            } else if (fromOutline && page.renderMode === 'fallback') {
                rowSummary.appendChild(node('span', 'presentation-master-outline-page-badge is-fallback', '保底版式'));
            } else if (fromOutline && page.renderMode === 'chart') {
                rowSummary.appendChild(node('span', 'presentation-master-outline-page-badge is-ai', '原生图表'));
            }
            if (fromOutline && page.evidenceIssues?.some(issue => issue.field !== 'visual')) {
                rowSummary.appendChild(node('span', 'presentation-master-outline-page-badge is-checking', '依据待核对'));
            }
            if (fromOutline && page.finalVisual === 'passed') {
                rowSummary.appendChild(node('span', 'presentation-master-outline-page-badge is-passed', '成稿渲染已核对'));
            }
            row.appendChild(rowSummary);
            const rowBody = node('div', 'presentation-master-outline-page-body');
            const fallbackPassed = fromOutline && status === 'passed' && page.renderMode === 'fallback';
            const fallbackReason = fallbackPassed && page.fallbackReason ? outlineCheckMessage(page.fallbackReason) : '';
            if (fallbackPassed) rowBody.appendChild(node('p', 'presentation-master-outline-page-meta', pageStrategy
                ? '本页精排未通过，已按原清单排版并通过检查。' : '本页已按确认大纲排版并通过检查。'));
            for (const issue of page.evidenceIssues || []) {
                const field = issue.field === 'visual' ? '版式' : issue.field === 'title' || issue.titleClaim ? '标题' : issue.field?.startsWith('point-')
                    ? '第 ' + issue.field.slice(6) + ' 项正文' : '第 ' + (issue.item || '待核对') + ' 项';
                rowBody.appendChild(node('p', 'presentation-master-outline-page-issue', [field, issue.text, issue.reason].filter(Boolean).join(' · ')));
            }
            if (page.attempts) rowBody.appendChild(node('p', 'presentation-master-outline-page-meta', `已记录 ${page.attempts} 次检查。`));
            const failures = page.failures || [];
            const showFallbackReason = fallbackReason && !failures.some(failure => outlineCheckMessage(failure.message) === fallbackReason);
            if (failures.length || fallbackReason) {
                const showAsHistory = fromOutline && ['checking', 'written', 'passed'].includes(status);
                const records = showAsHistory ? node('details', 'presentation-master-outline-page-meta') : rowBody;
                if (showAsHistory) {
                    records.dataset.outlineReviewHistory = String(page.page);
                    records.open = openHistory.has(String(page.page));
                    const label = failures.length ? `查看检查历史（${failures.length} 条）` : '查看保底原因';
                    records.appendChild(node('summary', '', label));
                    rowBody.appendChild(records);
                }
                if (showFallbackReason) records.appendChild(node('p', 'presentation-master-outline-page-meta', fallbackReason));
                mountOutlineFailures(records, page, failures, node, showAsHistory);
            }
            if (retry && page.canRetry) {
                const retryLabel = page.status === 'passed' && ['fallback', 'structured'].includes(page.renderMode)
                    ? '重新 AI 精排第 ' + page.page + ' 页'
                    : '重试第 ' + page.page + ' 页';
                const button = node('button', 'btn-secondary presentation-master-outline-retry-btn', retryLabel);
                button.type = 'button';
                button.addEventListener('click', () => retry(button, page.page));
                rowBody.appendChild(button);
            }
            if (!rowBody.children.length) {
                rowBody.appendChild(node('p', 'presentation-master-outline-page-meta', status === 'passed' ? '本页已通过逐页检查。' : '暂无更多检查明细。'));
            }
            row.appendChild(rowBody);
            body.appendChild(row);
        }
        list.appendChild(body);
        panel.appendChild(list);
    }

    function outlineCheckMessage(message) {
        return /^\s*页面包含已确认大纲之外的文字(?=$|[\s，。,.；;：:])/u.test(message)
            ? 'AI 候选稿包含未确认的文字。' : message;
    }

    function mountOutlineFailures(records, page, failures, node, showAsHistory) {
        if (failures.some(failure => failure.historical)) records.appendChild(node('p', 'presentation-master-outline-page-meta', '此检查点只保留了当轮结果。条目差异和候选稿文字未保存。'));
        // 同一页从检查点多次恢复时可能反复被拒，保留每轮明细，逐页检查只汇总熔断次数。
        const rejected = failures.filter(failure => failure.code === 'AI_ENDPOINT_CIRCUIT_OPEN');
        for (const failure of failures) {
            const circuitOpen = failure.code === 'AI_ENDPOINT_CIRCUIT_OPEN';
            if (circuitOpen && failure !== rejected[0]) continue;
            const message = circuitOpen ? `模型端点熔断，本页有 ${rejected.length} 次请求未发起推理。` : outlineCheckMessage(failure.message);
            records.appendChild(node('p', showAsHistory ? 'presentation-master-outline-page-meta' : 'presentation-master-outline-page-failure', message));
            if (failure.missingTitle) records.appendChild(node('p', 'presentation-master-outline-page-expect', '预期标题：' + page.title));
            for (const index of failure.missingValues || []) records.appendChild(node('p', 'presentation-master-outline-page-expect', '预期第 ' + index + ' 项：' + (page.points[index - 1] || '')));
            const extra = failure.unexpectedItems?.length;
            const excerpts = extra ? failure.unexpectedItems : failure.actual;
            if (excerpts?.length) {
                const list = node('ul', 'presentation-master-outline-page-actual');
                excerpts.forEach(text => list.appendChild(node('li', '', text)));
                records.append(node('p', 'presentation-master-outline-page-meta', extra ? '未确认的候选文字' : '实际提取的可见文字'), list);
            } else if (/SOURCE_XML/u.test(failure.code || '')) records.appendChild(node('p', 'presentation-master-outline-page-meta', '无法读取实际文字。'));
        }
    }

    function mountHistory(panel, tasks, node, selectTask, svgIcon) {
        panel.replaceChildren();
        if (!tasks.length) {
            const empty = node('div', 'presentation-master-history-empty');
            empty.append(
                svgIcon([['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }], ['polyline', { points: '14 2 14 8 20 8' }]], 18),
                node('p', 'presentation-master-task-message', '当前账号暂无可查看的完整制作记录。')
            );
            panel.appendChild(empty);
            return;
        }
        const head = node('div', 'presentation-master-history-head');
        head.append(node('p', 'presentation-master-history-desc', '已保存页面的任务优先显示。'),
            node('span', 'presentation-master-history-count', `共 ${tasks.length} 条`));
        panel.appendChild(head);
        const list = node('ul', 'presentation-master-history-list');
        const labels = { working: '正在制作', input_required: '等待确认', completed: '已完成', failed: '未完成', cancelled: '已取消', expired: '已过期' };
        for (const task of tasks) {
            const item = node('li', 'presentation-master-history-item');
            const date = task.createdAt ? new Date(task.createdAt).toLocaleString('zh-CN') : '';
            const statusClass = task.status || 'failed';
            const button = node('button', 'presentation-master-history-row');
            button.type = 'button';
            button.dataset.historyTaskId = task.id;
            button.addEventListener('click', () => selectTask(task.id));
            const main = node('span', 'presentation-master-history-row-main');
            main.append(
                node('span', 'presentation-master-history-row-title', task.title || '未命名演示'),
                node('span', `presentation-master-task-badge ${statusClass}`, labels[task.status] || '制作任务')
            );
            if (task.hasSavedReviewPages) main.appendChild(node('span', 'presentation-master-task-badge completed', '已保存通过页'));
            if (task.hasProgressSnapshot) main.appendChild(node('span', 'presentation-master-task-badge completed', '已保存制作快照'));
            const meta = node('span', 'presentation-master-history-row-meta');
            if (date) meta.appendChild(node('span', 'presentation-master-history-date', date));
            meta.appendChild(svgIcon([['polyline', { points: '9 18 15 12 9 6' }]], 14));
            button.append(main, meta);
            item.appendChild(button);
            list.appendChild(item);
        }
        panel.appendChild(list);
    }

    function mountTaskHeader(panel, value, { node, svgIcon, errorText }) {
        const head = node('div', 'presentation-master-task-head');
        const headMeta = node('div', 'presentation-master-task-head-meta');
        const waitingLabel = value.inputRequest?.kind === 'continue' ? '可继续制作' : '需要人工确认';
        const waitingForModel = value.status === 'working' && value.progress?.modelQueueMessage;
        const statusBadge = node('strong', 'presentation-master-task-badge ' + (value.status || ''), ({ working: waitingForModel ? '模型排队中' : '正在制作中', input_required: waitingLabel, completed: value.draftFirst ? '初稿已生成' : '制作完成', failed: '制作未完成', cancelled: '已取消', expired: '任务已过期' })[value.status] || '制作任务');
        headMeta.appendChild(statusBadge);
        if (value.request?.title) headMeta.appendChild(node('span', 'presentation-master-task-title', value.request.title));
        head.appendChild(headMeta);
        panel.appendChild(head);
        if (!value.inputRequest) {
            if (value.status === 'failed' || value.error?.message) {
                const errorBanner = node('div', 'presentation-master-error-banner');
                const errorHead = node('div', 'presentation-master-error-head');
                const errIcon = svgIcon([['circle', { cx: '12', cy: '12', r: '10' }], ['line', { x1: '12', y1: '8', x2: '12', y2: '12' }], ['line', { x1: '12', y1: '16', x2: '12.01', y2: '16' }]], 15);
                errIcon.setAttribute('aria-hidden', 'true');
                errorHead.append(errIcon, node('p', 'presentation-master-task-message', value.error?.message ? errorText(value.error) : value.progress?.message || '制作未完成。'));
                errorBanner.appendChild(errorHead);
                if (value.status === 'failed' && /^[A-Z][A-Z0-9_]{1,79}$/.test(value.error?.code || '')) {
                    errorBanner.appendChild(node('span', 'presentation-master-error-code', '错误代码 ' + value.error.code));
                }
                panel.appendChild(errorBanner);
            } else {
                panel.appendChild(node('p', 'presentation-master-task-message', waitingForModel || value.result?.message || value.progress?.message || '正在准备。'));
            }
        }
        return head;
    }

    function mountVisualThemeSwatch(panel, visualTheme, node) {
        if (!visualTheme?.palette || typeof visualTheme.palette !== 'object') return;
        const bar = node('div', 'presentation-master-visual-theme');
        bar.appendChild(node('span', 'presentation-master-visual-theme-name',
            '视觉系统：' + (visualTheme.themeName || '已锁定全稿色板')));
        const swatches = node('span', 'presentation-master-visual-swatches');
        const labels = { bg: '底色', surface: '卡片', surfaceAlt: '强调底', text: '正文', muted: '辅助字', primary: '主色', accent: '强调色', border: '边框' };
        for (const [role, label] of Object.entries(labels)) {
            const hex = visualTheme.palette[role];
            if (!/^#[0-9a-f]{6}$/iu.test(String(hex || ''))) continue;
            const dot = node('span', 'presentation-master-visual-swatch');
            if (dot.style) dot.style.backgroundColor = hex;
            dot.title = `${label} ${hex}`;
            dot.setAttribute('aria-label', `${label} ${hex}`);
            swatches.appendChild(dot);
        }
        bar.appendChild(swatches);
        panel.appendChild(bar);
    }

    function mountOutlineControls(panel, value, { openPages, openHistory = new Set(), openList, node, retry, openOutline }) {
        mountVisualThemeSwatch(panel, value.visualTheme, node);
        const hasPageReview = Boolean(value.outlinePlanId || value.pageStrategy);
        const allowFallbackRetry = Boolean(value.status === 'completed' && hasPageReview
            && value.outlinePages?.some(page => page.canRetry && ['fallback', 'structured'].includes(page.renderMode)));
        mountOutlinePages(panel, value.outlinePages, {
            openPages, openHistory, openList: openList || value.status === 'failed', node, fromOutline: hasPageReview, pageStrategy: value.pageStrategy,
            retry: (value.recoverable || allowFallbackRetry) && (hasPageReview || value.error?.code === 'PPT_MASTER_PAGE_SOURCE_RETRIES_EXHAUSTED') ? retry : null
        });
        if (value.outlinePlanId && (value.recoverable || !['working', 'input_required'].includes(value.status))) {
            const actions = node('div', 'presentation-master-task-actions presentation-master-outline-actions');
            const edit = node('button', 'btn-secondary', '查看或调整大纲');
            edit.type = 'button';
            edit.addEventListener('click', () => {
                openOutline(value.outlinePlanId);
            });
            actions.appendChild(edit);
            if (value.recoverable && !value.outlinePages?.some(page => page.status === 'needs_attention') && value.error?.code !== 'PPT_MASTER_OUTLINE_PROJECT_INVALID') {
                const resume = node('button', 'btn-secondary', '继续制作');
                resume.type = 'button';
                resume.addEventListener('click', () => retry(resume));
                actions.appendChild(resume);
            }
            panel.appendChild(actions);
        }
    }

    function mountPhaseTimingsAndWarnings(panel, value, node) {
        const timings = value?.phaseTimings;
        if (timings && typeof timings === 'object') {
            const labels = [
                ['preparingMs', '准备'],
                ['planModelMs', '清单规划'],
                ['authorModelMs', '自主制稿'],
                ['repairModelMs', '模型修页'],
                ['visualPlanMs', '视觉规划'],
                ['pageAuthoringMs', '制稿实际等待'],
                ['aiModelMs', '精排累计（含失败）'],
                ['svgCheckMs', '矢量检查'],
                ['finalCheckMs', '整稿检查'],
                ['exportMs', '导出'],
                ['packageCheckMs', '交付回读'],
                ['deliveryReviewMs', '终稿核验']
            ];
            const parts = labels
                .filter(([key]) => Number.isFinite(timings[key]) && timings[key] > 0)
                .map(([key, label]) => `${label} ${formatDuration(timings[key])}`);
            if (parts.length) {
                panel.appendChild(node('p', 'presentation-master-task-summary', '阶段耗时（并行阶段有重叠） ' + parts.join(' · ')));
            }
        }
        const warnings = Array.isArray(value?.qualityWarnings) ? value.qualityWarnings : [];
        if (warnings.length) {
            const box = node('details', 'presentation-master-review-panel presentation-master-quality-warnings');
            const summary = node('summary', 'presentation-master-quality-warnings-summary');
            const titleWrap = node('span', 'presentation-master-quality-warnings-title');
            titleWrap.append(
                node('span', '', '版式优化提示'),
                node('span', 'presentation-master-quality-warnings-count', `${warnings.length} 项`)
            );
            summary.append(
                titleWrap,
                node('span', 'presentation-master-quality-warnings-note', '不影响正式交付')
            );
            box.appendChild(summary);
            const list = node('div', 'presentation-master-quality-warnings-list');
            for (const item of warnings.slice(0, 12)) {
                list.appendChild(node('p', 'presentation-master-task-summary', item.message));
            }
            box.appendChild(list);
            panel.appendChild(box);
        }
    }

    window.Pivot.exposeModule('apps.presentations.masterUsage', {
        mountProductionSummary, mountPhaseTimingsAndWarnings,
        timingLabel, formatMetrics, formatModelError, preparationDiagnostic,
        observationStatus, contextLabel, citationDetailsOpen, mountCitationDetails, mountOutlineControls, mountHistory, mountTaskHeader
    });
})();
