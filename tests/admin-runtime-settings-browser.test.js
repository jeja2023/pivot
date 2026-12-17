/* 全局参数使用真实设置工作区与本地模拟响应，不写入部署配置。 */
/* global window */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');
const { RUNTIME_SETTING_DEFINITIONS } = require('../server/services/runtime-settings-defs');

async function openSettings(t, stored = {}) {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(3500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    const root = path.join(__dirname, '../client');
    const read = name => fs.readFileSync(path.join(root, 'chat/partials/settings', name + '.html'), 'utf8');
    await page.setContent('<!doctype html><html lang="zh-CN"><body data-active-workspace="settings"><div id="slot"></div></body></html>');
    for (const file of ['chat/pivot-core.js', 'common/vendor/purify.min.js', 'chat/safe-html.js']) {
        await page.addScriptTag({ path: path.join(root, file) });
    }
    await page.evaluate(markup => window.Pivot.html.setHtml(window.document.getElementById('slot'), markup),
        read('shell-start') + read('global-params') + read('logs') + '</div></div></main></div></div></section>');
    for (const file of ['common/styles/theme.css', 'chat/chat.shell.css', 'chat/chat.workspace.settings.css']) {
        await page.addStyleTag({ path: path.join(root, file) });
    }
    await page.evaluate(items => {
        const doc = window.document;
        doc.querySelectorAll('.admin-only, #admin-container').forEach(el => el.classList.remove('hidden'));
        doc.getElementById('tab-global-params').classList.add('active');
        doc.getElementById('admin-container').style.height = '100vh';
        doc.getElementById('admin-container').setAttribute('aria-hidden', 'false');
        window.editable = true;
        window.isSuperAdminUser = () => window.editable;
        window.isAdminUser = () => true;
        window.API_BASE = '/api';
        window.showToast = message => { window.lastToast = message; };
        window.saves = [];
        window.apiFetch = async (url, options) => {
            if (window.fail) return window.Response.json({ error: '请重试' }, { status: 500 });
            if (options?.method === 'PUT') {
                const payload = JSON.parse(options.body);
                window.saves.push(payload);
                items.forEach(item => { item.value = payload[item.key] ?? item.value; });
            }
            return window.Response.json({ runtimeConfig: { items } });
        };
    }, RUNTIME_SETTING_DEFINITIONS.map(item => ({ ...item, value: stored[item.key] ?? item.defaultValue })));
    for (const file of ['admin', 'admin-settings-events', 'admin-settings', 'admin-runtime-settings', 'workspace-settings-scale',
        'admin-stealth', 'admin-skill-signing']) {
        await page.addScriptTag({ path: path.join(root, 'chat', file + '.js') });
    }
    const loaded = await page.evaluate(async () => {
        const legacy = window.Pivot.legacy;
        legacy.apiFetch = window.apiFetch;
        legacy.currentUser = { id: 1 };
        legacy.showConfirm = async () => window.accept;
        legacy.updateSettingsWorkspaceScale();
        return legacy.loadSettings();
    });
    assert.equal(loaded, true, await page.evaluate(() => window.lastToast));
    return page;
}

test('全局参数只提交跨分类实际变更，保留精度并保护草稿', async t => {
    const page = await openSettings(t);
    const field = key => page.locator('[data-runtime-key="' + key + '"]');
    const search = page.locator('#runtime-search');
    const save = page.locator('#runtime-settings-page-save');
    const concurrency = field('max_concurrent_ai_requests');
    assert.deepEqual((await page.locator('[data-runtime-key]').evaluateAll(inputs => inputs.map(input => input.dataset.runtimeKey))).sort(),
        RUNTIME_SETTING_DEFINITIONS.map(item => item.key).sort());
    assert.equal(await field('context_reserved_output_tokens').inputValue(), '2048');
    assert.equal(await field('upload_attachment_max_bytes').inputValue(), '64');
    assert.equal(await field('ai_queue_timeout_ms').inputValue(), '900');
    assert.equal(await field('model_endpoint_queue_timeout_ms').inputValue(), '900');
    assert.equal(await save.isDisabled(), true);
    await concurrency.fill('2');
    await save.click();
    await page.waitForFunction(() => window.Pivot.legacy.currentRuntimeConfig.items[0].value === 2);
    assert.deepEqual(await page.evaluate(() => window.saves), [{ max_concurrent_ai_requests: 2 }]);
    await concurrency.locator('xpath=ancestor::*[contains(@class,"runtime-row")]').locator('[data-action="reset"]').click();
    assert.equal(await concurrency.inputValue(), '1');
    await page.locator('[data-action="undo"]:visible').click();
    assert.equal(await concurrency.inputValue(), '2');
    await field('ai_queue_timeout_ms').fill('1.001');
    await search.fill('memory_threshold');
    await field('memory_threshold').fill('12K');
    assert.equal(await page.locator('#runtime-count').innerText(), '1');
    await field('memory_threshold').fill('12K错误');
    assert.equal(await save.isDisabled(), true);
    await field('memory_threshold').fill('16K');
    await search.fill('图片上传');
    await field('image_upload_max_bytes').fill('32.5');
    await search.fill('显式通用任务');
    await field('chat_auto_execution_enabled').check();
    await search.fill('');
    await page.locator('#runtime-changes').check();
    assert.equal(await page.locator('.runtime-row:visible').count(), 4);
    await page.locator('#runtime-settings-page-refresh').click();
    assert.equal(await field('memory_threshold').inputValue(), '16K');
    await page.evaluate(() => { window.fail = window.accept = true; });
    await page.locator('#runtime-settings-page-refresh').click();
    await page.waitForFunction(() => !window.Pivot.moduleApi('settings.runtime').isBusy());
    await save.click();
    await page.waitForFunction(() => !window.Pivot.moduleApi('settings.runtime').isBusy());
    assert.equal(await field('memory_threshold').inputValue(), '16K');
    await page.evaluate(() => { window.fail = false; });
    await save.click();
    await page.waitForFunction(() => !window.Pivot.moduleApi('settings.runtime').isDirty());
    assert.deepEqual(await page.evaluate(() => window.saves[1]), {
        ai_queue_timeout_ms: 1001, memory_threshold: 16000, image_upload_max_bytes: 34078720, chat_auto_execution_enabled: 1
    });
    assert.equal(await save.isDisabled(), true);
    await concurrency.fill('5');
    await page.locator('#runtime-settings-page-refresh').click();
    await page.waitForFunction(() => !window.Pivot.moduleApi('settings.runtime').isBusy());
    assert.equal(await concurrency.inputValue(), '2');
});

test('模型推理无倒计时设置，管理员仅维护辅助时限和 PPT 并发', async t => {
    const page = await openSettings(t);
    const timeout = page.getByLabel('辅助模型等待时间', { exact: true });
    const save = page.locator('#runtime-settings-page-save');
    assert.equal(await page.locator('#runtime-long-inference, [data-runtime-key="ppt_page_timeout_ms"], [data-runtime-key="openai_non_stream_timeout_ms"]').count(), 0);
    assert.equal(await timeout.inputValue(), '120');
    await timeout.fill('0');
    assert.equal(await timeout.getAttribute('aria-invalid'), 'true');
    assert.equal(await save.isDisabled(), true);
    await timeout.fill('180');
    await page.setViewportSize({ width: 390, height: 844 });
    const concurrency = page.getByLabel('PPT 精排并发数', { exact: true });
    assert.equal(await concurrency.inputValue(), '1');
    await concurrency.fill('2');
    await save.click();
    await page.waitForFunction(() => !window.Pivot.moduleApi('settings.runtime').isDirty());
    assert.deepEqual(await page.evaluate(() => window.saves), [{ model_auxiliary_timeout_ms: 180000, ppt_page_concurrency: 2 }]);
});

test('知识库 OCR 参数支持关闭自动续处理、零重试和越界校验', async t => {
    const page = await openSettings(t);
    await page.locator('#runtime-search').fill('knowledge_ocr');
    const field = name => page.locator('[data-runtime-key="knowledge_ocr_' + name + '"]');
    const save = page.locator('#runtime-settings-page-save');
    assert.equal(await field('auto_continue').isChecked(), true);
    await field('auto_continue').uncheck();
    await field('retries').fill('0');
    await field('concurrency').fill('9');
    assert.equal(await field('concurrency').getAttribute('aria-invalid'), 'true');
    await field('concurrency').fill('3');
    await field('batch_pages').fill('20');
    await field('max_pages').fill('1200');
    await save.click();
    await page.waitForFunction(() => window.saves.length === 1);
    assert.deepEqual(await page.evaluate(() => window.saves[0]), {
        knowledge_ocr_auto_continue: 0, knowledge_ocr_retries: 0, knowledge_ocr_concurrency: 3,
        knowledge_ocr_batch_pages: 20, knowledge_ocr_max_pages: 1200
    });
});

test('全局参数在桌面和手机均可切换八类，普通管理员只读', async t => {
    const page = await openSettings(t);
    await page.evaluate(async () => { window.editable = false; await window.Pivot.legacy.loadSettings(); });
    assert.equal(await page.locator('[data-runtime-key]:enabled').count(), 0);
    assert.equal(await page.locator('#runtime-settings-page-save').isVisible(), false);
    assert.equal(await page.locator('.runtime-nav button').count(), 8);
    for (const width of [1440, 390]) {
        if (width === 390) {
            await page.emulateMedia({ colorScheme: 'dark' });
            await page.evaluate(() => window.document.body.classList.add('dark-mode'));
        }
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(() => window.Pivot.legacy.updateSettingsWorkspaceScale());
        for (let i = 0; i < 8; i++) {
            if (width === 390) await page.selectOption('#runtime-category', String(i));
            else await page.locator('.runtime-nav button').nth(i).click();
            assert.equal(await page.locator('.runtime-group:visible').count(), 1);
            assert.equal(await page.locator('.runtime-private:visible').count(), 0);
            assert.equal(await page.locator('.global-params-tab').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
        }
    }
});

test('查看变更记录须确认放弃草稿，进入审计日志时预填运行配置筛选', async t => {
    const page = await openSettings(t);
    await page.evaluate(() => {
        const legacy = window.Pivot.legacy;
        legacy.ensureAdminFeatureScripts = async () => {};
        legacy.loadLogs = async () => { window.logAction = window.document.getElementById('log-filter-action').value; };
        window.Pivot.exposeModule('settings.quality', { resolveTab: tab => tab, prepare() {} });
    });
    const input = page.locator('[data-runtime-key="max_concurrent_ai_requests"]');
    await input.fill('3');
    await page.locator('#runtime-history').click();
    assert.equal(await input.inputValue(), '3');
    assert.equal(await page.locator('#tab-content-logs').isVisible(), false);
    await page.evaluate(() => { window.accept = true; });
    await page.locator('#runtime-history').click();
    await page.locator('#tab-content-logs').waitFor();
    assert.equal(await page.evaluate(() => window.logAction), '修改系统运行配置');
    assert.equal(await input.inputValue(), '1');
});

test('账号失效后清除编辑状态与独立操作区输入，旧参数不会提交', async t => {
    const page = await openSettings(t);
    await page.locator('[data-runtime-key="max_ai_queue_size"]').fill('30');
    const status = await page.evaluate(async () => {
        const runtime = window.Pivot.moduleApi('settings.runtime');
        const privateInput = window.document.getElementById('skill-signing-import-private-key');
        privateInput.value = '待导入的测试内容';
        runtime.resetAccount();
        window.Pivot.legacy.currentUser = { id: 2 };
        await window.Pivot.legacy.loadSettings();
        await window.Pivot.legacy.saveRuntimeSettings();
        return [privateInput.value, runtime.isDirty(), window.saves.length];
    });
    assert.deepEqual(status, ['', false, 0]);
    assert.equal(await page.locator('[data-runtime-key="max_ai_queue_size"]').inputValue(), '20');
});
