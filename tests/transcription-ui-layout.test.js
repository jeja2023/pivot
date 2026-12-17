/* global window, document, getComputedStyle */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const rootDir = path.resolve(__dirname, '..');
const themeCss = fs.readFileSync(path.join(rootDir, 'client/common/styles/theme.css'), 'utf8');
const shellCss = fs.readFileSync(path.join(rootDir, 'client/chat/chat.shell.css'), 'utf8');
const appsCss = fs.readFileSync(path.join(rootDir, 'client/chat/chat.workspace.apps.css'), 'utf8');
const transcriptionHtml = fs.readFileSync(path.join(rootDir, 'client/chat/partials/workspaces/apps-transcription.html'), 'utf8');
const appsCoreJs = fs.readFileSync(path.join(rootDir, 'client/chat/apps-workbench-core.js'), 'utf8');
const transcriptionJs = fs.readFileSync(path.join(rootDir, 'client/chat/apps-workbench-transcription.js'), 'utf8');

async function launchBrowser() {
    const attempts = [
        { headless: true },
        { headless: true, channel: 'chrome' },
        { headless: true, channel: 'msedge' }
    ];
    let lastError;
    for (const opts of attempts) {
        try {
            return await chromium.launch(opts);
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError;
}

function buildWorkbenchHtml() {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
${themeCss}
${shellCss}
${appsCss}
html, body { width: 100%; height: 100%; margin: 0; padding: 0; overflow: hidden; }
</style>
</head>
<body class="light-mode">
<section id="apps-workbench-modal" class="main-workspace-view apps-workspace-view" role="region" aria-labelledby="apps-workspace-title">
    <div class="workspace-modal apps-workspace-modal">
        <div class="workspace-modal-header">
            <div>
                <h3 id="apps-workspace-title">音视频转写</h3>
                <p id="apps-workspace-desc">上传音视频，按时间回听和修订，导出文字或字幕。</p>
            </div>
            <div class="apps-workspace-actions">
                <button id="apps-back-btn" class="btn-secondary" type="button">返回应用中心</button>
                <button id="apps-modal-close" class="btn-secondary workspace-modal-close" type="button">关闭</button>
            </div>
        </div>
        <div class="workspace-modal-body apps-workspace-body">
            <div id="apps-home-view" class="apps-home-view hidden">
                <div class="workspace-panel apps-panel">
                    <div id="apps-grid" class="apps-catalog"></div>
                </div>
            </div>
            ${transcriptionHtml}
        </div>
    </div>
</section>
</body>
</html>`;
}

test('音视频转写应用卡片图标与公文写作区分且拥有独立配色', async () => {
    const regMatch = appsCoreJs.match(/const PIVOT_APP_REGISTRY = \[[\s\S]*?\n\];/);
    const svgMatch = appsCoreJs.match(/function getAppIconSvg\(icon\) \{[\s\S]*?\n\}/);
    assert.ok(regMatch, '应能读取 PIVOT_APP_REGISTRY 定义');
    assert.ok(svgMatch, '应能读取 getAppIconSvg 定义');

    const browser = await launchBrowser();
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        await page.setContent(buildWorkbenchHtml());
        const result = await page.evaluate(({ regCode, svgCode }) => {
            const factory = new Function(`${regCode}\n${svgCode}\nreturn { PIVOT_APP_REGISTRY, getAppIconSvg };`);
            const { PIVOT_APP_REGISTRY, getAppIconSvg } = factory();
            const official = PIVOT_APP_REGISTRY.find(item => item.id === 'official-writing');
            const transcription = PIVOT_APP_REGISTRY.find(item => item.id === 'transcription');
            const ocr = PIVOT_APP_REGISTRY.find(item => item.id === 'ocr');

            const grid = document.getElementById('apps-grid');
            document.getElementById('apps-home-view').classList.remove('hidden');
            [official, ocr, transcription].forEach(app => {
                const card = document.createElement('div');
                card.className = 'app-card';
                const head = document.createElement('div');
                head.className = 'app-card-head';
                const iconEl = document.createElement('div');
                iconEl.className = `app-card-icon app-card-icon-${app.id}`;
                iconEl.dataset.appId = app.id;
                const template = document.createElement('template');
                template.innerHTML = getAppIconSvg(app.icon);
                iconEl.append(template.content.cloneNode(true));
                head.append(iconEl);
                const title = document.createElement('h4');
                title.className = 'app-card-title';
                title.textContent = app.name;
                const desc = document.createElement('p');
                desc.className = 'app-card-desc';
                desc.textContent = app.description;
                card.append(head, title, desc);
                grid.append(card);
            });

            const styleOf = id => {
                const el = grid.querySelector(`[data-app-id="${id}"]`);
                const cs = getComputedStyle(el);
                return { color: cs.color, bg: cs.backgroundImage, svg: el.querySelector('svg')?.outerHTML || '' };
            };
            return {
                officialIcon: official.icon,
                transcriptionIcon: transcription.icon,
                officialStyle: styleOf('official-writing'),
                transcriptionStyle: styleOf('transcription'),
                ocrStyle: styleOf('ocr')
            };
        }, { regCode: regMatch[0], svgCode: svgMatch[0] });

        assert.equal(result.officialIcon, 'file-text');
        assert.equal(result.transcriptionIcon, 'audio-waveform');
        assert.notEqual(result.transcriptionStyle.svg, result.officialStyle.svg, '音视频转写与公文写作 SVG 不应重复');
        assert.notEqual(result.transcriptionStyle.color, result.officialStyle.color, '音视频转写与公文写作图标颜色应有区分');
        assert.notEqual(result.transcriptionStyle.color, result.ocrStyle.color, '音视频转写与文字识别图标颜色应有区分');
        if (process.env.TRANSCRIPTION_SHOT_DIR) {
            fs.mkdirSync(process.env.TRANSCRIPTION_SHOT_DIR, { recursive: true });
            await page.locator('#apps-grid').screenshot({ path: path.join(process.env.TRANSCRIPTION_SHOT_DIR, 'app-cards-compare.png') });
        }
    } finally {
        await browser.close();
    }
});

async function openWorkbench(browser) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(buildWorkbenchHtml());

    await page.evaluate(scriptText => {
        const modules = {};
        const now = new Date('2026-12-09T10:30:00+08:00').toISOString();
        const mockJobs = [
            { id: 'job-1', filename: '2026年度工作部署会议录音.m4a', project: '年度会议', status: 'completed', processed: 18, total: 18, updatedAt: now },
            { id: 'job-2', filename: '项目复盘访谈实录_粤语版.mp4', project: '项目复盘', status: 'partial', processed: 9, total: 12, updatedAt: now }
        ];
        const mockJobDetail = {
            id: 'job-1',
            filename: '2026年度工作部署会议录音.m4a',
            project: '年度会议',
            status: 'completed',
            processed: 18,
            total: 18,
            durationMs: 1842000,
            failed: 0,
            review: 1,
            preview: true,
            ready: true
        };
        const mockSegments = [
            {
                ordinal: 1,
                startMs: 12000,
                endMs: 28500,
                state: 'ready',
                text: '各位同事上午好，今天我们重点同步一下第四季度重点任务的推进节奏。',
                originalText: '各位同事上午好，今天我们重点同步一下第四季度重点任务的推进节奏。',
                reviewNeeded: false,
                revision: 1,
                suggestions: []
            },
            {
                ordinal: 2,
                startMs: 28500,
                endMs: 49000,
                state: 'ready',
                text: '请各部门在下周三前完成匹沃系统的数据核对并提交汇总表。',
                originalText: '请各部门在下周三前完成匹沃系统的数据核对并提交汇总表。',
                reviewNeeded: true,
                revision: 0,
                suggestions: [{ wrong: '匹沃', correct: 'Pivot', project: '年度会议', shared: false }]
            }
        ];
        const mockTerms = [
            { id: 'term-1', wrong: '匹沃', correct: 'Pivot', project: '年度会议', language: 'zh-CN', status: 'personal' },
            { id: 'term-2', wrong: '纪要表', correct: '会议纪要', project: '', language: 'zh-CN', status: 'shared' }
        ];

        window.Pivot = {
            legacy: {
                currentUser: { id: 'user-1' },
                showToast() {},
                renderWorkspacePagination(el) { if (el) el.replaceChildren(); }
            },
            exposeModule(name, api) { modules[name] = api; },
            moduleApi(name) {
                if (name === 'workspaces.apps') {
                    return {
                        setStoredAppsActiveApp() {},
                        setAppsTitle(title, desc) {
                            document.getElementById('apps-workspace-title').textContent = title;
                            document.getElementById('apps-workspace-desc').textContent = desc;
                        }
                    };
                }
                return modules[name];
            },
            api: {
                async fetch(url) {
                    let payload = {};
                    if (url.includes('/capabilities')) {
                        payload = { available: true, languages: ['auto', 'zh-CN', 'yue-HK'], canReview: true };
                    } else if (url.includes('/jobs/job-1/segments')) {
                        payload = { segments: mockSegments, total: mockSegments.length, limit: 20, page: 1 };
                    } else if (url.includes('/jobs/job-1')) {
                        payload = { job: mockJobDetail };
                    } else if (url.includes('/jobs?')) {
                        payload = { jobs: mockJobs, total: mockJobs.length, limit: 20, page: 1 };
                    } else if (url.includes('/dictionary?')) {
                        payload = { terms: mockTerms };
                    }
                    return { ok: true, async json() { return payload; } };
                }
            }
        };
        new Function(scriptText)();
    }, transcriptionJs);

    await page.evaluate(() => window.Pivot.moduleApi('apps.transcription').open());
    await page.waitForSelector('#transcription-jobs tr');
    return page;
}

test('转写上传仅提交一次，列表刷新与上传回包不覆盖详情快照，详情失败可原地重试', async t => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await openWorkbench(browser);
    await page.evaluate(() => {
        const original = window.Pivot.api.fetch;
        const state = window.testState = { posts: 0 };
        window.Pivot.api.fetch = async (url, options) => {
            if (options?.method === 'POST') {
                state.posts++;
                state.filename = options.body.get('file').name;
                await new Promise(resolve => { state.upload = resolve; });
            }
            if (url.includes('segments?')) {
                if (state.fail) throw new Error('模拟连接失败');
                if (!state.details) await new Promise(resolve => { state.details = resolve; });
                const data = await (await original(url)).json();
                data.job = { id: 'job-1', filename: '同一快照.wav', status: 'completed', ready: 2, processed: 2, total: 2 };
                return { ok: true, json: async () => data };
            }
            return original(url, options);
        };
    });
    const action = name => page.locator(`button[data-transcription-action="${name}"]:visible`).first();
    await page.locator('#transcription-file-input').setInputFiles({ name: '测试.wav', mimeType: 'audio/wav', buffer: Buffer.from('音频') });
    await page.locator('#transcription-submit').click();
    await page.waitForFunction(() => Boolean(window.testState.upload));
    await action('refresh').click();
    assert.equal(await page.locator('#transcription-submit').isDisabled(), true);
    assert.equal(await page.locator('#transcription-file-input').isDisabled(), true);
    await page.evaluate(() => document.getElementById('transcription-upload').requestSubmit());
    await action('open').click();
    await page.waitForFunction(() => Boolean(window.testState.details));
    await page.evaluate(() => window.testState.upload());
    await page.waitForFunction(() => !document.getElementById('transcription-submit').disabled);
    assert.deepEqual(await page.evaluate(() => [window.testState.posts, window.testState.filename]), [1, '测试.wav']);
    await page.evaluate(() => window.testState.details());
    await page.waitForSelector('#transcription-segments tr', { timeout: 3000 });
    assert.equal(await page.locator('#transcription-detail-title').textContent(), '同一快照.wav');
    await action('list').click();
    await page.evaluate(() => { window.testState.fail = true; });
    await action('open').click();
    await page.waitForSelector('#transcription-job-status .is-danger');
    assert.equal(await action('export').isDisabled(), true);
    await page.evaluate(() => { window.testState.fail = false; });
    await action('refresh-detail').click();
    await page.waitForSelector('#transcription-segments tr', { timeout: 3000 });
    assert.equal(await action('export').isEnabled(), true);
});

test('保存时锁定整份转写修订，失败保留输入，用户取消离开有效，强制挂起清空', async t => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await openWorkbench(browser);
    await page.evaluate(() => {
        const original = window.Pivot.api.fetch;
        window.Pivot.api.fetch = async (url, options) => {
            if (options?.method === 'PATCH') {
                await new Promise(resolve => { window.finishSave = resolve; });
                return { ok: false, json: async () => ({ error: '修订冲突' }) };
            }
            return original(url, options);
        };
    });
    await page.locator('#transcription-jobs [data-transcription-action="open"]').first().click();
    await page.locator('#transcription-segments [data-transcription-action="edit"]').first().click();
    const field = page.getByLabel('修订文字');
    await field.fill('保留这份草稿');
    await page.getByRole('button', { name: '保存修订' }).click();
    await page.waitForFunction(() => Boolean(window.finishSave));
    assert.equal(await field.isDisabled(), true);
    assert.equal(await page.getByLabel('纠错用途').isDisabled(), true);
    assert.equal(await page.evaluate(() => window.Pivot.moduleApi('apps.transcription').leave()), false);
    await page.evaluate(() => window.finishSave());
    await page.waitForSelector('#transcription-edit textarea:enabled');
    page.once('dialog', dialog => dialog.dismiss());
    assert.equal(await page.evaluate(() => window.Pivot.moduleApi('apps.transcription').leave()), false);
    assert.equal(await field.inputValue(), '保留这份草稿');
    await page.evaluate(() => window.Pivot.moduleApi('apps.transcription').suspend());
    assert.equal(await field.inputValue(), '');
});

test('管理员可切到共享词条末页并撤销最后一项，空末页自动回退', async t => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await openWorkbench(browser);
    await page.evaluate(() => {
        const original = window.Pivot.api.fetch;
        let total = 261;
        window.Pivot.legacy.renderWorkspacePagination = (el, options) => {
            if (el.id === 'transcription-term-pages') window.termPage = options;
        };
        window.Pivot.api.fetch = async (url, options) => {
            if (url.endsWith('/dictionary/261/review') && JSON.parse(options.body).decision === 'disabled') {
                total--;
                return { ok: true };
            }
            if (!url.includes('shared=true')) return original(url, options);
            const pageNumber = Number(new window.URL(url, 'http://localhost').searchParams.get('page'));
            const terms = Array.from({ length: Math.min(20, Math.max(0, total - (pageNumber - 1) * 20)) }, (_, i) => ({
                id: (pageNumber - 1) * 20 + i + 1, wrong: '原词', correct: '新词', project: '项目', language: 'zh-CN', status: 'shared'
            }));
            return { ok: true, json: async () => ({ terms, total, page: pageNumber, limit: 20 }) };
        };
    });
    await page.locator('.transcription-dict-entry-btn').click();
    await page.locator('#transcription-shared-button').click();
    await page.waitForFunction(() => window.termPage?.total === 261);
    await page.evaluate(() => window.termPage.onPageChange(14));
    await page.waitForFunction(() => window.termPage.page === 14);
    const buttons = page.locator('#transcription-terms button');
    page.once('dialog', dialog => dialog.accept());
    await buttons.last().click();
    await page.waitForFunction(() => window.termPage.total === 260 && window.termPage.page === 13);
    assert.equal(await buttons.count(), 20);
    assert.equal(await buttons.last().getAttribute('data-value'), '260');
});

test('音视频转写工作台全高布局、控件对齐、三视图切换、暗色模式与窄屏适配', async () => {
    const browser = await launchBrowser();
    const shotDir = process.env.TRANSCRIPTION_SHOT_DIR || '';
    try {
        const page = await openWorkbench(browser);

        const listMetrics = await page.evaluate(() => {
            const viewRect = document.getElementById('transcription-view').getBoundingClientRect();
            const asideRect = document.querySelector('.transcription-sidebar').getBoundingClientRect();
            const mainRect = document.querySelector('.transcription-main').getBoundingClientRect();
            const filterControls = Array.from(document.querySelectorAll('#transcription-job-filter > input, #transcription-job-filter > select, #transcription-job-filter > button'))
                .map(el => {
                    const r = el.getBoundingClientRect();
                    return { tag: el.tagName, height: Math.round(r.height), centerY: Math.round(r.top + r.height / 2) };
                });
            const headerCells = document.querySelectorAll('.transcription-job-table thead th').length;
            const summaryText = document.getElementById('transcription-list-summary').textContent.trim();
            const firstIndex = document.querySelector('#transcription-jobs tr td:first-child')?.textContent.trim();
            const capState = document.getElementById('transcription-capability').dataset.capabilityState;
            return {
                viewHeight: Math.round(viewRect.height),
                asideRight: Math.round(asideRect.right),
                mainLeft: Math.round(mainRect.left),
                filterControls,
                headerCells,
                summaryText,
                firstIndex,
                capState,
                scrollOverflow: document.documentElement.scrollWidth > window.innerWidth
            };
        });

        assert.ok(listMetrics.viewHeight >= 760, `转写主容器应撑满可用视口高度，实际 ${listMetrics.viewHeight}px`);
        assert.ok(listMetrics.mainLeft >= listMetrics.asideRight, '桌面端应呈左右双栏布局');
        assert.equal(listMetrics.headerCells, 6, '任务表格应包含序号在内的 6 列');
        assert.equal(listMetrics.summaryText, '2 个任务');
        assert.equal(listMetrics.firstIndex, '1');
        assert.equal(listMetrics.capState, 'ready');
        assert.equal(listMetrics.scrollOverflow, false, '桌面端不应出现横向滚动溢出');

        const heights = listMetrics.filterControls.map(item => item.height);
        const centers = listMetrics.filterControls.map(item => item.centerY);
        assert.ok(Math.max(...heights) - Math.min(...heights) <= 2, `筛选控件高度应保持一致，实际：${JSON.stringify(listMetrics.filterControls)}`);
        assert.ok(Math.max(...centers) - Math.min(...centers) <= 2, `筛选控件垂直中心应对齐，实际：${JSON.stringify(listMetrics.filterControls)}`);
        assert.equal(await page.locator('#transcription-view').getByLabel('音频或视频').getAttribute('id'), 'transcription-file-input', '音视频上传控件应与“音频或视频”标签关联');
        assert.equal(await page.locator('#transcription-view').getByRole('button', { name: '管理纠错词表', exact: true }).count(), 1, '侧边栏应展示“管理纠错词表”入口按钮');

        if (shotDir) {
            fs.mkdirSync(shotDir, { recursive: true });
            await page.screenshot({ path: path.join(shotDir, 'transcription-list.png') });
        }

        // 进入任务详情并打开片段修订卡
        await page.click('#transcription-jobs button[data-transcription-action="open"]');
        await page.waitForSelector('#transcription-segments tr');
        await page.click('#transcription-segments tr:nth-child(2) button[data-transcription-action="edit"]');
        await page.waitForSelector('#transcription-edit:not(.hidden)');

        const detailMetrics = await page.evaluate(() => {
            const detailRect = document.getElementById('transcription-detail').getBoundingClientRect();
            const playbackVisible = !document.getElementById('transcription-playback').classList.contains('hidden');
            const hasEditingRow = document.querySelector('#transcription-segments tr[data-ordinal="2"]')?.classList.contains('is-editing');
            const badgeCount = document.querySelectorAll('#transcription-segments .doc-tool-badge').length;
            return {
                detailHeight: Math.round(detailRect.height),
                playbackVisible,
                hasEditingRow,
                badgeCount
            };
        });
        assert.ok(detailMetrics.detailHeight >= 740, `详情页应撑满高度，实际 ${detailMetrics.detailHeight}px`);
        assert.equal(detailMetrics.playbackVisible, true, '应展示原音轨回听条');
        assert.equal(detailMetrics.hasEditingRow, true, '正在修订的片段行应高亮');
        assert.ok(detailMetrics.badgeCount >= 2, '片段复核状态应渲染为语义徽章');

        if (shotDir) {
            await page.screenshot({ path: path.join(shotDir, 'transcription-detail.png') });
        }

        // 返回列表后进入纠错词表
        await page.click('#transcription-edit button[data-transcription-action="close-edit"]');
        await page.click('#transcription-detail button[data-transcription-action="list"]');
        await page.waitForSelector('#transcription-list:not(.hidden)');
        await page.click('button[data-transcription-action="dictionary"]');
        await page.waitForSelector('#transcription-terms tr');

        const dictMetrics = await page.evaluate(() => {
            const activeTab = document.querySelector('#transcription-dictionary .transcription-tab-btn.is-active');
            return {
                activeAction: activeTab?.dataset.transcriptionAction || '',
                ariaPressed: activeTab?.getAttribute('aria-pressed'),
                summary: document.getElementById('transcription-dict-summary').textContent.trim(),
                colCount: document.querySelectorAll('.transcription-dict-table thead th').length
            };
        });
        assert.equal(dictMetrics.activeAction, 'dictionary');
        assert.equal(dictMetrics.ariaPressed, 'true');
        assert.equal(dictMetrics.summary, '2 条词条');
        assert.equal(dictMetrics.colCount, 6);

        if (shotDir) {
            await page.screenshot({ path: path.join(shotDir, 'transcription-dictionary.png') });
        }

        // 切回任务列表并校验暗色主题与窄屏布局
        await page.click('#transcription-dictionary button[data-transcription-action="list"]');
        await page.waitForSelector('#transcription-list:not(.hidden)');
        await page.emulateMedia({ colorScheme: 'dark' });
        const darkBg = await page.evaluate(() => {
            document.body.classList.remove('light-mode');
            document.body.classList.add('dark-mode');
            return getComputedStyle(document.querySelector('.transcription-main')).backgroundColor;
        });
        assert.notEqual(darkBg, 'rgb(255, 255, 255)', '暗色模式下任务主面板不应残留硬编码白色背景');

        if (shotDir) {
            await page.screenshot({ path: path.join(shotDir, 'transcription-dark.png') });
        }

        await page.setViewportSize({ width: 390, height: 844 });
        const mobileMetrics = await page.evaluate(() => {
            const asideRect = document.querySelector('.transcription-sidebar').getBoundingClientRect();
            const mainRect = document.querySelector('.transcription-main').getBoundingClientRect();
            const dictBtnRect = document.querySelector('button[data-transcription-action="dictionary"]').getBoundingClientRect();
            return {
                stacked: mainRect.top >= asideRect.bottom - 2,
                buttonInsideSidebar: dictBtnRect.bottom <= asideRect.bottom + 1 && dictBtnRect.bottom <= mainRect.top + 1,
                overflow: document.documentElement.scrollWidth > window.innerWidth
            };
        });
        assert.equal(mobileMetrics.stacked, true, '窄屏下侧边表单与任务列表应改为纵向堆叠');
        assert.equal(mobileMetrics.buttonInsideSidebar, true, '窄屏下侧边栏底部“管理纠错词表”按钮不得溢出并被任务列表遮挡');
        assert.equal(mobileMetrics.overflow, false, '窄屏下页面不应出现视口级横向溢出');
        await page.locator('#transcription-view').getByRole('button', { name: '管理纠错词表', exact: true }).click();
        await page.waitForSelector('#transcription-dictionary:not(.hidden)');
    } finally {
        await browser.close();
    }
});

test('生产环境缓存旧版转写模板时自动自愈升级为新版双栏布局并展示空状态引导', async () => {
    const browser = await launchBrowser();
    const shotDir = process.env.TRANSCRIPTION_SHOT_DIR || '';
    const legacyMarkup = `
        <div id="transcription-view" class="hidden">
            <section id="transcription-list" class="workspace-panel">
                <form id="transcription-upload" class="workspace-toolbar">
                    <label class="doc-tool-field"><span>音频或视频</span><input class="form-input" type="file" name="file" required></label>
                    <label class="doc-tool-field"><span>识别语言</span><select name="language" class="form-input" required></select></label>
                    <label class="doc-tool-field"><span>项目词表</span><input name="project" class="form-input" type="text"></label>
                    <button id="transcription-submit" class="btn-primary" type="submit" disabled>开始转写</button>
                </form>
                <p id="transcription-capability" role="status">正在检查语音服务…</p>
                <form id="transcription-job-filter" class="workspace-toolbar">
                    <input class="form-input" name="search" type="search" placeholder="搜索文件名或项目">
                    <select class="form-input" name="status"><option value="">全部状态</option></select>
                    <button class="btn-secondary" type="submit">查询</button>
                    <button class="btn-secondary" type="button" data-transcription-action="refresh">刷新</button>
                    <button class="btn-secondary" type="button" data-transcription-action="dictionary">纠错词表</button>
                </form>
                <div class="table-container workspace-table-wrap">
                    <table class="data-table compact-table">
                        <thead><tr><th>文件</th><th>状态</th><th>进度</th><th>更新时间</th><th>操作</th></tr></thead>
                        <tbody id="transcription-jobs"></tbody>
                    </table>
                </div>
                <div id="transcription-job-pages" class="workspace-pagination"></div>
            </section>
            <section id="transcription-detail" class="workspace-panel hidden"></section>
            <section id="transcription-dictionary" class="workspace-panel hidden"></section>
        </div>
    `;
    try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const html = buildWorkbenchHtml().replace(transcriptionHtml, legacyMarkup);
        await page.setContent(html);

        await page.evaluate(({ scriptText, templateHtml }) => {
            const modules = {};
            window.Pivot = {
                html: {
                    setHtml(target, markup) {
                        const template = document.createElement('template');
                        template.innerHTML = markup;
                        target.replaceChildren(template.content.cloneNode(true));
                    }
                },
                legacy: {
                    currentUser: { id: 'user-1' },
                    showToast() {},
                    renderWorkspacePagination(el) { if (el) el.replaceChildren(); }
                },
                exposeModule(name, api) { modules[name] = api; },
                moduleApi(name) {
                    if (name === 'workspaces.apps') {
                        return {
                            setStoredAppsActiveApp() {},
                            setAppsTitle(title, desc) {
                                document.getElementById('apps-workspace-title').textContent = title;
                                document.getElementById('apps-workspace-desc').textContent = desc;
                            }
                        };
                    }
                    return modules[name];
                },
                api: {
                    async fetch(url) {
                        if (url === '/chat/partials/workspaces/apps-transcription.html') return { ok: true, text: async () => templateHtml };
                        const payload = url.includes('/capabilities')
                            ? { available: true, languages: ['auto', 'zh-CN', 'yue-HK'], canReview: false }
                            : { jobs: [], total: 0, limit: 20, page: 1 };
                        return { ok: true, async json() { return payload; } };
                    }
                }
            };
            new Function(scriptText)();
        }, { scriptText: transcriptionJs, templateHtml: transcriptionHtml });

        await page.evaluate(() => window.Pivot.moduleApi('apps.transcription').open());
        await page.waitForSelector('.transcription-empty-state');

        const upgraded = await page.evaluate(() => {
            const asideRect = document.querySelector('.transcription-sidebar')?.getBoundingClientRect();
            const mainRect = document.querySelector('.transcription-main')?.getBoundingClientRect();
            const searchRect = document.querySelector('#transcription-job-filter input[name="search"]')?.getBoundingClientRect();
            const queryRect = document.querySelector('#transcription-job-filter button[type="submit"]')?.getBoundingClientRect();
            return {
                layoutVersion: document.getElementById('transcription-view')?.dataset.layoutVersion,
                hasDropzone: Boolean(document.getElementById('transcription-dropzone')),
                thCount: document.querySelectorAll('.transcription-job-table thead th').length,
                twoColumns: Boolean(asideRect && mainRect && mainRect.left >= asideRect.right),
                filterAligned: Boolean(searchRect && queryRect && Math.abs(searchRect.height - queryRect.height) <= 2 && searchRect.width < 320),
                emptyTitle: document.querySelector('.transcription-empty-title')?.textContent.trim()
            };
        });

        assert.equal(upgraded.layoutVersion, '3');
        assert.equal(upgraded.hasDropzone, true);
        assert.equal(upgraded.thCount, 6);
        assert.equal(upgraded.twoColumns, true, '旧版缓存模板应被自动升级为左右双栏布局');
        assert.equal(upgraded.filterAligned, true, '筛选输入框不应被撑满 100% 宽度且需与按钮等高');
        assert.equal(upgraded.emptyTitle, '暂无匹配任务');
        assert.equal(await page.locator('#transcription-view').getByLabel('音频或视频').getAttribute('id'), 'transcription-file-input', '自愈升级后的音视频上传控件也应与“音频或视频”标签关联');

        if (shotDir) {
            fs.mkdirSync(shotDir, { recursive: true });
            await page.screenshot({ path: path.join(shotDir, 'transcription-empty-upgraded.png') });
        }
    } finally {
        await browser.close();
    }
});
