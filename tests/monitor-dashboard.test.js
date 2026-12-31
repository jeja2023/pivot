/* global window */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium, expect } = require('@playwright/test');
const source = fs.readFileSync(path.join(__dirname, '../client/chat/monitor-dashboard.js'), 'utf8');

function fixture() {
    const elements = new Map();
    const modules = {};
    const context = {
        escapeHtml: value => String(value).replace(/</g, '&lt;'),
        formatMetricNumber: value => String(value), formatTokenCount: value => String(value || 0), formatDuration: value => `${value}秒`,
        document: {
            getElementById(id) {
                if (!elements.has(id)) {
                    elements.set(id, {});
                }
                return elements.get(id);
            }
        },
        PivotSafeHtml: { setHtml: (element, html) => { element.html = html; } },
        window: { Pivot: { legacy: {}, exposeModule: (name, api) => { modules[name] = api; } } }
    };
    vm.runInNewContext(source, context);
    return { api: modules['settings.monitorDashboard'], elements, document: context.document };
}

test('空 HTTP 样本和不可用运行探针不会显示成正常的零延迟或零等待', () => {
    const { api, elements } = fixture();
    api.render({ http: { requests: 0 }, runtime: { pgPool: { available: false }, eventLoop: { supported: true, sampled: false } } });
    const summary = elements.get('monitor-summary-grid').html;
    assert.match(summary, /HTTP P95<\/span><strong>暂无数据/);
    assert.match(summary, /HTTP 5xx 错误率<\/span><strong>暂无数据/);
    assert.match(elements.get('monitor-runtime-pressure').html, /事件循环 P99<\/span><strong>暂无数据/);
    assert.match(elements.get('monitor-runtime-pressure').html, /等待数据库连接<\/span><strong>暂无数据/);
    assert.match(elements.get('monitor-task-queue').html, /暂不可用/);
    assert.match(elements.get('monitor-routing-quality').html, /路由平均耗时<\/span><strong>暂无数据/);
});

test('系统资源的磁盘与进程指标按卡片宽度从双列切换到单列', { timeout: 60000 }, async () => {
    const client = path.resolve(__dirname, '../client');
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
        const template = fs.readFileSync(path.join(client, 'chat/partials/settings/monitor.html'), 'utf8');
        await page.setContent(`<style>.hidden{display:none!important}</style><main class="settings-workspace-view">${template}</main>`);
        for (const style of ['common/styles/theme.css', 'chat/styles/stats-monitor/stats-monitor-common.css', 'chat/styles/stats-monitor/stats-system-monitor.css']) {
            await page.addStyleTag({ path: path.join(client, style) });
        }
        await page.evaluate(() => {
            const document = window.document;
            document.getElementById('tab-content-monitor').classList.remove('hidden');
            window.isAdminUser = () => true;
            window.API_BASE = '/api';
            window.formatDateToCN = () => '';
            window.formatTokenCount = String;
            window.showToast = () => {};
            window.monitorSummaryFixture = {
                system: { disk: { total: 1024 ** 3, used: 0.8 * 1024 ** 3, free: 0.2 * 1024 ** 3 } },
                process: { cpuSeconds: { user: 12345.6, system: 789.1 }, memory: { rss: 248.8 * 1024 ** 2 } },
                http: {}, chatRouting: { rows: [{ request_count: 2, total_route_duration_ms: 12 }] }
            };
            window.apiFetch = async () => ({ ok: true, json: async () => window.monitorSummaryFixture });
        });
        for (const script of ['chat/pivot-core.js', 'common/vendor/purify.min.js', 'chat/safe-html.js', 'chat/monitor-dashboard.js', 'chat/stats-monitor-utils.js', 'chat/stats-monitor.js']) {
            await page.addScriptTag({ path: path.join(client, script) });
        }
        await page.evaluate(async () => {
            window.escapeHtml = window.Pivot.html.escapeHtml;
            await window.Pivot.moduleApi('settings.monitor').loadMonitorSummary({ propagateErrors: true });
        });

        const routing = page.locator('#monitor-services-panel #monitor-routing-quality');
        await expect(routing).toContainText('路由平均耗时');
        const gpuPanel = page.locator('#monitor-gpu-list');
        await expect(gpuPanel).toContainText('排队缓冲');
        await expect(gpuPanel).not.toContainText('AI 并发');
        await expect(page.locator('#monitor-summary-grid')).toContainText('AI 并发');
        await expect(page.locator('#monitor-quality-tab, #decision-review-feedback-panel, #monitor-failure-modal')).toHaveCount(0);
        const disk = page.locator('#monitor-resource-list .monitor-row').filter({ hasText: '硬盘空间' });
        const process = page.locator('#monitor-resource-list .monitor-row').filter({ hasText: 'CPU 累计耗时' });
        await expect(process).toContainText('进程常驻内存');
        await expect(process).toContainText('248.8 MB');
        await expect(disk.locator('.monitor-meter-fill')).toHaveAttribute('data-meter-rate', '80');

        const positions = row => row.locator(':scope > div').evaluateAll(cells => cells.map(cell => ({ x: cell.offsetLeft, y: cell.offsetTop })));
        for (const row of [disk, process]) {
            const [left, right] = await positions(row);
            assert.equal(left.y, right.y);
            assert.ok(right.x > left.x);
        }

        for (const width of [950, 390]) {
            await page.setViewportSize({ width, height: 900 });
            await expect(routing).toBeVisible();
            assert.ok(await routing.evaluate(element => element.scrollWidth <= element.clientWidth));
            for (const row of [disk, process]) {
                const [first, second] = await positions(row);
                assert.equal(first.x, second.x);
                assert.ok(second.y > first.y);
                assert.ok(await row.evaluate(element => element.scrollWidth <= element.clientWidth));
            }
        }

        await page.evaluate(async () => {
            window.monitorSummaryFixture.system.disk = {};
            await window.Pivot.moduleApi('settings.monitor').loadMonitorSummary({ propagateErrors: true });
        });
        await expect(disk.locator('.monitor-meter-track')).toHaveCount(0);
        await expect(disk.getByText('暂无数据')).toHaveCount(2);
    } finally {
        await browser.close();
    }
});

