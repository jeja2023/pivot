'use strict';
/* global window, document -- 浏览器执行上下文 */

const { test, expect } = require('@playwright/test');

function wave() {
    const dataLength = 16000 * 2 * 6;
    const bytes = Buffer.alloc(44 + dataLength);
    bytes.write('RIFF', 0);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(16000, 24);
    bytes.writeUInt32LE(32000, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36);
    bytes.writeUInt32LE(dataLength, 40);
    for (let index = 0; index < dataLength / 2; index++) bytes.writeInt16LE(Math.round(Math.sin(index * 0.26) * 2800), 44 + index * 2);
    return bytes;
}

test('应用中心可实际上传、回听、修订和导出，在窄屏提交新录音时复用项目词条', async ({ page }) => {
    test.setTimeout(90_000);
    test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离测试环境');
    const login = await page.request.post('/api/auth/login', {
        data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
    });
    expect(login.ok()).toBeTruthy();
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.Pivot?.moduleApi('workspaces.navigation')?.openAppsWorkbench));
    await page.locator('#app').waitFor({ state: 'visible' });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ restore: false }));
    // 模拟仍缓存上一版应用中心模板的浏览器，校验真实模板加载和控件绑定。
    await page.locator('#transcription-view').evaluate(element => {
        element.dataset.layoutVersion = '2';
        element.querySelector('#transcription-term-filter')?.remove();
    });
    await page.getByRole('button', { name: '打开音视频转写' }).click();
    const panel = page.locator('#transcription-view');
    await expect(panel).toBeVisible();
    await expect(panel.getByLabel('识别语言')).toHaveValue('auto');

    async function submit(name) {
        await panel.getByLabel('音频或视频').setInputFiles({ name, mimeType: 'audio/wav', buffer: wave() });
        await panel.getByLabel('项目词表', { exact: true }).fill('试点项目');
        const created = page.waitForResponse(res => res.url().endsWith('/api/apps/transcription/jobs') && res.request().method() === 'POST');
        await panel.getByRole('button', { name: '开始转写' }).click();
        const response = await created;
        expect(response.ok()).toBeTruthy();
        const { job } = await response.json();
        await panel.locator(`button[data-transcription-action="open"][data-value="${job.id}"]`).click();
        await expect(panel.locator('#transcription-job-status')).toContainText('已完成', { timeout: 35_000 });
        return job.id;
    }

    await submit('方言访谈.wav');
    const replay = panel.getByRole('button', { name: /回听第 1 段/ });
    await expect(replay).toBeEnabled();
    const player = panel.locator('audio');
    await expect.poll(() => player.evaluate(element => element.readyState)).toBeGreaterThanOrEqual(1);
    const audioPath = await player.getAttribute('src');
    const range = await page.request.get(audioPath, { headers: { range: 'bytes=0-255' } });
    expect(range.status()).toBe(206);
    await replay.click();
    await expect.poll(() => player.evaluate(element => element.currentTime)).toBeGreaterThan(0);

    await panel.getByRole('button', { name: '修订', exact: true }).click();
    await expect(panel.getByLabel('修订文字')).toHaveValue('在龙泉易区开会。');
    await panel.getByLabel('修订文字').fill('在龙泉驿区开会。');
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('#apps-back-btn').click();
    await expect(panel.getByLabel('修订文字')).toHaveValue('在龙泉驿区开会。');
    await panel.getByLabel('纠错用途').selectOption('project');
    await panel.getByLabel('原错误词', { exact: true }).fill('龙泉易区');
    await panel.getByLabel('正确词', { exact: true }).fill('龙泉驿区');
    await panel.getByRole('button', { name: '保存修订' }).click();
    await expect(panel.getByRole('table', { name: '转写片段' })).toContainText('龙泉驿区');
    const downloading = page.waitForEvent('download');
    await panel.getByRole('button', { name: '下载 SRT' }).click();
    expect((await downloading).suggestedFilename()).toBe('方言访谈.srt');

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel.getByRole('button', { name: '返回任务' })).toBeVisible();
    await panel.getByRole('button', { name: '返回任务' }).click();
    await panel.getByRole('button', { name: '管理纠错词表', exact: true }).click();
    await expect(panel.getByRole('table', { name: '纠错词条' })).toContainText('龙泉驿区');
    const filter = panel.getByRole('form', { name: '筛选纠错词条' });
    await filter.getByRole('searchbox').fill('试点项目');
    await filter.getByLabel('词条语言').selectOption('zh-CN');
    await filter.getByRole('button', { name: '查询' }).click();
    await expect(panel.locator('#transcription-dict-summary')).toHaveText('0 条词条');
    await filter.getByLabel('词条语言').selectOption('auto');
    await filter.getByRole('button', { name: '查询' }).click();
    await expect(panel.getByRole('table', { name: '纠错词条' })).toContainText('龙泉驿区');
    await panel.getByRole('button', { name: '返回任务' }).click();
    const jobId = await submit('新录音.wav');
    await expect(panel.getByRole('table', { name: '转写片段' })).toContainText('在龙泉驿区开会。');

    await replay.click();
    await expect.poll(() => player.evaluate(element => element.paused)).toBe(false);
    const oldPlayer = await player.elementHandle();
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openPersonalWorkbench());
    expect(await oldPlayer.evaluate(element => element.paused && !element.hasAttribute('src'))).toBe(true);
    await page.locator('#personal-workbench-modal .personal-top-search[data-personal-action="open-search"]').click();
    const search = page.locator('#session-search-modal');
    await search.getByRole('tab', { name: '任务' }).click();
    await search.getByRole('searchbox').fill('新录音.wav');
    await search.locator(`[data-global-search-job-app="transcription"][data-global-search-task-id="${jobId}"]`).click();
    await expect(panel.locator('#transcription-detail-title')).toHaveText('新录音.wav');
    await expect(panel.getByRole('table', { name: '转写片段' })).toContainText('在龙泉驿区开会。');
    const literal = '原话 <示例> A &amp; B --> 结束';
    await panel.getByRole('button', { name: '修订', exact: true }).click();
    await panel.getByLabel('修订文字').fill(literal);
    await panel.getByRole('button', { name: '保存修订' }).click();
    await expect(panel.getByRole('table', { name: '转写片段' })).toContainText(literal);
    const subtitle = await page.request.get(`/api/apps/transcription/jobs/${jobId}/export/vtt`);
    expect(subtitle.ok()).toBeTruthy();
    // 下载后的字幕由独立播放器读取，工作台本身没有字幕轨预览入口。
    const playback = await page.context().newPage();
    const displayed = await playback.evaluate(async body => {
        const video = document.createElement('video');
        const track = document.createElement('track');
        const url = window.URL.createObjectURL(new window.Blob([body], { type: 'text/vtt' }));
        try {
            const loaded = new Promise((resolve, reject) => { track.onload = resolve; track.onerror = reject; });
            track.src = url;
            video.append(track);
            document.body.append(video);
            track.track.mode = 'hidden';
            await loaded;
            return track.track.cues[0].getCueAsHTML().textContent;
        } finally { video.remove(); window.URL.revokeObjectURL(url); }
    }, await subtitle.text());
    await playback.close();
    expect(displayed).toBe(literal);
});
