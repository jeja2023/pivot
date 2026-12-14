/* global window, document, Response, FormData */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, expect } = require('@playwright/test');

test('报告技能参数界面绑定真实选择、导入文件和不完整数据反馈', async () => {
    const executablePath = require('../server/services/agent-browser').resolveChromiumExecutable(chromium);
    const browser = await chromium.launch({ headless: true, executablePath });
    try {
        const page = await browser.newPage();
        await page.setContent('<select id="agent-skill-select"></select><div id="agent-skill-parameters"></div>');
        await page.evaluate(() => {
            window.API_BASE = '/api';
            const modules = {};
            window.Pivot = { legacy: { currentUser: { id: 1 } }, exposeModule: (name, api) => modules[name] = api, moduleApi: name => modules[name] };
            window.apiFetch = async (url, request) => {
                const file = request.body instanceof FormData && request.body.get('file');
                if (url !== '/api/apps/data-analysis/datasets' || request.method !== 'POST' || !file) throw new Error('未复用数据集导入入口。');
                if (file.name === 'failure.csv') return new Response(JSON.stringify({ error: '解析失败' }), { status: 422 });
                return new Response(JSON.stringify({ dataset: { id: file.name, rowCount: 4, truncated: file.name === 'partial.csv', columns: [{ name: '日期', key: 'c_1' }] } }));
            };
        });
        await page.addScriptTag({ path: path.resolve(__dirname, '../client/chat/agent-skill-parameters.js') });
        await page.evaluate(() => window.Pivot.moduleApi('agent.skillParameters').populateRunSelect([
            { releaseId: 1, version: '1.0.0', name: '订单报告', inputSchema: { type: 'object', required: ['datasetId'], properties: { datasetId: { type: 'string', title: '数据集' }, confirm: { type: 'boolean', title: '已确认' } } } },
            { releaseId: 2, version: '1.0.0', name: '普通技能' }
        ]));
        await page.locator('#agent-skill-select').selectOption('1');
        await page.getByLabel('从 Excel 或 CSV 导入数据集').setInputFiles({ name: 'partial.csv', mimeType: 'text/csv', buffer: Buffer.from('日期\n') });
        await expect(page.getByRole('status')).toContainText('覆盖范围不完整');
        await expect(page.getByLabel('数据集（必填）', { exact: true })).toHaveValue('');
        await page.getByLabel('从 Excel 或 CSV 导入数据集').setInputFiles({ name: 'full.csv', mimeType: 'text/csv', buffer: Buffer.from('日期\n') });
        await expect(page.getByRole('status')).toContainText('日期（c_1）');
        await page.getByLabel('已确认').selectOption({ label: '否' });
        const selected = await page.evaluate(() => window.Pivot.moduleApi('agent.skillParameters').read(document.getElementById('agent-skill-parameters')));
        assert.deepEqual(selected, { datasetId: 'full.csv', confirm: false });
        const read = () => page.evaluate(() => window.Pivot.moduleApi('agent.skillParameters').read(document.getElementById('agent-skill-parameters')));
        const field = page.getByLabel('数据集（必填）', { exact: true });
        for (const [name, notice] of [['partial.csv', '覆盖范围不完整'], ['failure.csv', '解析失败']]) {
            await page.getByLabel('从 Excel 或 CSV 导入数据集').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('日期\n') });
            await expect(page.getByRole('status')).toContainText(notice);
            await expect(field).toHaveValue('');
            await assert.rejects(read, /尚未完整导入/);
            await field.fill('重新确认的数据集');
            assert.deepEqual(await read(), { datasetId: '重新确认的数据集', confirm: false });
        }
        await page.locator('#agent-skill-select').selectOption('2');
        await expect(page.getByLabel('数据集（必填）', { exact: true })).toHaveCount(0);
    } finally { await browser.close(); }
});
