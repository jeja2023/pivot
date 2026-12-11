/* 知识库评测界面。 */
(() => {
    function createEvaluationTab({ fetchKnowledge, escapeHtml, accountKey, isActive }) {
        let evaluationRefreshTimer = null;
        let stopped = false;
        const productState = { evaluationCases: [], evaluationRuns: [], answerMetrics: null };
        const deletingCases = new Set();
        function percentage(value) {
            return Number.isFinite(value) ? `${Math.round(value * 100)}%` : '—';
        }

        const EVALUATION_STATUS_LABELS = Object.freeze({
            queued: '等待执行',
            running: '评测中',
            retry_wait: '等待重试',
            completed: '已完成',
            failed: '执行失败',
            cancelled: '已取消'
        });

        const EVALUATION_METRIC_LABELS = Object.freeze({
            recallAt1: { label: '前 1 条召回率', format: 'percentage' },
            recallAt3: { label: '前 3 条召回率', format: 'percentage' },
            recallAt5: { label: '前 5 条召回率', format: 'percentage' },
            precisionAt1: { label: '前 1 条准确率', format: 'percentage' },
            precisionAt3: { label: '前 3 条准确率', format: 'percentage' },
            precisionAt5: { label: '前 5 条准确率', format: 'percentage' },
            mrr: { label: '平均倒数排名', format: 'score' },
            ndcgAt5: { label: '前 5 条排序质量', format: 'score' },
            citationPrecision: { label: '引用准确率', format: 'percentage' },
            citationRecall: { label: '引用召回率', format: 'percentage' },
            citationF1: { label: '引用综合得分', format: 'score' },
            answerPointCoverage: { label: '答案要点文字覆盖率', format: 'percentage' },
            abstentionAccuracy: { label: '回答拒答准确率', format: 'percentage' },
            retrievalAbstentionAccuracy: { label: '无答案样本无命中率', format: 'percentage' },
            factSupportRate: { label: '事实支持率', format: 'percentage' },
            groundingAcceptanceRate: { label: '依据核验通过率', format: 'percentage' }
        });

        function evaluationStatusLabel(status) {
            return EVALUATION_STATUS_LABELS[String(status || '').toLowerCase()] || '状态未知';
        }

        function evaluationMetricValue(metricKey, value) {
            const meta = EVALUATION_METRIC_LABELS[metricKey] || { format: 'score' };
            if (!Number.isFinite(value)) return '—';
            return meta.format === 'percentage' ? percentage(value) : Number(value).toFixed(3);
        }

        function evaluationMetricText(metricKey, value) {
            const meta = EVALUATION_METRIC_LABELS[metricKey] || { label: '评测指标' };
            return `${meta.label} ${evaluationMetricValue(metricKey, value)}`;
        }

        function evaluationMetricDeltaText(metricKey, value) {
            const meta = EVALUATION_METRIC_LABELS[metricKey] || { label: '评测指标', format: 'score' };
            if (!Number.isFinite(Number(value))) return '';
            const number = Number(value);
            const sign = number > 0 ? '+' : '';
            const delta = meta.format === 'percentage'
                ? `${sign}${(number * 100).toFixed(1)} 个百分点`
                : `${sign}${number.toFixed(3)}`;
            return `${meta.label}：${delta}`;
        }

        function renderEvaluation() {
            const summary = document.getElementById('knowledge-product-evaluation-summary');
            const casesTarget = document.getElementById('knowledge-product-evaluation-cases');
            const runsTarget = document.getElementById('knowledge-product-evaluation-runs');
            const latest = productState.evaluationRuns[0];
            if (summary) {
                const metrics = latest?.summary || {};
                const evaluationSummary = latest ? `
                    <div class="knowledge-search-summary"><strong>${escapeHtml(latest.name || '最近评测')}</strong> · ${escapeHtml(evaluationStatusLabel(latest.status))}
                    · ${escapeHtml(evaluationMetricText('recallAt3', metrics.recallAt3))} · ${escapeHtml(evaluationMetricText('mrr', metrics.mrr))}
                    · ${escapeHtml(evaluationMetricText('ndcgAt5', metrics.ndcgAt5))}
                    ${metrics.metricVersion === 2 ? `· ${escapeHtml(evaluationMetricText('abstentionAccuracy', metrics.abstentionAccuracy))}（${Number(metrics.sampleCounts?.answerAbstention || 0)} 项） · ${escapeHtml(evaluationMetricText('retrievalAbstentionAccuracy', metrics.retrievalAbstentionAccuracy))} · ${escapeHtml(evaluationMetricText('factSupportRate', metrics.factSupportRate))}（${Number(metrics.sampleCounts?.factSupport || 0)} 项）` : metrics.cases ? '· 旧版评测口径' : ''}</div>` : '<div class="knowledge-product-empty">尚未运行评测。先建立一组有标准答案的业务问题。</div>';
                const live = productState.answerMetrics;
                const liveMetrics = live ? [
                    ['问答次数', `${Number(live.total || 0)} 次`],
                    ['依据核验通过率', percentage(live.acceptanceRate)],
                    ['平均候选数', Number(live.averageCandidates || 0).toFixed(1)],
                    ['平均依据数', Number(live.averageSources || 0).toFixed(1)]
                ] : [];
                const liveSummary = live ? `
                    <section class="knowledge-evaluation-section" aria-labelledby="knowledge-evaluation-live-title">
                        <h4 id="knowledge-evaluation-live-title">近 ${Number(live.days || 30)} 天线上问答</h4>
                        <dl class="knowledge-metrics-grid">${liveMetrics.map(([label, value]) => `
                            <div><dt>${label}</dt><dd>${value}</dd></div>`).join('')}
                        </dl>
                    </section>` : '';
                PivotSafeHtml.setHtml(summary, `${liveSummary}${evaluationSummary}`);
            }
            if (casesTarget) {
                PivotSafeHtml.setHtml(casesTarget, productState.evaluationCases.length ? productState.evaluationCases.map(item => `
                    <article class="knowledge-product-row"><div><strong>${escapeHtml(item.name || '未命名问题')}</strong><span>${escapeHtml(item.query || '')} · ${item.expectedNoAnswer === true ? '预期无答案' : item.expectedNoAnswer === false ? '预期有答案' : '答案标签待补充'} · 预期文档 ${Number(item.expectedDocumentIds?.length || 0)} · 预期片段 ${Number(item.expectedChunkIds?.length || 0)}</span></div><div class="knowledge-product-row-actions"><button type="button" class="btn-secondary" data-knowledge-label-eval-case="${item.id}">标注</button><button type="button" class="btn-danger-outline" data-knowledge-delete-eval-case="${item.id}">删除</button></div></article>`).join('') : '<div class="knowledge-product-empty">暂无黄金问题集。</div>');
            }
            if (runsTarget) {
                PivotSafeHtml.setHtml(runsTarget, productState.evaluationRuns.length ? productState.evaluationRuns.map(item => `
                    <article class="knowledge-product-row"><div><strong>${escapeHtml(item.name || '知识库评测')}</strong><span>${escapeHtml(evaluationStatusLabel(item.status))} · ${escapeHtml(evaluationMetricText('recallAt3', item.summary?.recallAt3))} · ${escapeHtml(evaluationMetricText('mrr', item.summary?.mrr))} · ${escapeHtml(evaluationMetricText('citationF1', item.summary?.citationF1))} · ${escapeHtml(item.completedAt || item.createdAt || '')}${item.errorMessage ? ` · ${escapeHtml(item.errorMessage)}` : ''}</span></div><div class="knowledge-product-row-actions"><button type="button" class="btn-secondary" data-knowledge-eval-run="${item.id}">详情</button>${productState.evaluationRuns.length > 1 ? `<button type="button" class="btn-secondary" data-knowledge-eval-compare="${item.id}">与上一轮比较</button>` : ''}</div></article>`).join('') : '');
            }
        }

        async function loadEvaluation() {
            stopped = false;
            window.clearTimeout(evaluationRefreshTimer);
            const account = accountKey();
            const [cases, runs, answerMetrics] = await Promise.all([
                fetchKnowledge('/knowledge/evaluations/cases?limit=200'),
                fetchKnowledge('/knowledge/evaluations/runs?limit=50'),
                fetchKnowledge('/knowledge/answers/metrics?days=30').catch(() => ({ metrics: null }))
            ]);
            if (stopped || accountKey() !== account) return;
            productState.evaluationCases = cases.data || [];
            productState.evaluationRuns = runs.data || [];
            productState.answerMetrics = answerMetrics.metrics || null;
            renderEvaluation();
            if (isActive() && productState.evaluationRuns.some(item => ['queued', 'running', 'retry_wait'].includes(item.status))) {
                evaluationRefreshTimer = window.setTimeout(() => { void loadEvaluation().catch(error => showToast(error.message || '刷新评测记录失败', 'error')); }, 3000);
            }
        }

        async function createEvaluationCase() {
            const name = await window.Pivot.legacy.showInputPrompt?.({ title: '新建黄金问题', message: '输入测试用例名称', placeholder: '例如：采购审批材料' });
            if (name === null || !String(name).trim()) return;
            const query = await window.Pivot.legacy.showInputPrompt?.({ title: '新建黄金问题', message: '输入业务测试问题', placeholder: '例如：采购审批需要哪些材料？' });
            if (query === null || !String(query).trim()) return;
            const label = await promptEvaluationLabel(null);
            if (label === undefined) return;
            const chunks = label === true ? '' : await window.Pivot.legacy.showInputPrompt?.({ title: '新建黄金问题', message: '预期片段编号（可选，逗号分隔）', placeholder: '例如：101,102', required: false });
            if (chunks === null) return;
            const expectedChunkIds = String(chunks).split(/[,，\s]+/).map(Number).filter(value => Number.isSafeInteger(value) && value > 0);
            await fetchKnowledge('/knowledge/evaluations/cases', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, query, expectedChunkIds, expectedNoAnswer: label })
            });
            showToast('黄金问题已创建。');
            await loadEvaluation();
        }

        async function promptEvaluationLabel(value) {
            const label = await window.Pivot.legacy.showInputPrompt?.({ title: '标注预期答案', message: '填写「有答案」或「无答案」（留空表示未标注）',
                placeholder: '留空表示未标注', value: value === true ? '无答案' : value === false ? '有答案' : '', required: false });
            if (label === null) return undefined;
            if (label === '有答案') return false;
            if (label === '无答案') return true;
            if (!label) return null;
            showToast('请输入「有答案」或「无答案」，也可以留空。', 'error');
            return undefined;
        }

        async function labelEvaluationCase(caseId) {
            const item = productState.evaluationCases.find(row => String(row.id) === String(caseId));
            if (!item) return;
            const value = await promptEvaluationLabel(item.expectedNoAnswer);
            if (value === undefined) return;
            await fetchKnowledge(`/knowledge/evaluations/cases/${encodeURIComponent(caseId)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ expectedNoAnswer: value, ...(value === true ? { expectedChunkIds: [], expectedDocumentIds: [], expectedCitationKeys: [], expectedAnswerPoints: [] } : {}) }) });
            await loadEvaluation();
        }

        async function runEvaluation() {
            const modelId = await window.Pivot.legacy.showInputPrompt?.({ title: '运行知识库评测', message: '回答评测模型编号（可选，留空只评测检索与引用）', placeholder: '留空时只评测检索与引用', required: false });
            if (modelId === null) return;
            const data = await fetchKnowledge('/knowledge/evaluations/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '知识库检索评测', ...(modelId ? { modelId } : {}) }) });
            showToast(`评测已入队：#${data.run?.id || '-'}`);
            await loadEvaluation();
        }

        async function showEvaluationRun(id) {
            const data = await fetchKnowledge(`/knowledge/evaluations/runs/${encodeURIComponent(id)}`);
            const run = data.run || {};
            const copy = (run.results || []).map(item => `${item.name} · ${evaluationStatusLabel(item.status)} · ${evaluationMetricText('recallAt3', item.metrics?.recallAt3)} · ${evaluationMetricText('mrr', item.metrics?.mrr)}${item.errorMessage ? ` · ${item.errorMessage}` : ''}`).join('\n') || '暂无明细';
            await window.Pivot.legacy.showAlert?.(run.name || '评测详情', copy);
        }

        async function compareEvaluationRun(candidateRunId) {
            const candidateIndex = productState.evaluationRuns.findIndex(item => Number(item.id) === Number(candidateRunId));
            const base = productState.evaluationRuns[candidateIndex + 1]
                || productState.evaluationRuns.find(item => Number(item.id) !== Number(candidateRunId));
            if (!base) return;
            const data = await fetchKnowledge(`/knowledge/evaluations/compare?baseRunId=${encodeURIComponent(base.id)}&candidateRunId=${encodeURIComponent(candidateRunId)}`);
            const compare = data.comparison || {};
            const delta = Object.entries(compare.delta || {}).filter(([, value]) => value !== null).map(([key, value]) => evaluationMetricDeltaText(key, value)).filter(Boolean).join('\n') || '没有可比较指标';
            const regressions = (compare.regressions || []).map(item => `${item.name}：前 3 条召回率 ${percentage(item.before)} → ${percentage(item.after)}`).join('\n');
            await window.Pivot.legacy.showAlert?.('评测比较', `相同标注且完成的用例 ${Number(compare.comparableCaseCount || 0)} 个\n${delta}${regressions ? `\n\n回归用例：\n${regressions}` : ''}`);
        }

        async function showKnowledgeGaps() {
            const data = await fetchKnowledge('/knowledge/gaps?limit=30');
            const report = data.report || {};
            const missed = (report.missedCases || []).map(item => `未命中：${item.name}\n${item.query}`).join('\n\n');
            const feedback = (report.negativeFeedback || []).map(item => `负反馈：${item.doc_name || '-'} · ${item.query} (${item.count})`).join('\n');
            await window.Pivot.legacy.showAlert?.('知识缺口', `${missed || '暂无评测未命中问题'}${feedback ? `\n\n${feedback}` : ''}`);
        }

        async function deleteEvaluationCase(button) {
            const caseId = button.dataset.knowledgeDeleteEvalCase;
            const account = accountKey();
            const key = `${account}:${caseId}`;
            if (deletingCases.has(key)) return;
            deletingCases.add(key);
            button.disabled = true;
            try {
                const confirmed = await window.Pivot.legacy.showConfirm?.('删除评测用例', '删除后不会用于后续评测，已完成的评测记录仍可查看。确定删除吗？');
                if (!confirmed || accountKey() !== account || !isActive()) return;
                await fetchKnowledge(`/knowledge/evaluations/cases/${encodeURIComponent(caseId)}`, { method: 'DELETE' });
                if (isActive() && accountKey() === account) await loadEvaluation();
            } finally {
                deletingCases.delete(key);
                if (button.isConnected) button.disabled = false;
            }
        }

        function handleClick(event) {
            const runAction = action => { void action(); return true; };
            if (event.target.closest('#knowledge-product-new-eval-case')) return runAction(() => createEvaluationCase().catch(error => showToast(error.message || '创建评测用例失败', 'error')));
            if (event.target.closest('#knowledge-product-run-evaluation')) return runAction(() => runEvaluation().catch(error => showToast(error.message || '启动评测失败', 'error')));
            const deleteCase = event.target.closest('[data-knowledge-delete-eval-case]');
            const labelCase = event.target.closest('[data-knowledge-label-eval-case]');
            if (labelCase) return runAction(() => labelEvaluationCase(labelCase.dataset.knowledgeLabelEvalCase).catch(error => showToast(error.message || '保存标注失败', 'error')));
            if (deleteCase) return runAction(() => deleteEvaluationCase(deleteCase).catch(error => showToast(error.message || '删除评测用例失败', 'error')));
            const evaluationRun = event.target.closest('[data-knowledge-eval-run]');
            if (evaluationRun) return runAction(() => showEvaluationRun(evaluationRun.dataset.knowledgeEvalRun).catch(error => showToast(error.message || '加载评测详情失败', 'error')));
            const evaluationCompare = event.target.closest('[data-knowledge-eval-compare]');
            if (evaluationCompare) return runAction(() => compareEvaluationRun(evaluationCompare.dataset.knowledgeEvalCompare).catch(error => showToast(error.message || '比较评测失败', 'error')));
            if (event.target.closest('#knowledge-product-eval-gaps')) return runAction(() => showKnowledgeGaps().catch(error => showToast(error.message || '加载知识缺口失败', 'error')));
            return false;
        }

        function stop() {
            stopped = true;
            window.clearTimeout(evaluationRefreshTimer);
        }

        return { loadEvaluation, handleClick, stop };
    }

    const SOURCE_CONFIG_TEMPLATES = {
        webdav: {
            template: JSON.stringify({ url: 'https://example.invalid/documents/', credentialRef: 'WEBDAV_TOKEN', maxFiles: 100, recursive: false, maxDepth: 3, syncDeletes: false }, null, 2),
            tip: '可启用受限子目录遍历和删除同步保护；不继承源端 ACL。凭据引用须为 Bearer 令牌。'
        },
        local_dir: {
            template: JSON.stringify({ rootPath: 'D:/knowledge', recursive: true }, null, 2),
            tip: '目录需在系统配置的白名单根目录范围内。'
        },
        lan_http: {
            template: JSON.stringify({ url: 'http://192.168.1.100/policies/', crawl: { pathPrefix: '/policies/', selector: 'main', waitForSelector: 'main article', maxPages: 10 } }, null, 2),
            tip: '动态网页可配置抓取引流规则；凭据仅引用凭据库，不粘贴密钥。'
        },
        database: {
            template: JSON.stringify({ connectionId: 'db-conn-1', queryTemplateId: 1 }, null, 2),
            tip: '需引用已配置的安全只读数据库连接与查询模板。'
        },
        internal_api: {
            template: JSON.stringify({ url: 'http://internal-service/api/docs', manifestPath: '', credentialRef: '', credentialHeader: 'Authorization', credentialPrefix: 'Bearer', syncDeletes: false }, null, 2),
            tip: '配置内网文档清单接口地址，凭据请填写凭据库引用名，不要粘贴明文密钥。'
        }
    };

    function sourceKindLabel(kind) {
        return ({
            local_dir: '局域网目录', lan_http: '内网 HTTP', database: '只读数据库',
            internal_api: '内部系统接口', webdav: '网络共享只读目录', wiki_markdown: '外部 Markdown 文档库',
            upload: '本地上传', manual: '知识文章'
        })[kind] || kind || '-';
    }

    function sourceStatusLabel(source) {
        if (source.syncStatus === 'queued') return '同步排队中';
        if (source.syncStatus === 'running') return '正在同步';
        const kind = sourceKindLabel(source.kind);
        const statusMap = { active: '运行中', paused: '已暂停', error: '异常' };
        const status = statusMap[source.status] || source.status || '-';
        const syncMode = source.syncMode === 'scheduled' ? '定时' : '手动';
        const base = `${kind} · ${syncMode} · ${status}`;
        return source.lastSyncAt ? `${base} · 最近同步 ${window.Pivot.legacy.formatRagDateToCN?.(source.lastSyncAt) || source.lastSyncAt}` : base;
    }

    window.Pivot.exposeModule('knowledge.evaluation', { createEvaluationTab });
    window.Pivot.exposeModule('knowledge.productSources', { SOURCE_CONFIG_TEMPLATES, sourceKindLabel, sourceStatusLabel });
})();
