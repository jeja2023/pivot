'use strict';
/* global window */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

test('质量面板显示样本和成功分母，窄屏可访问且工具名称安全转义', { timeout: 60000 }, async () => {
    const app = express();
    app.use('/chat', express.static(path.resolve('client/chat')));
    app.use('/common', express.static(path.resolve('client/common')));
    app.get('/fixture.js', (_req, res) => res.type('js').send(`
        window.Pivot = { exposeModule: (_, api) => { window.metrics = api; } };
        window.renderFixture = () => {
            const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[char]));
            document.getElementById('result').innerHTML = window.metrics.render({
                verification: { groups: [{ policy: '1', scene: 'workspace_read_only', protocol: 'native', tasks: 3, model_id: 8,
                    complexity: 'L2', completionRate: 2 / 3, manualHandlingRate: 1 / 3, approvals: 1, business_input: 0,
                    service_failures: 0, autoRecoveryRate: null, tokens_p50_p95: [100, 141], seconds_p50_p95: [1, 5] }] },
                promptCache: { observationRate: 0.86, observedCalls: 2, cacheReadTokens: 120, cacheCreationTokens: 30 },
                toolChain: {
                    deliveryStages: [{ stage: 'download_responded', samples: 10 }],
                    groups: [
                        { tool: '<img src=x onerror=alert(1)>', entrypoint: 'workflow', sampleCount: 10, succeeded: 4, denominator: 10, invocationSuccessRate: 0.4, businessFailures: 2, timeouts: 1, denied: 3, p50Ms: 20, p95Ms: 80 },
                        { tool: 'tools.search', entrypoint: 'agent', sampleCount: 8, succeeded: 8, denominator: 8, invocationSuccessRate: 1, businessFailures: 0, timeouts: 0, denied: 0, p50Ms: 12, p95Ms: 35 }
                    ]
                }
            }, escape, escape);
        };
    `));
    app.get('/', (_req, res) => res.send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/common/styles/theme.css"><link rel="stylesheet" href="/chat/chat.workspace.agent.css"><div id="result"></div><script src="/fixture.js"></script><script src="/chat/agent-quality-metrics.js"></script>'));
    const service = http.createServer(app);
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await chromium.launch({ headless: true, executablePath: require('../server/services/agent-browser').resolveChromiumExecutable(chromium) });
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${service.address().port}/`);
        await page.evaluate(() => window.renderFixture());
        assert.match(await page.locator('#result').innerText(), /40%（4\/10）/);
        assert.match(await page.locator('#result').innerText(), /提示词缓存已观测/);
        assert.match(await page.locator('#result').innerText(), /检索可用工具 \/ 智能体任务/);
        assert.equal(await page.locator('#result img').count(), 0);
        assert.equal(await page.getByRole('columnheader', { name: '序号', exact: true }).count(), 1);
        assert.equal(await page.getByRole('table', { name: '我的工具调用质量' }).locator('tbody tr').first().locator('td').first().innerText(), '1');
        assert.equal(await page.getByRole('table', { name: '我的工具调用质量' }).locator('tbody tr').nth(1).locator('td').first().innerText(), '2');
        assert.equal(await page.locator('.agent-quality-table-head').evaluate(el => window.getComputedStyle(el).textAlign), 'left');
        assert.ok(await page.locator('.agent-quality-stage-chip').evaluate(el => Number.parseFloat(window.getComputedStyle(el).fontSize)) <= 13);
        assert.ok(await page.locator('.agent-quality-footnote').last().evaluate(el => Number.parseFloat(window.getComputedStyle(el).fontSize)) <= 13);
        await page.setViewportSize({ width: 390, height: 844 });
        assert.ok((await page.getByRole('table').boundingBox()).height > 0);
        assert.equal(await page.getByRole('cell', { name: '2 / 1 / 3', exact: true }).count(), 1);
        await page.locator('summary').filter({ hasText: '任务交付与恢复' }).click();
        const recovery = page.getByRole('table', { name: '任务交付与恢复' });
        assert.match(await recovery.innerText(), /只读代码/);
        assert.equal(await recovery.getByRole('cell', { name: '67%' }).count(), 1);
        assert.equal(await recovery.getByRole('cell', { name: '—' }).count(), 1);
    } finally {
        await browser?.close(); service.closeAllConnections?.();
        await new Promise(resolve => service.close(resolve));
    }
});
