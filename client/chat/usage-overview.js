/* 概览只展示使用变化，实时状态与故障处理由系统监控负责。 */
(function installUsageOverview(api) {
    const el = id => document.getElementById(`ops-${id}`);
    const labels = { tokens: 'Token 用量', sessions: '新增会话', messages: '消息数', active: '活跃用户' };
    const icons = {
        tokens: 'M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5 M12 12v10',
        sessions: 'M20 15a3 3 0 0 1-3 3H9l-6 4V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3z M8 10h7 M11.5 6.5v7',
        messages: 'M3 4h15v11H9l-6 4z M8 8h6 M8 11h3 M21 8v13l-5-3h-5',
        active: 'M15 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M3 21v-1a6 5 0 0 1 6-5h4a6 5 0 0 1 6 5v1'
    };
    const number = value => Number(value).toLocaleString('zh-CN');
    const display = (key, value) => key === 'tokens' ? formatTokenCount(value) : number(value);
    const node = (tag, text) => {
        const item = document.createElement(tag);
        if (text !== undefined) item.textContent = text;
        return item;
    };
    function shape(tag, attrs) {
        const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, value);
        return item;
    }

    function filters() {
        const days = el('days');
        const form = el('custom');
        const start = el('start');
        const end = el('end');
        const reload = () => api.legacy.loadOpsSummary({ force: true });
        days.onchange = () => {
            form.classList.toggle('hidden', days.value !== 'custom');
            if (days.value === 'custom') start.focus();
            else reload();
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

    function comparison(value, prior) {
        if (value === prior) return '持平';
        if (!prior) return `+${formatTokenCount(value)}`;
        const percent = Math.abs((value - prior) / prior * 100);
        return `${value > prior ? '↑' : '↓'} ${percent < 0.1 ? '<0.1' : percent.toFixed(1)}%`;
    }

    function metric(key, data) {
        const panel = node('section');
        panel.className = 'ops-panel ops-stat';
        const title = node('h4', labels[key]);
        const icon = shape('svg', { viewBox: '0 0 24 24', 'aria-hidden': true });
        icon.append(shape('path', { d: icons[key] }));
        title.prepend(icon);
        const value = node('strong', display(key, data.current[key]));
        value.title = number(data.current[key]);
        const delta = node('small', comparison(data.current[key], data.prior[key]));
        const previous = node('span', `上期 ${display(key, data.prior[key])}`);
        const values = data.daily.map(row => row[key]);
        const max = Math.max(1, ...values);
        const spark = shape('svg', { viewBox: '0 0 90 32', 'aria-hidden': true });
        if (values.length > 1) {
            const points = values.map((v, i) => `${i * 88 / (values.length - 1)},${30 - v / max * 27}`);
            spark.append(shape('polyline', { points: points.join(' ') }));
        }
        panel.append(title, value, spark, delta, previous);
        return panel;
    }

    function distribution({ models, current }) {
        const root = el('models');
        root.replaceChildren();
        if (!models.length) {
            root.append(node('p', '此时段暂无模型用量，可切换统计周期。'));
            return;
        }
        const ring = shape('svg', { viewBox: '0 0 120 120', 'aria-hidden': true });
        const list = node('ol');
        let offset = 0;
        for (const model of models) {
            const ratio = model.tokens / current.tokens * 100;
            ring.append(shape('circle', {
                cx: 60, cy: 60, r: 50, pathLength: 100,
                'stroke-dasharray': `${ratio} ${100 - ratio}`, 'stroke-dashoffset': -offset
            }));
            offset += ratio;
            const row = node('li');
            const name = node('span', model.name);
            name.title = model.name;
            const amount = node('strong', formatTokenCount(model.tokens));
            amount.title = number(model.tokens);
            const bar = node('progress');
            bar.max = current.tokens;
            bar.value = model.tokens;
            bar.setAttribute('aria-label', model.name);
            row.append(name, amount, node('span', ratio < 0.1 ? '<0.1%' : `${ratio.toFixed(1)}%`), bar);
            list.append(row);
        }
        const chart = node('div');
        chart.append(ring, node('strong', formatTokenCount(current.tokens)));
        root.append(chart, list);
    }

    function draw(data) {
        const key = el('metric').value;
        const label = key === 'active' && data.isPersonal ? '发言记录（1 表示当天有发言）' : labels[key];
        const rows = data.daily.map(row => ({ day: row.day, tokens: row[key] }));
        const peak = rows.reduce((best, row) => row.tokens > best.tokens ? row : best);
        el('peak').textContent = peak.tokens ? `单日峰值 ${display(key, peak.tokens)}  ·  ${peak.day}` : '此时段暂无记录';
        const chart = document.getElementById('usage-trend-chart');
        chart.setAttribute('aria-label', `${label}，${el('peak').textContent}`);
        renderTrendChart(chart.id, peak.tokens ? rows : []);
    }

    function totals(data) {
        const root = el('totals');
        root.replaceChildren();
        if (!data) {
            root.textContent = '累计数据加载失败，请刷新重试。';
            return;
        }
        const items = [
            ['会话', number(data.sessions)], ['消息', number(data.messages)],
            ['附件', number(data.attachments)], ['模型', number(data.models)], ['Token', formatTokenCount(data.tokens)]
        ];
        if (!data.isPersonal) {
            items.unshift(['启用账号 / 总数', `${number(data.activeUsers)} / ${number(data.users)}`]);
            items.push(['上传占用', api.formatBytes(data.uploadsSize)], ['今日审计', number(data.auditToday)]);
        }
        for (const [label, value] of items) {
            const item = node('div');
            item.append(node('dt', label), node('dd', value));
            root.append(item);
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
        if (!data?.daily?.length) {
            el('period').textContent = '周期数据加载失败，请检查日期范围并刷新重试。';
            return;
        }
        const { period, isPersonal } = data;
        const scope = isPersonal ? '个人' : '全平台';
        el('period').textContent = `${scope} · ${period.start} 至 ${period.end}（北京时间）· 对比此前 ${period.length} 天`;
        if (el('days').value !== 'custom' || !el('start').value) {
            el('start').value = period.start;
            el('end').value = period.end;
        }
        labels.active = isPersonal ? '发言天数' : '活跃用户';
        el('metric').querySelector('[value="active"]').textContent = isPersonal ? '是否发言' : '活跃用户';
        el('analytics').classList.remove('hidden');
        el('summary-grid').replaceChildren(...Object.keys(labels).map(key => metric(key, data)));
        el('summary-grid').lastChild.title = isPersonal ? '有发送消息的天数' : '周期内发送过消息的去重用户数';
        distribution(data);
        el('metric').onchange = () => draw(data);
        draw(data);
    }

    api.exposeModule('settings.overview', { filters, pending, render });
})(window.Pivot);