test('HTTP 延迟超出直方图范围与明确故障保留可见状态', () => {
    const { api, elements } = fixture();
    api.render({ health: { status: 'error' }, http: { requests: 4, p95LatencyMs: 0 }, observability: { openByType: [{ count: 2 }, { count: 3 }] } });
    const summary = elements.get('monitor-summary-grid').html;
    assert.match(summary, /monitor-card is-critical/);
    assert.match(summary, /HTTP P95<\/span><strong>> 10 s/);
    assert.match(summary, /未恢复告警<\/span><strong>5/);
});

test('服务与资源展示路由聚合指标，未取得数据时不能报告零错误', () => {
    const { api, elements } = fixture();
    api.render({ chatRouting: { rows: [{ request_count: 2, error_count: 1, total_route_duration_ms: 12 }] } });
    const routing = elements.get('monitor-routing-quality');
    assert.match(routing.html, /路由平均耗时<\/span><strong>6/);
    assert.match(routing.html, /路由错误<\/span><strong>1/);
    api.render({});
    assert.match(routing.html, /路由错误<\/span><strong>暂无数据/);
    api.render({ chatRouting: { rows: [] } });
    assert.match(routing.html, /路由错误<\/span><strong>0/);
});

test('顶部 AI 并发概览卡随饱和、排队与熔断状态切换提示级别', () => {
    const { api, elements } = fixture();
    api.render({ concurrency: { active: 0, effectiveMax: 2, queued: 0 }, gpu: { status: 'ok' } });
    assert.match(elements.get('monitor-summary-grid').html, /class="monitor-card"><span>AI 并发<\/span><strong>0 \/ 2<\/strong>/);

    api.render({ concurrency: { active: 2, effectiveMax: 2, queued: 0 }, gpu: { status: 'ok' } });
    assert.match(elements.get('monitor-summary-grid').html, /class="monitor-card is-warning"><span>AI 并发<\/span><strong>2 \/ 2<\/strong>/);

    api.render({ concurrency: { active: 0, effectiveMax: 2, queued: 1 }, gpu: { status: 'ok' } });
    assert.match(elements.get('monitor-summary-grid').html, /class="monitor-card is-warning"><span>AI 并发<\/span><strong>0 \/ 2<\/strong>/);

    api.render({ concurrency: { active: 1, effectiveMax: 1, queued: 0 }, gpu: { status: 'error' } });
    assert.match(elements.get('monitor-summary-grid').html, /class="monitor-card is-critical"><span>AI 并发<\/span><strong>1 \/ 1<\/strong>/);
});

test('GPU 与并发保护面板不再重复渲染 AI 并发条目，仅保留排队缓冲与保护阈值', async () => {
    const elements = new Map();
    const modules = {};
    const makeElement = id => ({
        id,
        html: '',
        style: {},
        querySelectorAll: () => [],
        classList: { toggle() {}, add() {}, remove() {} }
    });
    const context = {
        API_BASE: '/api',
        isAdminUser: () => true,
        authHeaders: () => ({}),
        apiFetch: async () => ({
            ok: true,
            json: async () => ({
                http: {},
                concurrency: { active: 1, effectiveMax: 1, configuredMax: 2, queued: 3, maxQueue: 20, queueTimeoutMs: 900000 },
                gpu: { available: false, status: 'ok', throttled: true, thresholds: { safe: 0.85, critical: 0.95, reject: 0.98 }, intervalMs: 15000 }
            })
        }),
        renderMonitorEndpointLists() {},
        describeMonitorRoute: route => String(route || ''),
        escapeHtml: value => String(value),
        formatMetricNumber: value => String(value),
        formatBytes: value => `${value} B`,
        formatDuration: value => `${value} 秒`,
        formatDateToCN: value => String(value || ''),
        formatHealthStatus: value => String(value || ''),
        showToast() {},
        setInterval: () => 1,
        clearInterval() {},
        AbortController,
        document: {
            getElementById(id) {
                if (!elements.has(id)) elements.set(id, makeElement(id));
                return elements.get(id);
            },
            querySelectorAll: () => [],
            addEventListener() {}
        },
        PivotSafeHtml: { setHtml: (el, html) => { el.html = html; } },
        window: {
            Pivot: {
                legacy: {},
                exposeModule: (name, api) => { modules[name] = api; },
                moduleApi: name => modules[name] || { render() {}, refresh: async () => {} }
            }
        }
    };
    vm.runInNewContext(source, context);
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/chat/stats-monitor.js'), 'utf8'), context);
    await modules['settings.monitor'].loadMonitorSummary({ propagateErrors: true });
    const summaryHtml = elements.get('monitor-summary-grid').html;
    const gpuHtml = elements.get('monitor-gpu-list').html;
    assert.match(summaryHtml, /<span>AI 并发<\/span><strong>1 \/ 1<\/strong>/);
    assert.doesNotMatch(gpuHtml, /<span>AI 并发<\/span>/);
    assert.match(gpuHtml, /<span>排队缓冲<\/span>/);
    assert.match(gpuHtml, /3 \/ 20 \(15%\)/);
    assert.match(gpuHtml, /<span>动态上限<\/span>/);
    assert.match(gpuHtml, /1\/2/);
});
