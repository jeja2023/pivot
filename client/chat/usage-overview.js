/* 概览只展示使用变化与周期洞察，实时状态与故障处理由系统监控负责。 */
/* global formatTokenCount, renderTrendChart */
(function installUsageOverview(api) {
    const el = id => document.getElementById(`ops-${id}`);
    const labels = { tokens: 'Token 用量', sessions: '新增会话', messages: '消息数', active: '活跃用户' };
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
    const PRESET_DAYS = new Set(['1', '7', '30']);
    let restoredPeriodForAccount = null;

    function currentAccountKey() {
        return String(api.legacy?.currentUser?.id || 'anonymous');
    }

    function periodStorageKey() {
        return `pivot_ops_days:${currentAccountKey()}`;
    }

    function readSavedPeriod() {
        try {
            const value = localStorage.getItem(periodStorageKey());
            return PRESET_DAYS.has(value) ? value : null;
        } catch (_) {
            return null;
        }
    }

    function savePeriod(value) {
        if (!PRESET_DAYS.has(String(value))) return;
        try {
            localStorage.setItem(periodStorageKey(), String(value));
        } catch (_) { /* 存储不可用时仅在当前页面生效。 */ }
    }

    function switchPresetDays(value) {
        const days = el('days');
        const form = el('custom');
        if (!days || !PRESET_DAYS.has(String(value))) return;
        days.value = String(value);
        if (form) form.classList.add('hidden');
        savePeriod(value);
        api.legacy.loadOpsSummary({ force: true });
    }

    function renderSingleDayHint(containerId, isSingleDay, message) {
        const box = el(containerId);
        if (!box) return;
        box.replaceChildren();
        box.hidden = !isSingleDay;
        if (!isSingleDay) return;
        const text = node('span', message);
        const actions = node('span', undefined, 'ops-single-day-actions');
        for (const [value, label] of [['7', '近 7 天'], ['30', '近 30 天']]) {
            const btn = node('button', label, 'ops-single-day-btn');
            btn.type = 'button';
            btn.onclick = () => switchPresetDays(value);
            actions.append(btn);
        }
        box.append(text, actions);
    }
    const icons = {
        tokens: 'M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5 M12 12v10',
        sessions: 'M20 15a3 3 0 0 1-3 3H9l-6 4V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3z M8 10h7 M11.5 6.5v7',
        messages: 'M3 4h15v11H9l-6 4z M8 8h6 M8 11h3 M21 8v13l-5-3h-5',
        active: 'M15 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M3 21v-1a6 5 0 0 1 6-5h4a6 5 0 0 1 6 5v1'
    };
    const number = value => Number(value || 0).toLocaleString('zh-CN');
    const decimal = value => Number(value || 0).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
    const display = (key, value) => key === 'tokens' ? formatTokenCount(value) : number(value);
    const displayAvg = (key, value) => key === 'tokens' ? formatTokenCount(Math.round(value)) : decimal(value);
    const node = (tag, text, className) => {
        const item = document.createElement(tag);
        if (text !== undefined) item.textContent = text;
        if (className) item.className = className;
        return item;
    };
    function shape(tag, attrs) {
        const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, value);
        return item;
    }

    function dayOfWeek(dayStr) {
        const [year, month, day] = String(dayStr || '').split('-').map(Number);
        if (!year || !month || !day) return 0;
        return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    }

    function filters() {
        const days = el('days');
        const form = el('custom');
        const start = el('start');
        const end = el('end');
        const account = currentAccountKey();
        if (restoredPeriodForAccount !== account) {
            restoredPeriodForAccount = account;
            const saved = readSavedPeriod();
            if (saved && days) {
                days.value = saved;
                form?.classList.add('hidden');
            }
        }
        const reload = () => api.legacy.loadOpsSummary({ force: true });
        days.onchange = () => {
            form.classList.toggle('hidden', days.value !== 'custom');
            if (days.value === 'custom') start.focus();
            else {
                savePeriod(days.value);
                reload();
            }
        };
        form.onsubmit = event => {
            event.preventDefault();
            reload();
        };
        form.oninput = () => end.setCustomValidity('');
        el('monitor').onclick = () => api.legacy.switchTab('monitor');
        el('usage').onclick = () => api.legacy.switchTab('usage');
        if (days.value !== 'custom') return `days=${days.value}`;
        const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
        start.min = end.min = '2000-01-01';
        start.max = end.max = today;
        const length = (end.valueAsNumber - start.valueAsNumber) / 86400000 + 1;
        end.setCustomValidity(length < 1 || length > 90 ? '请选择先后有序且不超过 90 天的日期范围。' : '');
        if (!form.reportValidity()) return null;
        return new URLSearchParams({ start: start.value, end: end.value }).toString();
    }

    function comparisonMeta(value, prior) {
        if (value === prior) return { text: '持平', trend: 'flat' };
        if (!prior) return { text: `+${formatTokenCount(value)}`, trend: value > 0 ? 'up' : 'flat' };
        const percent = Math.abs((value - prior) / prior * 100);
        const trend = value > prior ? 'up' : 'down';
        return {
            text: `${trend === 'up' ? '↑' : '↓'} ${percent < 0.1 ? '<0.1' : percent.toFixed(1)}%`,
            trend
        };
    }

    function syncActiveCard(metricKey) {
        const grid = el('summary-grid');
        if (!grid) return;
        grid.querySelectorAll('.ops-stat').forEach(card => {
            const active = card.dataset.metric === metricKey;
            card.classList.toggle('is-active', active);
            card.setAttribute('aria-pressed', String(active));
        });
    }

    function metric(key, data, onSelect) {
        const panel = node('button', undefined, 'ops-panel ops-stat');
        panel.type = 'button';
        panel.dataset.metric = key;
        const title = node('h4', labels[key]);
        const icon = shape('svg', { viewBox: '0 0 24 24', 'aria-hidden': true });
        icon.append(shape('path', { d: icons[key] }));
        title.prepend(icon);

        const currentVal = data.current[key] || 0;
        const priorVal = data.prior[key] || 0;
        const value = node('strong', display(key, currentVal));
        value.title = number(currentVal);

        const cmp = comparisonMeta(currentVal, priorVal);
        const delta = node('small', cmp.text, 'ops-delta');
        delta.dataset.trend = cmp.trend;

        const subText = data.daily.length <= 1
            ? `对比昨日 ${display(key, priorVal)}`
            : `${key === 'active'
                ? (data.isPersonal
                    ? `覆盖率 ${data.daily.length ? Math.round(currentVal / data.daily.length * 100) : 0}%`
                    : `日均 ${decimal(data.daily.reduce((s, r) => s + r.active, 0) / Math.max(1, data.daily.length))} 人`)
                : `日均 ${displayAvg(key, currentVal / Math.max(1, data.daily.length))}`} · 上期 ${display(key, priorVal)}`;
        const sub = node('span', subText, 'ops-stat-sub');

        const values = data.daily.map(row => row[key]);
        const max = Math.max(1, ...values);
        const spark = shape('svg', { viewBox: '0 0 90 32', 'aria-hidden': true, class: 'ops-spark' });
        if (values.length > 1) {
            const coords = values.map((v, i) => `${(i * 88 / (values.length - 1)).toFixed(1)},${(30 - v / max * 26).toFixed(1)}`);
            spark.append(shape('polygon', { points: `0,31 ${coords.join(' ')} 88,31`, class: 'ops-spark-area' }));
            spark.append(shape('polyline', { points: coords.join(' ') }));
        }
        panel.addEventListener('click', () => onSelect(key));
        panel.append(title, value, spark, delta, sub);
        return panel;
    }

    function distribution({ models, current }) {
        const root = el('models');
        root.replaceChildren();
        if (!models.length) {
            root.append(node('p', '此时段暂无模型用量，可切换统计周期。', 'ops-empty-hint'));
            return;
        }
        const ring = shape('svg', { viewBox: '0 0 120 120', 'aria-hidden': true });
        const list = node('ol');
        let offset = 0;
        models.forEach((model, idx) => {
            const ratio = current.tokens > 0 ? model.tokens / current.tokens * 100 : 0;
            ring.append(shape('circle', {
                cx: 60, cy: 60, r: 49, pathLength: 100,
                'stroke-dasharray': `${ratio} ${Math.max(0, 100 - ratio)}`, 'stroke-dashoffset': -offset
            }));
            offset += ratio;
            const row = node('li');
            const nameWrap = node('span', undefined, 'ops-model-name');
            nameWrap.title = model.name;
            const rank = node('em', String(idx + 1), 'ops-model-rank');
            nameWrap.append(rank, document.createTextNode(model.name));
            const amount = node('strong', formatTokenCount(model.tokens));
            amount.title = number(model.tokens);
            const pct = node('span', ratio < 0.1 ? '<0.1%' : `${ratio.toFixed(1)}%`, 'ops-model-pct');
            const bar = node('progress');
            bar.max = Math.max(1, current.tokens);
            bar.value = model.tokens;
            bar.setAttribute('aria-label', model.name);
            row.append(nameWrap, amount, pct, bar);
            list.append(row);
        });
        const center = node('div', undefined, 'ops-ring-center');
        center.append(node('strong', formatTokenCount(current.tokens)), node('span', `${models.length} 类模型`));
        const chart = node('div', undefined, 'ops-ring-wrap');
        chart.append(ring, center);
        root.append(chart, list);
    }

    function renderEfficiency(data) {
        const root = el('efficiency-grid');
        if (!root) return;
        root.replaceChildren();
        const { current, prior, models, isPersonal, daily } = data;
        const safeDiv = (a, b) => (b > 0 ? a / b : 0);

        const msgsPerSession = safeDiv(current.messages, current.sessions);
        const priorMsgsPerSession = safeDiv(prior.messages, prior.sessions);
        const tokensPerMsg = safeDiv(current.tokens, current.messages);
        const priorTokensPerMsg = safeDiv(prior.tokens, prior.messages);
        const tokensPerActive = safeDiv(current.tokens, current.active);
        const priorTokensPerActive = safeDiv(prior.tokens, prior.active);

        const topModel = models[0];
        const topRatio = topModel && current.tokens > 0 ? (topModel.tokens / current.tokens * 100) : 0;
        const activeDays = daily.filter(row => row.tokens > 0 || row.messages > 0).length;

        const cards = [
            {
                label: '平均每会话消息',
                value: current.sessions ? `${decimal(msgsPerSession)} 条` : '—',
                note: current.sessions ? `对比上期 ${decimal(priorMsgsPerSession)} 条` : '周期内暂无新增会话',
                cmp: current.sessions && prior.sessions ? comparisonMeta(msgsPerSession, priorMsgsPerSession) : null
            },
            {
                label: '单条消息均耗',
                value: current.messages ? formatTokenCount(Math.round(tokensPerMsg)) : '—',
                note: current.messages ? `对比上期 ${formatTokenCount(Math.round(priorTokensPerMsg))} Token` : '周期内暂无消息记录',
                cmp: current.messages && prior.messages ? comparisonMeta(tokensPerMsg, priorTokensPerMsg) : null
            },
            {
                label: isPersonal ? '发言日均 Token' : '人均 Token 消耗',
                value: current.active ? formatTokenCount(Math.round(tokensPerActive)) : '—',
                note: isPersonal
                    ? `共 ${activeDays} / ${daily.length} 天有使用`
                    : `人均 ${decimal(safeDiv(current.messages, current.active))} 条消息`,
                cmp: current.active && prior.active ? comparisonMeta(tokensPerActive, priorTokensPerActive) : null
            },
            {
                label: '主力模型集中度',
                value: topModel ? `${topRatio < 0.1 ? '<0.1' : topRatio.toFixed(1)}%` : '—',
                note: topModel ? `Top 1：${topModel.name}` : '暂无模型消耗分布',
                cmp: null
            }
        ];

        for (const item of cards) {
            const card = node('div', undefined, 'ops-efficiency-card');
            const head = node('div', undefined, 'ops-efficiency-head');
            head.append(node('span', item.label, 'ops-efficiency-label'));
            if (item.cmp) {
                const badge = node('small', item.cmp.text, 'ops-delta');
                badge.dataset.trend = item.cmp.trend;
                head.append(badge);
            }
            const val = node('strong', item.value, 'ops-efficiency-value');
            const note = node('p', item.note, 'ops-efficiency-note');
            note.title = item.note;
            card.append(head, val, note);
            root.append(card);
        }
    }

    function renderWeekdayAndTopDays(data, key) {
        const barsRoot = el('weekday-bars');
        const topRoot = el('top-days');
        const unitLabel = el('weekday-unit');
        if (!barsRoot || !topRoot) return;
        barsRoot.replaceChildren();
        topRoot.replaceChildren();

        const metricLabel = key === 'active' && data.isPersonal ? '发言率' : `日均${labels[key]}`;
        if (unitLabel) unitLabel.textContent = metricLabel;

        const buckets = Array.from({ length: 7 }, () => ({ sum: 0, count: 0 }));
        for (const row of data.daily) {
            const idx = dayOfWeek(row.day);
            buckets[idx].sum += Number(row[key] || 0);
            buckets[idx].count += 1;
        }
        const series = weekdayOrder.map(idx => {
            const b = buckets[idx];
            const avg = b.count ? b.sum / b.count : 0;
            return { label: weekdays[idx], avg, count: b.count };
        });
        const maxAvg = Math.max(...series.map(item => item.avg), 0);

        for (const item of series) {
            const col = node('div', undefined, 'ops-weekday-col');
            if (maxAvg > 0 && item.avg === maxAvg) col.classList.add('is-peak');
            const pct = maxAvg > 0 ? Math.max(6, Math.round(item.avg / maxAvg * 100)) : 4;
            const valText = item.avg > 0
                ? (key === 'active' && data.isPersonal ? `${Math.round(item.avg * 100)}%` : displayAvg(key, item.avg))
                : '0';
            const valEl = node('span', valText, 'ops-weekday-val');
            const track = node('div', undefined, 'ops-weekday-track');
            const fill = node('div', undefined, 'ops-weekday-fill');
            fill.style.height = `${item.avg > 0 ? pct : 0}%`;
            track.append(fill);
            const lbl = node('span', item.label, 'ops-weekday-label');
            col.title = `${item.label}（样本 ${item.count} 天）：${metricLabel} ${valText}`;
            col.append(valEl, track, lbl);
            barsRoot.append(col);
        }

        const topDays = [...data.daily]
            .filter(row => row[key] > 0)
            .sort((a, b) => b[key] - a[key] || b.tokens - a.tokens)
            .slice(0, 3);
        const topTitle = node('div', undefined, 'ops-top-days-head');
        topTitle.append(node('span', `周期峰值日（按${labels[key]}）`));
        topRoot.append(topTitle);

        if (!topDays.length) {
            topRoot.append(node('p', '当前周期暂无活跃峰值记录。', 'ops-empty-hint'));
            return;
        }
        const list = node('ul', undefined, 'ops-top-days-list');
        topDays.forEach((row, idx) => {
            const li = node('li');
            const left = node('span', undefined, 'ops-top-day-date');
            left.append(node('em', String(idx + 1), 'ops-model-rank'), document.createTextNode(`${row.day} · ${weekdays[dayOfWeek(row.day)]}`));
            const right = node('span', undefined, 'ops-top-day-metrics');
            right.append(
                node('strong', `${formatTokenCount(row.tokens)} Token`),
                node('span', `${number(row.messages)} 消息 · ${number(row.sessions)} 会话`)
            );
            li.append(left, right);
            list.append(li);
        });
        topRoot.append(list);
    }

    function draw(data) {
        const key = el('metric').value;
        syncActiveCard(key);
        const label = key === 'active' && data.isPersonal ? '发言记录（1 表示当天有发言）' : labels[key];
        const rows = data.daily.map(row => ({ day: row.day, tokens: row[key] }));
        const peak = rows.reduce((best, row) => row.tokens > best.tokens ? row : best, rows[0] || { day: '', tokens: 0 });
        const latest = rows[rows.length - 1] || { day: '', tokens: 0 };
        const activeDays = rows.filter(row => row.tokens > 0).length;
        const total = key === 'active' ? data.current.active : rows.reduce((sum, row) => sum + row.tokens, 0);
        const avg = rows.reduce((sum, row) => sum + row.tokens, 0) / Math.max(1, rows.length);

        el('peak').textContent = peak.tokens ? `单日峰值 ${display(key, peak.tokens)} · ${peak.day}` : '此时段暂无记录';

        const statsStrip = el('trend-stats');
        if (statsStrip) {
            statsStrip.replaceChildren();
            const items = [
                ['周期合计', display(key, total)],
                [key === 'active' && data.isPersonal ? '活跃占比' : '周期日均', key === 'active' && data.isPersonal ? `${Math.round(activeDays / Math.max(1, rows.length) * 100)}%` : displayAvg(key, avg)],
                [`最新 (${latest.day.slice(5) || '—'})`, display(key, latest.tokens)],
                ['有记录天数', `${activeDays} / ${rows.length} 天`]
            ];
            for (const [k, v] of items) {
                const pill = node('div', undefined, 'ops-trend-stat');
                pill.append(node('span', k), node('strong', v));
                statsStrip.append(pill);
            }
        }

        const chart = document.getElementById('usage-trend-chart');
        chart.setAttribute('aria-label', `${label}，${el('peak').textContent}`);
        renderTrendChart(chart.id, peak.tokens ? rows : []);
        renderWeekdayAndTopDays(data, key);
    }

    function totals(data) {
        const root = el('totals');
        root.replaceChildren();
        if (!data) {
            root.textContent = '累计数据加载失败，请刷新重试。';
            return;
        }
        const items = [
            { label: '累计会话', value: number(data.sessions), note: '历史全部对话会话' },
            { label: '累计消息', value: number(data.messages), note: '用户与助手消息总计' },
            { label: '累计附件', value: number(data.attachments), note: '已上传解析文档与图片' },
            { label: '已配模型', value: number(data.models), note: '可用模型端点配置' },
            { label: '累计 Token', value: formatTokenCount(data.tokens), title: number(data.tokens), note: '平台历史总消耗' }
        ];
        if (!data.isPersonal) {
            const rate = data.users > 0 ? Math.round(data.activeUsers / data.users * 100) : 0;
            items.unshift({
                label: '启用账号 / 总数',
                value: `${number(data.activeUsers)} / ${number(data.users)}`,
                note: `启用率 ${rate}%`
            });
            items.push(
                { label: '上传占用', value: api.formatBytes(data.uploadsSize), note: '附件与资料磁盘占用' },
                { label: '今日审计', value: number(data.auditToday), note: '北京时间当日操作记录' }
            );
        }
        for (const item of items) {
            const box = node('div', undefined, 'ops-total-item');
            box.title = item.note;
            const dd = node('dd', item.value);
            if (item.title) dd.title = item.title;
            box.append(node('dt', item.label), dd);
            root.append(box);
        }
    }

    function pending() {
        el('period').textContent = '正在加载数据概览…';
        el('analytics').classList.add('hidden');
        el('totals').replaceChildren();
        el('metric').onchange = null;
    }

    function render(summary, data) {
        totals(summary);
        const scopeBadge = el('scope-badge');
        if (!data?.daily?.length) {
            if (scopeBadge) scopeBadge.hidden = true;
            el('period').textContent = '周期数据加载失败，请检查日期范围并刷新重试。';
            return;
        }
        const { period, isPersonal } = data;
        const scope = isPersonal ? '个人范围' : '全平台';
        if (scopeBadge) {
            scopeBadge.hidden = false;
            scopeBadge.textContent = scope;
        }
        el('period').textContent = period.length === 1
            ? `${period.start}（北京时间）· 对比昨日`
            : `${period.start} 至 ${period.end}（北京时间）· 对比此前 ${period.length} 天`;
        if (el('days').value !== 'custom' || !el('start').value) {
            el('start').value = period.start;
            el('end').value = period.end;
        }
        labels.active = isPersonal ? '发言天数' : '活跃用户';
        el('metric').querySelector('[value="active"]').textContent = isPersonal ? '是否发言' : '活跃用户';
        el('analytics').classList.remove('hidden');

        const selectMetric = key => {
            el('metric').value = key;
            draw(data);
        };
        el('summary-grid').replaceChildren(...Object.keys(labels).map(key => metric(key, data, selectMetric)));
        el('summary-grid').lastChild.title = isPersonal ? '有发送消息的天数' : '周期内发送过消息的去重用户数';
        distribution(data);
        renderEfficiency(data);
        const isSingleDay = period.length === 1;
        renderSingleDayHint('trend-single-day-hint', isSingleDay, '当前为单日数据，切换更长周期可查看趋势变化：');
        renderSingleDayHint('weekday-single-day-hint', isSingleDay, '当前为单日数据，切换更长周期可查看完整星期分布与峰值日：');
        el('metric').onchange = () => draw(data);
        draw(data);
    }

    api.exposeModule('settings.overview', { filters, pending, render });
})(window.Pivot);
