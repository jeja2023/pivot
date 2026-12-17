'use strict';
/* global window, document, runOfficialWritingAiTask, setTextareaSelection, handleOfficialWritingSelectionChange */
const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const JSZip = require('jszip');

async function login(page) {
    const response = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
    expect(response.ok()).toBeTruthy();
    return { 'x-csrf-token': (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value };
}

test('公文摘要真正分页，检索筛选，文档详情与产物绑定按用户隔离', async ({ page, browser }) => {
    test.setTimeout(90_000);
    const headers = await login(page);
    const prefix = `audit-${Date.now()}`;
    const ids = [];
    for (let index = 0; index < 23; index++) {
        const id = `${prefix}-${index}`; ids.push(id);
        const response = await page.request.put(`/api/apps/official-writing/documents/${id}`, { headers,
            data: { title: `${prefix}-${String(index).padStart(2, '0')}`, manualTitle: true, version: 0,
                state: { docType: index % 2 ? '通知' : '报告', draft: `关于工作的通知\n正文${index}\n某单位\n2026年11月4日`, source: '本篇事实材料' } } });
        expect(response.ok(), await response.text()).toBeTruthy();
    }
    const list = await (await page.request.get(`/api/apps/official-writing/documents?query=${prefix}&limit=10&page=2&sort=title`)).json();
    expect(list.total).toBe(23); expect(list.data).toHaveLength(10);
    expect(list.data.every(doc => !Object.hasOwn(doc, 'state'))).toBeTruthy();
    expect(list.data[0].title).toBe(`${prefix}-10`);
    const filtered = await (await page.request.get(`/api/apps/official-writing/documents?query=${prefix}&docType=${encodeURIComponent('通知')}&limit=50`)).json();
    expect(filtered.total).toBe(11);
    expect(filtered.data.every(doc => doc.summary.docType === '通知')).toBeTruthy();
    const first = (await (await page.request.get(`/api/apps/official-writing/documents/${ids[0]}`)).json()).document;
    const legacyList = (await (await page.request.get('/api/apps/official-writing/documents')).json()).data;
    expect(legacyList.find(doc => doc.id === ids[0]).state.draft).toContain('正文0');
    const oldClient = await page.request.put(`/api/apps/official-writing/documents/${ids[0]}`, { headers, data: { title: first.title, state: { draft: '不应覆盖' }, version: first.version } });
    expect(oldClient.status()).toBe(409);
    const exportA = await page.request.post(`/api/apps/official-writing/documents/${ids[0]}/export-artifact`, { headers, data: { version: first.version } });
    expect(exportA.ok(), await exportA.text()).toBeTruthy();
    const idA = (await exportA.json()).artifactId;
    const second = (await (await page.request.get(`/api/apps/official-writing/documents/${ids[1]}`)).json()).document;
    const exportB = await page.request.post(`/api/apps/official-writing/documents/${ids[1]}/export-artifact`, { headers, data: { version: second.version, artifactId: idA } });
    expect(exportB.ok(), await exportB.text()).toBeTruthy();
    expect((await exportB.json()).artifactId).not.toBe(idA);
    const replay = await page.request.post(`/api/apps/official-writing/documents/${ids[0]}/export-artifact`, { headers, data: { version: first.version } });
    expect((await replay.json()).artifactId).toBe(idA);
    expect((await (await page.request.get(`/api/apps/official-writing/documents/${ids[0]}`)).json()).document.artifactId).toBe(idA);
    const stale = await page.request.post(`/api/apps/official-writing/documents/${ids[0]}/export-artifact`, { headers, data: { version: 999 } });
    expect(stale.status()).toBe(409);
    const username = `owuser${Date.now()}`;
    expect((await page.request.post('/api/admin/users', { headers, data: { username, password: 'WritingTest123!', nickname: '公文隔离验收', unit: 'QA', role: 'user' } })).ok()).toBeTruthy();
    const other = await browser.newContext();
    try {
        const request = await other.newPage();
        await request.goto('/chat');
        const logged = await request.request.post('/api/auth/login', { data: { username, password: 'WritingTest123!' } });
        expect(logged.ok()).toBeTruthy();
        const token = (await other.cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        expect((await request.request.get(`/api/apps/official-writing/documents/${ids[0]}`)).status()).toBe(404);
        expect((await request.request.post(`/api/apps/official-writing/documents/${ids[0]}/export-artifact`, { headers: { 'x-csrf-token': token }, data: { version: first.version } })).status()).toBe(404);
    } finally { await other.close(); }
});

test('完整应用逐字输入、空行保存、撤销重做与 AI 预览不覆盖新编辑', async ({ page }) => {
    test.setTimeout(60_000);
    await login(page);
    await page.goto('/chat');
    await page.waitForFunction(() => !!window.Pivot?.moduleApi('workspaces.navigation'));
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'official-writing' }));
    await page.locator('#official-writing-create-doc-btn').click();
    await page.locator('#official-writing-create-title').fill('新版输入与预览验收');
    await page.locator('#official-writing-create-confirm-btn').click();
    const draft = page.locator('#official-writing-draft-surface');
    await draft.click(); await page.keyboard.type('abc'); await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await page.keyboard.type('def');
    await expect(draft).toHaveText('abc\n\ndef');
    await page.keyboard.press('Control+z');
    expect(await page.locator('#official-writing-draft').inputValue()).toBe('abc\n\n');
    await page.keyboard.press('Control+y'); await expect(draft).toHaveText('abc\n\ndef');
    await page.locator('#official-writing-back-to-library-btn').click();
    const saved = (await (await page.request.get(`/api/apps/official-writing/documents?query=${encodeURIComponent('新版输入与预览验收')}`)).json()).data[0];
    await expect.poll(async () => (await (await page.request.get(`/api/apps/official-writing/documents/${saved.id}`)).json()).document.state.draft).toBe('abc\n\ndef');
    await page.getByRole('button', { name: '编辑', exact: true }).first().click();
    let release;
    let received;
    const held = new Promise(resolve => { received = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/apps/official-writing/ai', async route => {
        received(); await gate;
        await route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"choices":[{"delta":{"content":"AI生成结果"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' });
    });
    try {
        await page.evaluate(() => { window.aiAcceptance = runOfficialWritingAiTask('draft'); });
        await held;
        await page.locator('#official-writing-result-close-btn').click();
        await draft.fill('等待时新写的正文');
        release();
        await page.evaluate(() => window.aiAcceptance);
        await expect(draft).toContainText('等待时新写的正文');
        await page.locator('#official-writing-result-apply-btn').click();
        await expect(draft).toContainText('等待时新写的正文');
        await expect(page.locator('#toast-container')).toContainText('原文已变化');
    } finally { release(); }
});

test('公文 AI 经真实路由调用受控模型并保留流式完成标记', async ({ page }) => {
    test.setTimeout(60_000);
    const headers = await login(page);
    const name = `公文模型-${Date.now()}`;
    expect((await page.request.post('/api/models', { headers, data: { name, url: process.env.E2E_MODEL_URL, model_name: 'e2e-official-writing' } })).ok()).toBeTruthy();
    const models = (await (await page.request.get('/api/models?limit=100')).json()).data;
    const model = models.find(model => model.name === name);
    const response = await page.request.post('/api/apps/official-writing/ai', { headers, data: {
        mode: 'draft', model: model.id, stream: true, docType: '通知', title: '年度安排', requirements: '生成简洁初稿', source: '本年度检查工作安排。'
    } });
    expect(response.ok(), await response.text()).toBeTruthy();
    const body = await response.text();
    expect(body).toContain('data:');
    expect(body).toContain('finish_reason');
    expect(body).toContain('[DONE]');
    expect(body).not.toContain('<think>');
});

for (const width of [1366, 390]) {
    test(`公文局部改写保留人工修改并确认恢复版本（${width} 像素）`, async ({ page }) => {
        test.setTimeout(60_000);
        await page.setViewportSize({ width, height: 860 });
        const headers = await login(page);
        const id = `phase4-${width}-${Date.now()}`;
        const original = '第一处需要调整。第二处需要调整。';
        const prefix = '甲'.repeat(43);
        const suffix = '乙'.repeat(43);
        const initial = prefix + original + suffix;
        const expected = '人工补充' + prefix + original.replace('第一处需要调整', '第一处已经优化') + suffix;
        const saved = await page.request.put(`/api/apps/official-writing/documents/${id}`, { headers,
            data: { title: '选区协作', version: 0, manualTitle: true, state: { draft: initial, source: '内部材料', versions: [
                { id: 'prior', name: '确认前版本', draft: '历史正文', source: '历史材料' },
                { id: 'alternate', name: '另一版本', draft: '另一历史正文', source: '另一历史材料' }
            ] } } });
        expect(saved.ok(), await saved.text()).toBeTruthy();
        await page.goto('/chat');
        await page.waitForFunction(() => !!window.Pivot?.moduleApi('workspaces.navigation'));
        await page.evaluate(docId => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'official-writing', docId }), id);
        const draft = page.locator('#official-writing-draft-surface');
        await expect(draft).toHaveText(initial);
        let receiveRequest;
        let releaseRequest;
        const received = new Promise(resolve => { receiveRequest = resolve; });
        const release = new Promise(resolve => { releaseRequest = resolve; });
        await page.route('**/api/apps/official-writing/ai', async route => {
            receiveRequest(route.request().postDataJSON());
            await release;
            const payload = { choices: [{ delta: { content: '第一处已经优化。第二处也已优化。' }, finish_reason: 'stop' }] };
            await route.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n` });
        });
        try {
            await page.evaluate(({ start, end }) => {
                setTextareaSelection(document.getElementById('official-writing-draft'), start, end);
                handleOfficialWritingSelectionChange();
            }, { start: prefix.length, end: prefix.length + original.length });
            await page.getByRole('button', { name: '逐句改写' }).click();
            const request = await received;
            expect(request.selection).toEqual({ text: original });
            expect(request).not.toHaveProperty('draft');
            expect(request).not.toHaveProperty('source');
            await page.locator('#official-writing-result-close-btn').click();
            await draft.fill('人工补充' + initial);
            releaseRequest();
            const preview = page.getByRole('dialog', { name: 'AI 结果预览' });
            await expect(preview.locator('[data-official-writing-sentence-change]')).toHaveCount(2);
            await expect(preview.getByRole('button', { name: '采纳到正文' })).toBeDisabled();
            await preview.getByRole('checkbox', { name: /采纳第 1 处/ }).check();
            await preview.getByRole('button', { name: '采纳到正文' }).click();
        } finally { releaseRequest(); }
        await expect(draft).toHaveText(expected);

        await page.getByLabel('展开更多操作').click();
        await page.getByRole('button', { name: '历史版本', exact: true }).click();
        const withMaterials = width === 390;
        if (withMaterials) await page.getByLabel('同时恢复所选版本的原材料').check();
        const expectedSource = withMaterials ? '历史材料' : '内部材料';
        await page.getByRole('button', { name: /确认前版本/ }).click();
        const restore = page.getByRole('dialog', { name: '恢复版本预览' });
        await expect(restore).toBeVisible();
        await expect(draft).toHaveText(expected);
        await expect(restore.locator('#official-writing-result-text')).toHaveText(withMaterials ? /历史正文[\s\S]*历史材料/ : '历史正文');
        expect(await restore.evaluate(element => element.getBoundingClientRect().right <= window.innerWidth)).toBeTruthy();
        let signalSave;
        let continueSave;
        const saving = new Promise(resolve => { signalSave = resolve; });
        const released = new Promise(resolve => { continueSave = resolve; });
        let attempts = 0;
        await page.route(`**/api/apps/official-writing/documents/${id}`, async route => {
            if (route.request().method() !== 'PUT' || route.request().postDataJSON().saveReason !== 'version_restore') return route.continue();
            attempts++;
            if (attempts === 1) {
                signalSave(route.request().postDataJSON().state);
                await released;
                if (width === 1366) return route.fulfill({ status: 503, json: { error: '测试保存失败' } });
            }
            await route.continue();
        });
        const confirm = restore.getByRole('button', { name: '确认恢复' });
        try {
            await confirm.click();
            const submitted = await saving;
            expect(submitted.draft).toBe('历史正文');
            expect(submitted.source).toBe(expectedSource);
            expect(submitted.autoSaves.some(item => item.draft === expected)).toBe(true);
            await expect(restore.getByRole('status')).toHaveText('正在保存恢复结果…');
            await expect(confirm).toBeDisabled();
            await expect(draft).toHaveText(expected);
            await expect(page.getByText('已恢复所选版本', { exact: true })).toHaveCount(0);
        } finally { continueSave(); }
        if (width === 1366) {
            await expect(restore.getByRole('status')).toContainText('当前稿已保留');
            await expect(draft).toHaveText(expected);
            await expect(page.getByText('已恢复所选版本', { exact: true })).toHaveCount(0);
            await confirm.click();
        }
        await expect(restore).toBeHidden();
        await expect(draft).toHaveText('历史正文');
        await expect(page.getByText('已恢复所选版本', { exact: true })).toBeVisible();
        await expect.poll(async () => {
            const doc = (await (await page.request.get(`/api/apps/official-writing/documents/${id}`)).json()).document;
            return [doc.state.draft, doc.state.source, doc.state.autoSaves.some(item => item.draft === expected)];
        }).toEqual(['历史正文', expectedSource, true]);
        if (width === 1366) {
            await page.getByRole('button', { name: /另一版本/ }).click();
            const documentUrl = `/api/apps/official-writing/documents/${id}`;
            const latest = (await (await page.request.get(documentUrl)).json()).document;
            const changed = await page.request.put(documentUrl, { headers, data: {
                title: latest.title, manualTitle: latest.manualTitle, version: latest.version,
                state: { ...latest.state, draft: '其他窗口的新正文' }
            } });
            expect(changed.ok(), await changed.text()).toBeTruthy();
            await confirm.click();
            await expect(restore.getByRole('status')).toContainText('公文已在其他窗口更新，当前稿已保留');
            await expect(confirm).toBeDisabled();
            await expect(draft).toHaveText('历史正文');
            const persisted = (await (await page.request.get(documentUrl)).json()).document;
            expect(persisted.state.draft).toBe('其他窗口的新正文');
        }
    });
}

test('公文真实导出预览、PDF 与 DOCX 下载保留发文要素且复用本篇产物', async ({ page }) => {
    test.setTimeout(90_000);
    const headers = await login(page);
    const fontStatus = await (await page.request.get('/api/apps/official-writing/format')).json();
    test.skip(!fontStatus.available, '服务端未安装公文指定字体，跳过真实导出预览与 PDF/DOCX 下载');
    const id = `export-${Date.now()}`;
    const saved = await page.request.put(`/api/apps/official-writing/documents/${id}`, { headers, data: { title: '公文导出验收', version: 0, manualTitle: true,
        state: { docType: '通知', draft: '关于年度检查的通知\n各单位：\n请认真落实年度检查工作。\n示例局\n2026年11月4日',
            meta: { issuingOrg: '示例局', secrecy: '秘密★1年', issuer: '张某', cc: '各直属单位', printer: '示例局办公室', printDate: '2026年11月5日' },
            attachments: [{ id: 'one', name: '年度检查反馈表', content: '一、反馈情况\n(一)检查项目\n1. 年度目标\n(1)完成情况' }] } } });
    expect(saved.ok(), await saved.text()).toBeTruthy();
    await page.goto('/chat');
    await page.waitForFunction(() => !!window.Pivot?.moduleApi('workspaces.navigation'));
    await page.evaluate(docId => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app: 'official-writing', docId }), id);
    await expect(page.locator('#official-writing-active-doc-title')).toHaveText('公文导出验收');
    for (const format of ['pdf', 'doc']) {
        await page.getByLabel('展开导出操作').click();
        await page.locator(`[data-official-writing-export="${format}"]`).click();
        await expect(page.locator('#official-writing-export-confirm-btn')).toBeEnabled({ timeout: 30_000 });
        await expect(page.locator('#official-writing-export-elements')).toContainText('抄送：各直属单位');
        await expect(page.locator('#official-writing-export-frame canvas').first()).toBeVisible();
        if (process.env.PIVOT_OFFICIAL_VISUAL_QA === 'true') await page.screenshot({ path: `.codex-tmp/ow-rendered/export-${format}.png` });
        const downloading = page.waitForEvent('download');
        await page.locator('#official-writing-export-confirm-btn').click();
        const download = await downloading;
        const buffer = await fs.readFile(await download.path());
        if (format === 'pdf') expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
        else {
            const zip = await JSZip.loadAsync(buffer);
            expect(await zip.file('word/document.xml').async('string')).toContain('抄送：各直属单位');
            expect(await zip.file('word/document.xml').async('string')).toContain('附件：年度检查反馈表');
            expect(await zip.file('word/document.xml').async('string')).toContain('方正仿宋_GBK');
            expect(await zip.file('word/document.xml').async('string')).toContain('w:linePitch="560"');
            expect(await zip.file('word/header1.xml').async('string')).toContain('秘密★1年');
        }
        await page.locator('#official-writing-export-close-btn').click();
    }
    const latest = (await (await page.request.get(`/api/apps/official-writing/documents/${id}`)).json()).document;
    expect(latest.artifactId).toMatch(/^\d+$/);
    const detail = await (await page.request.get(`/api/agents/artifacts/${latest.artifactId}/versions`)).json();
    expect(detail.versions || detail.data).toHaveLength(1);
});

test('公文仅修改附件、重命名和原样重导分别对应可追溯版本，旧窗口不能删除新稿', async ({ page }) => {
    const headers = await login(page);
    const url = '/api/apps/official-writing/documents/versions-' + Date.now();
    const save = async (version, title, content) => {
        const response = await page.request.put(url, { headers, data: { version, title, manualTitle: true, state: {
            schemaVersion: 2, draft: '公文标题\n正文。', attachments: [{ id: 'one', name: '附件', content }]
        } } });
        expect(response.ok(), await response.text()).toBeTruthy();
        return (await response.json()).document.version;
    };
    const bind = async version => {
        const response = await page.request.post(url + '/export-artifact', { headers, data: { version } });
        expect(response.ok(), await response.text()).toBeTruthy();
        return (await response.json()).artifactId;
    };
    const first = await save(0, '原名称', '甲');
    const id = await bind(first);
    const next = await save(first, '原名称', '乙');
    expect(await bind(next)).toBe(id);
    const latest = await save(next, '新名称', '乙');
    expect(await bind(latest)).toBe(id);
    expect(await bind(latest)).toBe(id);
    for (const data of [{}, { version: first }]) {
        const response = await page.request.delete(url, { headers, data });
        expect(response.status()).toBe(409);
    }
    const history = await (await page.request.get('/api/agents/artifacts/' + id + '/versions')).json();
    expect(history.artifact.title).toBe('新名称');
    expect(history.versions).toHaveLength(3);
    const snapshots = history.versions.map(row => JSON.parse(row.content));
    expect(snapshots.map(row => row.documentVersion)).toEqual([latest, next, first]);
    expect(snapshots[1].attachments[0].digest).not.toBe(snapshots[2].attachments[0].digest);
    expect((await page.request.get(url)).ok()).toBeTruthy();
    expect((await page.request.delete(url, { headers, data: { version: latest } })).ok()).toBeTruthy();
    expect((await page.request.get(url)).status()).toBe(404);
});
