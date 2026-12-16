/* global document, Event, sessionStorage, window -- Playwright 浏览器端执行上下文全局变量 */
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const XLSX = require('@e965/xlsx');
const Sqlite = require('better-sqlite3');
const { spawnSync } = require('node:child_process');
const { expect, test } = require('@playwright/test');
const { prepareGoalTestModel } = require('../helpers/agent-goal-e2e-model');

if (process.env.PIVOT_E2E_DEBUG === 'true') {
    test.beforeEach(({ page }) => {
        page.on('pageerror', error => console.error(`[pageerror] ${error.stack || error.message}`));
        page.on('console', message => {
            if (message.type() === 'error') console.error(`[browser] ${message.text()}`);
        });
    });
}

async function ensureBrowserSession(page) {
    await page.goto('/chat', { waitUntil: 'domcontentloaded' });
    const app = page.locator('#app');
    try {
        await expect(app).toBeVisible({ timeout: 8_000 });
        return;
    } catch (_) {
        // Cookie 登录失败或未完成时，回退到真实登录表单。
    }
    await expect(page.locator('#username')).toBeVisible({ timeout: 8_000 });
    if (await page.locator('#username').isVisible()) {
        await page.locator('#username').fill('admin');
        await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
        await page.locator('#auth-submit').click();
    }
    await expect(page.locator('#auth-container')).toBeHidden({ timeout: 15_000 });
    await expect(app).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat'));
}

async function expectDataAnalysisSidebarNavigationLayout(page) {
    const menuItems = await page.locator('.data-analysis-tabs .data-analysis-tab').evaluateAll(items => items.map(item => {
        const rect = item.getBoundingClientRect();
        return {
            tab: item.dataset.dataAnalysisTab,
            left: rect.left,
            width: rect.width,
            display: window.getComputedStyle(item).display,
            hasSecondaryButtonStyle: item.classList.contains('btn-secondary')
        };
    }));
    const overviewMenuItem = menuItems.find(item => item.tab === 'overview');
    expect(overviewMenuItem).toBeTruthy();
    for (const item of menuItems) {
        expect(item.display).toBe('flex');
        expect(item.hasSecondaryButtonStyle).toBe(false);
        expect(Math.abs(item.left - overviewMenuItem.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(item.width - overviewMenuItem.width)).toBeLessThanOrEqual(1);
    }
}

test.describe('Pivot browser smoke', () => {
    for (const native of [false, true, 'server']) test(native === 'server' ? '浏览器无中文包时两个语音按钮经部署内服务器正常工作' : native ? '桌面语音绕过浏览器中文语音包并贯通连续对话' : '语音按钮贯通本地识别、两轮模型对话、朗读及停止', async ({ page }) => {
        await page.addInitScript(useNative => {
            window.__voiceTest = { spoken: [], stopped: 0, active: null };
            class Recognition {
                constructor() { this.processLocally = false; }
                static available() { return Promise.resolve('available'); }
                start() { window.__voiceTest.active = this; setTimeout(() => this.onstart?.(), 0); }
                abort() { }
            }
            Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: Recognition });
            if (useNative === true) {
                Recognition.available = () => Promise.resolve('unavailable');
                let listener;
                window.pivotDesktop = {
                    getVoiceRecognitionStatus: async () => ({ available: true, languages: ['zh-CN'] }),
                    onVoiceRecognitionEvent(callback) { listener = callback; return () => { listener = null; }; },
                    async startVoiceRecognition(input) {
                        const active = {
                            onresult(event) {
                                listener?.({ id: input.id, type: 'result', text: event.results[0][0].transcript });
                            }
                        };
                        window.__voiceTest.active = active;
                        listener?.({ id: input.id, type: 'started' });
                        return { success: true };
                    },
                    async stopVoiceRecognition() { window.__voiceTest.stopped++; }
                };
            }
            if (useNative === 'server') {
                Recognition.available = () => Promise.resolve('unavailable');
                const node = () => ({ connect() { }, disconnect() { } });
                Object.defineProperty(window, 'AudioContext', {
                    configurable: true, value: class {
                        constructor() { this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => { } }; }
                        createMediaStreamSource() { return node(); }
                        createGain() { return { ...node(), gain: { value: 0 } }; }
                        resume() { return Promise.resolve(); }
                        close() { return Promise.resolve(); }
                    }
                });
                Object.defineProperty(window, 'AudioWorkletNode', {
                    configurable: true, value: class {
                        constructor() {
                            this.port = {};
                            window.__voiceTest.active = {
                                onresult: () => {
                                    this.port.onmessage({ data: new Float32Array(8000).fill(0.1) });
                                    this.port.onmessage({ data: new Float32Array(16000).fill(0) });
                                }
                            };
                        }
                        connect() { } disconnect() { }
                    }
                });
            }
            Object.defineProperty(window.navigator, 'mediaDevices', {
                configurable: true, value: {
                    getUserMedia: async () => ({ getTracks: () => [{ stop() { window.__voiceTest.stopped++; } }] })
                }
            });
            if (useNative === true) {
                Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
                Object.defineProperty(window.navigator, 'mediaDevices', { configurable: true, value: undefined });
            }
            Object.defineProperty(window, 'speechSynthesis', {
                configurable: true, value: {
                    getVoices: () => [{ name: 'Test local', lang: 'zh-CN', localService: true }],
                    cancel() { }, speak(utterance) { window.__voiceTest.spoken.push(utterance.text); setTimeout(() => utterance.onend?.(), 0); }
                }
            });
            Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, value: class { constructor(text) { this.text = text; } } });
        }, native);
        let transcriptions = 0;
        if (native === 'server') {
            await page.route('**/api/chat/voice-recognition', route => route.fulfill({
                contentType: 'application/json',
                body: JSON.stringify({ available: true, languages: ['zh-CN'], thirdPartyForwarding: false, audioRetention: 'none' })
            }));
            await page.route('**/api/chat/voice-transcriptions', route => {
                const input = route.request().postDataJSON();
                expect(input.language).toBe('zh-CN');
                expect(Buffer.from(input.audioBase64, 'base64').subarray(0, 4).toString()).toBe('RIFF');
                const text = ['语音草稿测试', '解释一下四季形成的原因', '继续刚才的话题'][transcriptions++];
                return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, text }) });
            });
        } else {
            await page.route('**/api/chat/voice-recognition', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ available: false, reason: '测试浏览器本地路径' }) }));
        }
        await ensureBrowserSession(page);
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const name = `Voice e2e ${Date.now()}`;
        expect((await page.request.post('/api/models', {
            headers: { 'x-csrf-token': csrf },
            data: { name, url: process.env.E2E_MODEL_URL, model_name: 'voice-e2e', supports_vision: 1 }
        })).ok()).toBeTruthy();
        const models = await (await page.request.get('/api/models?limit=100')).json();
        const model = models.data.find(item => item.name === name);
        const originalDefault = models.data.find(item => Number(item.is_default) === 1);
        await page.request.put('/api/settings/default-model', { headers: { 'x-csrf-token': csrf }, data: { default_model_id: model.id } });
        await page.reload();
        await ensureBrowserSession(page);
        await expect(page.locator('#model-selector')).toHaveValue(String(model.id));
        await page.locator('#chat-voice-input').click();
        await page.waitForFunction(() => !!window.__voiceTest.active?.onresult);
        await page.evaluate(() => window.__voiceTest.active.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '语音草稿测试' } }] }));
        await expect(page.locator('#user-input')).toHaveValue('语音草稿测试');
        if (native !== 'server') await page.locator('#chat-voice-input').click();
        await page.locator('#user-input').fill('');
        const requests = [];
        page.on('request', request => { if (new URL(request.url()).pathname === '/api/chat') requests.push(request.postDataJSON()); });
        await page.locator('#chat-realtime-voice').click();
        await expect(page.locator('#chat-realtime-voice')).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('#chat-voice-status')).toContainText('正在聆听');
        if (native === true) {
            for (const width of [1280, 390]) {
                await page.setViewportSize({ width, height: 844 });
                if (width === 390 && !await page.locator('.sidebar').evaluate(element => element.classList.contains('collapsed'))) await page.locator('#sidebar-mobile-close-btn').click();
                await expect(page.locator('#chat-voice-status')).toBeVisible();
                await expect.poll(async () => (await page.locator('#chat-voice-status').boundingBox())?.width || 0).toBeGreaterThan(200);
                const statusBounds = await page.locator('#chat-voice-status').boundingBox();
                expect(statusBounds.x).toBeGreaterThanOrEqual(0);
                expect(statusBounds.x + statusBounds.width).toBeLessThanOrEqual(width + 1);
                await page.screenshot({ path: path.resolve(__dirname, '../../output/voice-status-' + width + '.png') });
            }
            await page.setViewportSize({ width: 1280, height: 844 });
        }
        const say = async text => {
            await page.evaluate(value => window.__voiceTest.active.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: value } }] }), text);
            await expect(page.locator('#send-btn')).toBeVisible();
        };
        await say('解释一下四季形成的原因');
        await expect.poll(() => page.evaluate(() => window.__voiceTest.spoken.length)).toBeGreaterThan(0);
        await page.waitForTimeout(120);
        await say('继续刚才的话题');
        await expect.poll(() => requests.length).toBe(2);
        expect(requests[0].content).toBe('解释一下四季形成的原因');
        expect(requests[1].voiceHistory.some(item => item.content === requests[0].content)).toBe(true);
        await expect.poll(() => page.evaluate(() => window.__voiceTest.spoken.length)).toBeGreaterThan(1);
        await page.locator('#chat-realtime-voice').click();
        await expect(page.locator('#chat-realtime-voice')).toHaveAttribute('aria-pressed', 'false');
        await expect(page.locator('#chat-voice-status')).toBeHidden();
        expect(await page.evaluate(() => window.__voiceTest.stopped)).toBeGreaterThanOrEqual(2);
        const detail = await (await page.request.get(`/api/sessions/${requests[0].sessionId}`)).json();
        expect(detail.messages || []).toHaveLength(0);
        if (originalDefault?.id) {
            await page.request.put('/api/settings/default-model', { headers: { 'x-csrf-token': csrf }, data: { default_model_id: originalDefault.id } }).catch(() => { });
        }
        if (native === 'server') expect(transcriptions).toBe(3);
    });

    test('浏览器真实音频工作线程经 HTTP 和服务器实际引擎识别合成中文音频', async ({ page }) => {
        test.setTimeout(60_000);
        test.skip(process.platform !== 'win32', '本用例验证 Windows 本地语音引擎');
        const source = [
            "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Add-Type -AssemblyName System.Speech",
            '$voiceSynth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
            "$voiceName = $voiceSynth.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'zh-CN' } | Select-Object -First 1",
            '$voiceSynth.SelectVoice($voiceName.VoiceInfo.Name)',
            '$voiceBytes = New-Object System.IO.MemoryStream',
            '$voiceSynth.SetOutputToWaveStream($voiceBytes)',
            "$voiceSynth.Speak('你好，这是一个本地语音测试。')",
            '$voiceSynth.SetOutputToNull(); $voiceSynth.Dispose()',
            '[Console]::Out.WriteLine([Convert]::ToBase64String($voiceBytes.ToArray())); $voiceBytes.Dispose()'
        ].join('\n');
        const generated = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
            { windowsHide: true, encoding: 'utf8', timeout: 15000 });
        expect(generated.status).toBe(0);
        // 此机器的 PowerShell 退出时可能在 stdout 追加一条原生诊断；不能把它交给 atob。
        const audioBase64 = generated.stdout.replace(/(?:\r?\n\[0x[0-9a-f]+\] ANOMALY: use of REX\.w is meaningless \(default operand size is 64\))+(?:\r?\n)?\s*$/i, '').trim();
        expect(audioBase64).toMatch(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
        expect(Buffer.from(audioBase64, 'base64').subarray(0, 4).toString('ascii')).toBe('RIFF');
        await page.addInitScript(base64 => {
            window.__syntheticVoiceEvents = [];
            const record = message => window.__syntheticVoiceEvents.push(message);
            const NativeAudioContext = window.AudioContext;
            window.AudioContext = class extends NativeAudioContext {
                constructor(options = {}) { super({ ...options, sinkId: { type: 'none' } }); }
                async resume() {
                    record(this.__pivotCapture ? 'capture-resuming' : 'source-resuming');
                    await super.resume();
                    record(this.__pivotCapture ? 'capture-resumed' : 'source-resumed');
                    if (this.__pivotCapture && window.__playSyntheticSpeech) {
                        const play = window.__playSyntheticSpeech;
                        window.__playSyntheticSpeech = null;
                        setTimeout(() => { record('source-started'); play(); }, 200);
                    }
                }
            };
            const NativeAudioWorkletNode = window.AudioWorkletNode;
            window.AudioWorkletNode = class extends NativeAudioWorkletNode {
                constructor(context, name, options) {
                    super(context, name, options);
                    if (name === 'pivot-voice-capture') { context.__pivotCapture = true; record('capture-created'); }
                }
            };
            Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: undefined });
            Object.defineProperty(window, 'webkitSpeechRecognition', { configurable: true, value: undefined });
            Object.defineProperty(window.navigator.mediaDevices, 'getUserMedia', {
                configurable: true, value: async () => {
                    record('stream-requested');
                    const context = new window.AudioContext();
                    const bytes = Uint8Array.from(window.atob(base64), value => value.charCodeAt(0));
                    const buffer = await context.decodeAudioData(bytes.buffer);
                    record('audio-decoded');
                    const sound = context.createBufferSource(); sound.buffer = buffer;
                    const output = context.createMediaStreamDestination(); sound.connect(output);
                    await context.resume();
                    window.__playSyntheticSpeech = () => sound.start();
                    // 合成轨道没有麦克风驱动；避免浏览器对设备约束的未决请求阻塞测试。
                    output.stream.getTracks()[0].applyConstraints = async () => { };
                    const stop = output.stream.getTracks()[0].stop.bind(output.stream.getTracks()[0]);
                    output.stream.getTracks()[0].stop = () => { stop(); void context.close(); };
                    record('stream-ready');
                    return output.stream;
                }
            });
        }, audioBase64);
        await ensureBrowserSession(page);
        const status = await (await page.request.get('/api/chat/voice-recognition')).json();
        expect(status.available).toBe(true);
        expect(status.thirdPartyForwarding).toBe(false);
        await page.evaluate(() => {
            const target = document.getElementById('toast-container');
            if (target) new window.MutationObserver(() => {
                const text = target.textContent?.trim();
                if (text) window.__syntheticVoiceEvents.push(`提示:${text.slice(0, 200)}`);
            }).observe(target, { childList: true, subtree: true, characterData: true });
        });
        const request = page.waitForResponse(response => response.url().endsWith('/api/chat/voice-transcriptions'), { timeout: 35_000 });
        await page.locator('#chat-voice-input').click();
        let recognized;
        try { recognized = await request; }
        catch (error) {
            const events = await page.evaluate(() => window.__syntheticVoiceEvents || []);
            throw new Error(`未收到语音请求，音频阶段：${events.join(', ') || '未请求录音'}；${error.message}`);
        }
        expect(recognized.ok()).toBe(true);
        const data = await recognized.json();
        expect(data.provider).toBe('server_windows_speech');
        expect(data.audioRetention).toBe('none');
        expect(data.text).toContain('你好');
        await expect(page.locator('#user-input')).toHaveValue(data.text);
        await expect(page.locator('#chat-voice-input')).toHaveAttribute('aria-pressed', 'false');
    });

    test('自动记忆融入聊天并保留可用的个人设置开关', async ({ page }) => {
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await ensureBrowserSession(page);
        await expect(page.locator('#chat-memory-menu')).toHaveCount(0);
        await expect(page.locator('#chat-memory-intent-modal')).toHaveCount(0);
        await page.evaluate(() => window.Pivot.moduleApi('chat.memoryActions').openChatMemoryManagement());
        const toggle = page.locator('#long-term-memory-toggle');
        await expect(toggle).toBeVisible();
        await expect(page.locator('#tab-content-memories')).toContainText('无需手动保存或逐条确认');
        await expect(toggle).toBeChecked();
        const save = page.waitForResponse(response => response.url().endsWith('/api/memories/settings') && response.request().method() === 'PUT');
        await toggle.uncheck();
        expect((await (await save).json()).enabled).toBe(false);
        const restore = page.waitForResponse(response => response.url().endsWith('/api/memories/settings') && response.request().method() === 'PUT');
        await toggle.check();
        expect((await (await restore).json()).enabled).toBe(true);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat'));
        await expect(page.locator('#user-input')).toBeVisible();
        expect(errors).toEqual([]);
    });

    test('login form establishes a browser session and reveals the authenticated workspace', async ({ page }) => {
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#auth-container')).toBeVisible();
        await page.locator('#username').fill('admin');
        await page.locator('#password').fill(process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123');
        await page.locator('#auth-submit').click();
        await expect(page.locator('#auth-container')).toBeHidden();
        await expect(page.locator('#app')).toBeVisible();
        await expect(page.locator('#user-info')).toContainText(/admin|管理员/i);
    });

    test('对话页模型统计样式来自首屏消息壳，而不是设置工作区 CSS', async ({ page }) => {
        await ensureBrowserSession(page);
        const stats = page.locator('#message-container .message-stats').first();
        await expect(stats).toHaveCount(0);
        await page.evaluate(() => {
            const container = document.getElementById('message-container');
            const message = document.createElement('div');
            message.className = 'message assistant';
            message.innerHTML = `
                <div class="avatar">✦</div>
                <div class="message-content">
                    <div class="text-body"><p>样式回归测试消息</p></div>
                    <div class="message-footer">
                        <div class="message-stats">
                            <span class="stat-item stat-model">◈chatgpt-5.5</span>
                            <span class="stat-item">◷10.0s</span>
                            <span class="stat-item">◈305 Tokens</span>
                            <span class="stat-item">↯30.4 t/s</span>
                        </div>
                    </div>
                </div>`;
            container.appendChild(message);
        });
        const renderedStats = page.locator('#message-container .message-stats').last();
        await expect(renderedStats).toBeVisible();
        await expect.poll(() => renderedStats.evaluate(element => {
            const style = window.getComputedStyle(element);
            const model = window.getComputedStyle(element.querySelector('.stat-model'));
            return ['flex', 'inline-flex'].includes(style.display)
                && style.flexWrap === 'wrap'
                && model.borderRadius === '6px'
                && model.height === '20px'
                && model.backgroundColor !== 'rgba(0, 0, 0, 0)'
                && model.maxWidth === '180px';
        })).toBe(true);
    });

    test('对话列表可被真实鼠标滚轮滚动，触底后自动继续加载下一页', async ({ page }) => {
        let appendCount = 0;
        await page.route('**/api/sessions?*', async route => {
            const url = new URL(route.request().url());
            const isAppend = Boolean(url.searchParams.get('cursor') || url.searchParams.get('page') === '2');
            if (isAppend) {
                appendCount++;
                return route.fulfill({
                    contentType: 'application/json',
                    body: JSON.stringify({
                        data: Array.from({ length: 5 }, (_, i) => ({
                            id: 9900 + (appendCount * 10) + i,
                            title: `滚动加载会话 ${appendCount}-${i + 1}`,
                            updated_at: new Date().toISOString()
                        })),
                        hasMore: appendCount < 5,
                        cursor: `mock-cursor-page-${appendCount + 1}`
                    })
                });
            }
            return route.fulfill({
                contentType: 'application/json',
                body: JSON.stringify({
                    data: Array.from({ length: 35 }, (_, i) => ({
                        id: 9800 + i,
                        title: `初始会话 ${i + 1}`,
                        updated_at: new Date().toISOString()
                    })),
                    hasMore: true,
                    cursor: 'mock-cursor-page-2'
                })
            });
        });
        await ensureBrowserSession(page);
        const list = page.locator('#session-list');
        await expect(list).toBeVisible();
        await page.evaluate(() => document.body.classList.add('pivot-desktop-runtime'));
        await expect.poll(() => list.evaluate(element => {
            const style = window.getComputedStyle(element);
            return {
                clientHeight: element.clientHeight,
                scrollHeight: element.scrollHeight,
                isScrollable: ['auto', 'scroll'].includes(style.overflowY),
                minHeight: style.minHeight
            };
        })).toMatchObject({ isScrollable: true, minHeight: '0px' });
        const initialMetrics = await list.evaluate(element => ({
            clientHeight: element.clientHeight,
            scrollHeight: element.scrollHeight
        }));
        if (initialMetrics.scrollHeight > initialMetrics.clientHeight) {
            await list.hover();
            await page.mouse.wheel(0, 80);
            await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
        }
        if (await list.locator('.session-item').count() > 0) {
            const before = await list.locator('.session-item').count();
            await list.hover();
            await page.mouse.wheel(0, 4_000);
            await expect.poll(() => list.locator('.session-item').count()).toBeGreaterThan(before);
        }
    });

    test('计划任务可进入持续目标和通知设置并返回原入口', async ({ page }) => {
        await ensureBrowserSession(page);
        await prepareGoalTestModel(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench({ tab: 'schedules' }));
        const more = page.locator('#automation-schedule-more summary');
        await more.click();
        await page.locator('[data-automation-jump="channels"]').click();
        await expect(page.locator('#agent-channels-panel')).toBeVisible();
        await page.locator('#agent-modal-close').click();
        await more.click();
        await page.locator('[data-automation-jump="goals"]').click();
        await expect(page.locator('#agent-goals-panel')).toBeVisible();
        await page.locator('#agent-goal-create').click();
        await expect(page.locator('#agent-goal-editor')).toBeVisible();
        await expect(page.locator('#agent-goal-model')).not.toHaveValue('');
        await page.locator('#agent-goal-cancel').click();

        await page.locator('#agent-modal-close').click();
        await expect(page.locator('#automation-schedules-panel')).toBeVisible();
        await expect(page.locator('#agent-workbench-modal')).toBeHidden();
    });

    test('自动化页头直达技能管理并返回原页面，自主任务表单可选用技能', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench({ tab: 'workflows' }));
        const assets = page.locator('#agent-dag-workbench-modal');
        const runs = page.locator('#agent-workbench-modal');
        const nav = page.locator('.agent-harness-nav-tabs');
        const skills = page.locator('[data-agent-harness-section="skills"]');
        for (const { section, shell, heading } of [
            { section: 'workflows', shell: assets, heading: '工作流' },
            { section: 'schedules', shell: assets, heading: '计划任务' },
            { section: 'tasks', shell: runs, heading: '运行记录' }
        ]) {
            if (section !== 'workflows') await assets.getByRole('tab', { name: heading, exact: true }).click();
            await shell.getByRole('button', { name: '技能管理', exact: true }).click();
            await expect(page.locator('#agent-workspace-title')).toHaveText('技能管理');
            await expect(skills).toBeVisible();
            await expect(nav).toBeHidden();
            await expect(runs.getByRole('button', { name: '技能管理', exact: true })).toHaveCount(0);
            if (section === 'workflows') {
                await expect(page.locator('#agent-refresh-btn')).toBeHidden();
                await page.locator('#agent-harness-skills-refresh').click();
                await expect(skills).toBeVisible();
                await expect(nav).toBeHidden();
                await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench({ restore: true }));
                await expect(page.locator('#agent-workspace-title')).toHaveText('技能管理');
                await expect(skills).toBeVisible();
                await expect(nav).toBeHidden();
            }
            await runs.getByRole('button', { name: '返回', exact: true }).click();
            await expect(shell.getByRole('tab', { name: heading, exact: true })).toHaveAttribute('aria-selected', 'true');
            await expect(shell.getByRole('button', { name: '技能管理', exact: true })).toBeVisible();
        }

        await page.locator('#task-create-open-btn').click();
        const composer = page.locator('#agent-task-editor-modal');
        await expect(composer).toBeVisible();
        await expect(composer.locator('#agent-skill-select')).toBeVisible();
        await expect(composer.getByRole('button', { name: /管理技能|技能管理/ })).toHaveCount(0);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench({
            tab: 'workbench', subview: 'governance', harnessSection: 'profile'
        }));
        await expect(nav.getByRole('tab', { name: '个人档案' })).toBeVisible();
    });

    test('计划编辑器保留技能版本和网络配置，并展示工作流发布策略', async ({ page }) => {
        await page.route('**/api/agents/schedules', route => route.fulfill({ json: { data: [{
            id: 9101, name: '资料复核计划', goal: '复核合成资料', status: 'paused', model_id: null, frequency: 'daily',
            run_config: { skillId: 'fixture-skill', skillReference: { releaseId: '88', version: '1.0.1', digest: 'fixture' },
                modelRouter: 'auto-cost', networkPolicy: { allowed_origins: ['https://example.com'] } }
        }] } }));
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench({ tab: 'schedules' }));
        await page.locator('[data-automation-schedule-edit="9101"]').click();
        const editor = page.locator('#agent-schedule-editor-modal');
        await expect(editor.locator('#agent-schedule-editor-skill option:checked')).toHaveText('fixture-skill · v1.0.1（已选）');
        await expect(editor.locator('#agent-schedule-editor-run-config')).toContainText('https://example.com');
        await expect(editor.locator('#agent-schedule-editor-run-config')).toContainText('成本优先');
        await editor.locator('#agent-schedule-editor-cancel').click();
        await page.locator('#automation-new-schedule-btn').click();
        await editor.locator('#agent-schedule-editor-source').selectOption('workflow');
        await expect(editor.locator('#agent-schedule-editor-version')).toBeVisible();
        await expect(editor.locator('#agent-schedule-editor-version option')).toHaveText(['跟随可用发布版', '固定当前可用发布版']);
    });

    test('个人档案偏好编辑器以标签管理工作习惯、任务和工具，并适配窄屏', async ({ page }) => {
        await page.setViewportSize({ width: 1920, height: 800 });
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel({ tab: 'memories' }));
        await page.locator('[data-automation-jump="profile"]').click();
        await expect(page.locator('#agent-profile-preferences-editor')).toBeVisible();
        await expect.poll(() => page.locator('.agent-profile-preference-grid').evaluate(element => window.getComputedStyle(element).gridTemplateColumns)).toMatch(/^[\d.]+px [\d.]+px [\d.]+px$/);

        const habitInput = page.locator('#agent-profile-work-habits-input');
        await habitInput.fill('先给出可执行结论');
        await habitInput.press('Enter');
        await expect(page.locator('#agent-profile-work-habits')).toContainText('先给出可执行结论');
        await expect(page.locator('#agent-profile-tools-suggestions')).toBeVisible();
        await expect.poll(() => page.locator('#agent-control-plane').evaluate(element => element.scrollHeight <= element.clientHeight)).toBe(true);
        await page.screenshot({ path: path.join(process.cwd(), 'test-results', 'agent-profile-preferences-desktop.png'), fullPage: true });

        await page.setViewportSize({ width: 640, height: 900 });
        await expect.poll(() => page.locator('.agent-profile-preference-grid').evaluate(element => window.getComputedStyle(element).gridTemplateColumns)).toMatch(/^[\d.]+px$/);
        await page.screenshot({ path: path.join(process.cwd(), 'test-results', 'agent-profile-preferences-mobile.png'), fullPage: true });
    });

    test('组织管理员可在 Agent 控制台编辑受限协作角色策略', async ({ page }) => {
        const policies = {
            researcher: { id: 'researcher-org-v1', toolPolicy: 'builtin_only', approvalPolicy: 'approve_all_mcp', maxSteps: 12, maxTokenBudget: 30000 },
            analyst: { id: 'analyst-org-v1', toolPolicy: 'builtin_only', approvalPolicy: 'approve_all_mcp', maxSteps: 12, maxTokenBudget: 30000 },
            reviewer: { id: 'reviewer-org-v1', toolPolicy: 'builtin_only', approvalPolicy: 'approve_all_mcp', maxSteps: 8, maxTokenBudget: 20000 },
            writer: { id: 'writer-org-v1', toolPolicy: 'builtin_only', approvalPolicy: 'approve_all_mcp', maxSteps: 8, maxTokenBudget: 20000 }
        };
        let saved = null;
        await page.route('**/api/agents/delegation/role-policies', async route => {
            if (route.request().method() === 'PUT') {
                saved = route.request().postDataJSON();
                await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, data: { organizationId: 1, policies: { ...policies, ...saved.policies } } }) });
                return;
            }
            await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { organizationId: 1, policies } }) });
        });
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.({ tab: 'workbench', subview: 'governance' }));
        await expect(page.locator('#agent-workbench-modal')).toBeVisible({ timeout: 15_000 });
        const policyTab = page.locator('[data-agent-harness-nav="delegation-policies"]');
        await expect(policyTab).toBeVisible();
        await policyTab.click();
        const panel = page.locator('[data-agent-harness-section="delegation-policies"]');
        await expect(panel).toBeVisible();
        const reviewerSteps = panel.locator('[data-agent-delegation-max-steps="reviewer"]');
        await expect(reviewerSteps).toHaveClass(/form-input/);
        await reviewerSteps.fill('5');
        await panel.locator('[data-agent-delegation-max-tokens="reviewer"]').fill('10000');
        await panel.locator('#agent-delegation-policy-save').click();
        await expect.poll(() => saved?.policies?.reviewer?.maxSteps).toBe(5);
        expect(saved.policies.reviewer.maxTokenBudget).toBe(10000);
        await expect(panel).toContainText('仅内置工具');
        await expect(panel).toContainText('始终审批 MCP');
    });

    test('自动化任务与工作流在样式延迟时显示稳定加载页，样式就绪后再展示内容', async ({ page }) => {
        await ensureBrowserSession(page);
        const agentStylePreload = page.locator('link[data-pivot-workspace-style-preload="/chat/chat.workspace.agent.css"]');
        await expect(agentStylePreload).toHaveCount(0);

        await page.evaluate(() => {
            const styles = window.Pivot.moduleApi('workspaces.styleLoader');
            let resolve = null;
            window.__resolveAutomationStyleGate = () => resolve?.();
            styles.isWorkspaceStyleLoaded = () => false;
            styles.waitForWorkspaceStyles = () => Promise.resolve(false);
            styles.whenWorkspaceStylesLoaded = () => new Promise(done => { resolve = done; });
        });
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openAgentWorkbench?.(); });
        const agentPanel = page.locator('#agent-workbench-modal');
        await expect(agentPanel).toBeVisible({ timeout: 15_000 });
        await expect(agentPanel).toHaveClass(/workspace-style-gated/);
        await expect(agentPanel.locator(':scope > .workspace-style-gate')).toContainText('正在准备自动化工作台');
        await expect.poll(() => agentPanel.locator(':scope > .agent-modal').evaluate(element => window.getComputedStyle(element).visibility)).toBe('hidden');
        await page.evaluate(() => window.__resolveAutomationStyleGate());
        await expect(agentPanel.locator(':scope > .workspace-style-gate')).toHaveCount(0);
        await expect(agentPanel.locator(':scope > .agent-modal')).toBeVisible();

        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.(); });
        const workflowPanel = page.locator('#agent-dag-workbench-modal');
        await expect(workflowPanel).toBeVisible({ timeout: 15_000 });
        await expect(workflowPanel).toHaveClass(/workspace-style-gated/);
        await expect(workflowPanel.locator(':scope > .workspace-style-gate')).toContainText('工作流编排器');
        await page.evaluate(() => window.__resolveAutomationStyleGate());
        await expect(workflowPanel.locator(':scope > .workspace-style-gate')).toHaveCount(0);
        await expect(workflowPanel.locator(':scope > .agent-dag-modal')).toBeVisible();
    });

    test('工作流画布支持负坐标拖拽、缩放与自由平移', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ editor: true }); });
        const canvas = page.locator('#agent-dag-editor-canvas');
        await expect(canvas).toBeVisible({ timeout: 15_000 });
        await expect(canvas.locator('.pivot-dag-svg')).toBeVisible({ timeout: 15_000 });

        await page.evaluate(() => {
            const textarea = document.getElementById('agent-dag-spec');
            textarea.value = JSON.stringify({
                nodes: [{ id: 'input_1', title: '工作流输入', tool: 'workflow.input', input: {}, dependsOn: [] }],
                layout: { input_1: { x: 80, y: 80 } }
            });
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            window.mountAgentDagEditor?.();
        });
        const node = canvas.locator('.pivot-dag-node[data-pivot-dag-id="input_1"]');
        await expect(node).toBeVisible();
        const nodeBox = await node.boundingBox();
        if (!nodeBox) throw new Error('工作流节点没有可用的可视区域');
        await page.mouse.move(nodeBox.x + nodeBox.width / 2, nodeBox.y + nodeBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(nodeBox.x - 360, nodeBox.y - 260, { steps: 8 });
        await page.mouse.up();
        await expect.poll(() => page.evaluate(() => {
            const layout = JSON.parse(document.getElementById('agent-dag-spec').value).layout || {};
            return layout.input_1 || null;
        })).toMatchObject({ x: expect.any(Number), y: expect.any(Number) });
        await expect.poll(() => page.evaluate(() => {
            const position = JSON.parse(document.getElementById('agent-dag-spec').value).layout?.input_1 || {};
            return Number(position.x) < 0 && Number(position.y) < 0;
        })).toBe(true);

        const root = canvas.locator('.pivot-dag-svg');
        const beforeZoom = await root.getAttribute('viewBox');
        await canvas.getByRole('button', { name: '放大画布' }).click();
        await expect.poll(() => root.getAttribute('viewBox')).not.toBe(beforeZoom);
        await canvas.getByRole('button', { name: '适配全部节点到当前画布' }).click();
        const initialView = canvas.getByRole('button', { name: '默认缩放并将现有节点居中' });
        await expect(initialView).toBeVisible();
        await initialView.click();
        await expect(node).toBeVisible();
        await expect.poll(async () => {
            const [currentNodeBox, canvasBox] = await Promise.all([node.boundingBox(), canvas.boundingBox()]);
            if (!currentNodeBox || !canvasBox) return false;
            return currentNodeBox.x + currentNodeBox.width > canvasBox.x
                && currentNodeBox.x < canvasBox.x + canvasBox.width
                && currentNodeBox.y + currentNodeBox.height > canvasBox.y
                && currentNodeBox.y < canvasBox.y + canvasBox.height;
        }).toBe(true);
    });

    test('表格分组汇总通过可点击上游字段选择器保存分组字段', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench?.({ editor: true }); });
        await expect(page.locator('#agent-dag-editor-canvas')).toBeVisible({ timeout: 15_000 });
        await page.evaluate(() => {
            const textarea = document.getElementById('agent-dag-spec');
            textarea.value = JSON.stringify({
                nodes: [
                    {
                        id: 'query', title: '数据查询', tool: 'db.run_readonly_query', dependsOn: [],
                        input: {
                            queryBuilder: { columns: ['部门', '状态'] },
                            sql: 'SELECT department AS 部门, status AS 状态 FROM employees'
                        }
                    },
                    {
                        id: 'group', title: '表格分组汇总', tool: 'data.group_summary', dependsOn: ['query'],
                        input: { rows: '{{nodes.query.output.rows}}', groupBy: [], metrics: [{ field: '', aggregation: 'count', alias: '数量' }] }
                    }
                ],
                layout: { query: { x: 80, y: 80 }, group: { x: 400, y: 80 } }
            });
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            window.mountAgentDagEditor?.();
        });

        const groupNode = page.locator('.pivot-dag-node[data-pivot-dag-id="group"]');
        await groupNode.click();
        await page.locator('[data-pivot-dag-open-wizard]').click();
        const wizard = page.locator('#pivot-dag-input-wizard');
        const department = wizard.locator('[data-pivot-dag-group-field-option="部门"]');
        await expect(department).toBeVisible();
        await expect(wizard).toContainText('点击字段即可加入分组');
        await expect(wizard).not.toContainText('字段候选项来自上游查询配置');
        await expect(wizard).not.toContainText('从上游表格行添加一个或多个字段');
        await expect(wizard).toContainText('计数可留空；其他方式请选择数值字段并填写结果名称');
        await department.click();
        await expect(wizard.locator('[data-pivot-dag-group-field-value="部门"]')).toBeVisible();
        await expect(department).toBeDisabled();
        await wizard.locator('[data-pivot-dag-wizard-apply]').click();
        await expect(wizard).toHaveClass(/hidden/);
        await expect.poll(() => page.evaluate(() => {
            const spec = JSON.parse(document.getElementById('agent-dag-spec').value);
            return spec.nodes.find(node => node.id === 'group')?.input?.groupBy || [];
        })).toEqual(['部门']);
    });

    test('应用、知识库、工具库和设置工作区均在首次打开时按需挂载', async ({ page }) => {
        await ensureBrowserSession(page);
        const workspaces = [
            ['apps', 'apps-workbench-modal', () => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.()],
            ['knowledge', 'knowledge-workbench-modal', () => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.()],
            ['mcp', 'mcp-workbench-modal', () => window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench?.()],
            ['settings', 'admin-container', () => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true })]
        ];
        for (const [name, panelId, open] of workspaces) {
            await expect(page.locator(`#${panelId}`)).toHaveCount(0);
            const responsePromise = page.waitForResponse(response => response.url().endsWith(`/chat/workspaces/${name}`));
            await page.evaluate(open);
            await expect((await responsePromise).status()).toBe(200);
            await expect(page.locator(`#${panelId}`)).toBeVisible({ timeout: 15_000 });
            const styleName = name === 'settings' ? 'settings' : name;
            await expect(page.locator(`link[href*="/chat/chat.workspace.${styleName}.css"]`)).toHaveCount(1);
            await expect.poll(() => page.evaluate((href) => {
                const link = [...document.querySelectorAll('link[rel="stylesheet"]')]
                    .find(item => (item.getAttribute('href') || '').includes(href));
                return Boolean(link?.sheet);
            }, `/chat/chat.workspace.${styleName}.css`)).toBe(true);
            if (name === 'knowledge') {
                const table = page.locator('#knowledge-workbench-modal .data-table');
                await expect(table).toBeVisible();
                await expect.poll(() => table.evaluate(element => {
                    const header = element.querySelector('th');
                    const tableStyle = window.getComputedStyle(element);
                    const headerStyle = window.getComputedStyle(header);
                    return {
                        tableLayout: tableStyle.tableLayout,
                        headerBackground: headerStyle.backgroundColor,
                        headerBorder: headerStyle.borderTopStyle
                    };
                })).toEqual({
                    tableLayout: 'fixed',
                    headerBackground: 'rgb(248, 250, 252)',
                    headerBorder: 'solid'
                });
            }
            const closeButton = {
                apps: '#apps-modal-close',
                knowledge: '#knowledge-modal-close',
                mcp: '#mcp-modal-close',
                settings: '#admin-modal-close'
            }[name];
            const closeControl = page.locator(closeButton);
            await expect.poll(() => closeControl.evaluate(button => {
                const rect = button.getBoundingClientRect();
                const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
                return hit === button || button.contains(hit);
            })).toBe(true);
            if (name === 'knowledge' || name === 'mcp') {
                await page.evaluate(workspace => {
                    const api = workspace === 'knowledge' ? window.Pivot.moduleApi('workspaces.navigation') : window.Pivot.legacy;
                    const functionName = workspace === 'knowledge' ? 'closeKnowledgeWorkbench' : 'closeMcpWorkbench';
                    const original = api[functionName];
                    window.__workspaceCloseCalls = 0;
                    api[functionName] = (...args) => {
                        window.__workspaceCloseCalls += 1;
                        return original(...args);
                    };
                }, name);
                await closeControl.click();
                await expect.poll(() => page.evaluate(() => window.__workspaceCloseCalls)).toBe(1);
                await expect(page.locator(`#${panelId}`)).toBeHidden();
            } else {
                await closeControl.click();
                await expect(page.locator(`#${panelId}`)).toBeHidden();
            }
        }
    });

    test('系统设置首次进入会等待设置样式完成后再展示画布', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.route('**/chat/chat.workspace.settings.css**', async route => {
            await new Promise(resolve => setTimeout(resolve, 6_000));
            await route.continue();
        });

        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
        await expect(page.locator('#admin-container')).toBeVisible({ timeout: 20_000 });

        await expect.poll(() => page.evaluate(() => {
            const link = document.querySelector('link[data-pivot-workspace-style="/chat/chat.workspace.settings.css"]');
            const content = document.querySelector('.settings-workspace-view .admin-content');
            const panels = document.querySelector('#tab-content-monitor .monitor-panels');
            const canvas = document.querySelector('#settings-scale-canvas');
            return {
                styleLoaded: link?.dataset.loaded === 'true' && Boolean(link.sheet),
                contentDisplay: content ? window.getComputedStyle(content).display : '',
                panelsDisplay: panels ? window.getComputedStyle(panels).display : '',
                canvasPosition: canvas ? window.getComputedStyle(canvas).position : ''
            };
        })).toEqual({
            styleLoaded: true,
            contentDisplay: 'flex',
            panelsDisplay: 'grid',
            canvasPosition: 'absolute'
        });
    });

    test('数据概览首次进入后 Token 趋势按最终容器宽度绘制', async ({ page }) => {
        await ensureBrowserSession(page);
        const overview = page.waitForResponse(response => response.url().includes('/api/stats/trend?overview=1'));
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await expect(page.locator('#tab-content-ops')).toBeVisible({ timeout: 15_000 });
        const response = await overview;
        expect(response.status()).toBe(200);
        expect((await response.json()).daily).toHaveLength(30);
        await expect(page.locator('#ops-summary-grid .ops-stat')).toHaveCount(4);
        await expect(page.locator('#tab-content-ops .js-monitor-endpoint-list')).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => {
            const canvas = document.getElementById('usage-trend-chart');
            const parent = canvas?.parentElement;
            return {
                visible: canvas?.style.visibility,
                width: canvas?.width,
                expectedWidth: Math.round((parent?.clientWidth || 0) * window.devicePixelRatio),
                pointCount: canvas ? Array.from(canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data)
                    .some(channel => channel !== 0) : false
            };
        })).toMatchObject({
            visible: 'visible',
            pointCount: true
        });
        await expect.poll(() => page.evaluate(() => {
            const canvas = document.getElementById('usage-trend-chart');
            const parent = canvas?.parentElement;
            return canvas?.width === Math.round((parent?.clientWidth || 0) * window.devicePixelRatio);
        })).toBe(true);
        await page.route('**/api/stats/trend?overview=1&days=7', route => route.fulfill({
            json: {
                period: { start: '2026-01-01', end: '2026-01-07', length: 7 },
                daily: [220, 480, 350, 630, 510, 740, 570].map((tokens, i) => ({
                    day: `2026-01-0${i + 1}`, tokens, messages: i + 2, sessions: i % 3, active: i % 2
                })),
                current: { tokens: 3500, sessions: 6, messages: 35, active: 3 },
                prior: { tokens: 2800, sessions: 10, messages: 30, active: 0 },
                models: [{ name: '模型 A', tokens: 2100 }, { name: '模型 B', tokens: 1050 }, { name: '模型 C', tokens: 350 }]
            }
        }));
        await page.locator('#ops-days').selectOption('7');
        await expect(page.locator('#ops-period')).toContainText('此前 7 天');
        await expect(page.locator('#ops-models circle')).toHaveCount(3);
        await expect(page.locator('#ops-models li').first()).toContainText('60.0%');
        await expect(page.locator('#ops-summary-grid small').first()).toContainText('25.0%');
        await page.locator('#ops-metric').selectOption('messages');
        await expect(page.locator('#usage-trend-chart')).toHaveAttribute('aria-label', /消息数/);
        await page.locator('#ops-days').selectOption('custom');
        await page.locator('#ops-start').fill('2025-01-01');
        await page.locator('#ops-end').fill('2025-01-01');
        await page.locator('#ops-custom button').click();
        await expect(page.locator('#ops-period')).toContainText('此前 1 天');
        for (const width of [1440, 390]) {
            await page.setViewportSize({ width, height: 900 });
            await expect.poll(() => page.locator('#tab-content-ops').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        }
        await page.route('**/api/stats/trend?overview=1&*refresh=1', route => route.fulfill({ status: 503 }), { times: 1 });
        await page.locator('#ops-refresh-btn').click();
        await expect(page.locator('#ops-period')).toContainText('周期数据加载失败');
        await expect(page.locator('#ops-totals dt').first()).toBeVisible();
        await page.locator('#ops-refresh-btn').click();
        await expect(page.locator('#ops-period')).toContainText('此前 1 天');
        await page.locator('#ops-monitor').click();
        await expect(page.locator('#tab-content-monitor')).toBeVisible();
    });

    test('工作区样式资源短暂失败时，知识库仍会挂载并保持关闭控件可点击', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => {
            window.Pivot.moduleApi('workspaces.styleLoader').waitForWorkspaceStyles = () => Promise.resolve(false);
        });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.());
        const panel = page.locator('#knowledge-workbench-modal');
        const closeControl = page.locator('#knowledge-modal-close');
        await expect(panel).toBeVisible({ timeout: 15_000 });
        await expect.poll(() => closeControl.evaluate(button => {
            const rect = button.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return hit === button || button.contains(hit);
        })).toBe(true);
        await closeControl.click();
        await expect(panel).toBeHidden();
    });

    test('知识库在辅助统计尚未完成时优先渲染文档表', async ({ page }) => {
        await ensureBrowserSession(page);
        let completeSummary;
        const delayedSummary = new Promise(resolve => { completeSummary = resolve; });
        await page.route('**/api/rag/summary?view=documents**', async route => {
            await delayedSummary;
            await route.fulfill({ json: { total: 5, ready: 4, retryableErrors: 1, error: 1 } });
        });
        const checks = [];
        const graphRequests = [];
        page.on('request', request => {
            const url = new URL(request.url());
            if (url.pathname.startsWith('/api/rag/graph/')) graphRequests.push(url.pathname);
        });
        await page.route('**/api/rag/quality-report**', route => {
            checks.push(new URL(route.request().url()).searchParams.get('view'));
            if (checks.length === 1) return route.fulfill({ status: 400, json: { error: '检查失败' } });
            return route.fulfill({ json: {
                overview: { total: 5, error: 1, disabled: 1, emptyReady: 1 },
                signals: { score: 76, helpfulRate: 80 }, duplicates: { groups: [{ count: 2 }], unhashedReady: 2 }
            } });
        });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
        const docsBody = page.locator('#rag-docs-body');
        const state = page.locator('#rag-workbench-state');
        await expect(docsBody).toHaveAttribute('data-loaded', '1');
        await expect(state).toContainText('文档已加载，正在补充统计信息');
        completeSummary();
        await expect(page.locator('#rag-summary')).toContainText('4就绪');
        await expect(page.locator('#rag-retry-failed-btn')).toBeEnabled();
        await page.locator('#rag-refresh-btn').click();
        await expect(state).toBeHidden();
        expect(checks).toEqual([]);
        const button = page.locator('#rag-quality-check-btn');
        const report = page.locator('#rag-quality-report');
        await button.click();
        await expect(report).toContainText('检查失败');
        await button.click();
        await expect(report).toContainText('文档评分 76');
        await expect(report).toContainText('反馈有用率 80%');
        await expect(report.getByRole('button', { name: '查看知识质量治理详情' })).toBeVisible();
        expect(checks).toEqual(['documents', 'documents']);
        expect(graphRequests).toEqual([]);
        for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: 800 });
            expect(await report.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
        }
    });

    test('知识库文档详情完整显示长字段，窄屏与桌面共用正文滚动区', async ({ page }) => {
        await ensureBrowserSession(page);
        const name = `${'年度归档文档'.repeat(9)}.pdf`;
        const fingerprint = '0123456789abcdef'.repeat(4);
        const doc = {
            id: 457, name, status: 'lexical_ready', progress: 100, is_enabled: 1, index_fingerprint: fingerprint,
            created_at: '2026-01-02T09:30:00+08:00', updated_at: '2026-01-03T11:45:00+08:00',
            extraction_coverage_json: { complete: false, processedPages: 8, sourcePageCount: 10, omittedPages: [9], failedPages: [10] }
        };
        const content = '<thought>原文标签</thought>\n\n' + '正文标识'.repeat(120);
        const chunks = Array.from({ length: 50 }, (_, index) => ({ content: index ? `分块原文 ${index + 1}` : content }));
        await page.route('**/api/rag/docs?**', route => route.fulfill({ json: { data: [doc], total: 1, page: 1, limit: 15 } }));
        await page.route('**/api/rag/docs/457?limit=50', route => route.fulfill({ json: { doc, chunks, totalChunks: 58 } }));
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        const trigger = page.getByRole('button', { name: '详情', exact: true });
        await trigger.click();

        const dialog = page.getByRole('dialog', { name, exact: true });
        const close = dialog.getByRole('button', { name: '关闭文档详情' });
        const body = dialog.getByRole('region', { name: '文档详情内容' });
        await expect(close).toBeFocused();
        await expect(dialog.getByText('关键词就绪').first()).toBeVisible();
        await expect(dialog.getByText('部分可用 · 8 / 10 页')).toBeVisible();
        await expect(dialog.locator('#rag-detail-meta')).toContainText('未处理页9');
        await expect(dialog.locator('#rag-detail-meta')).toContainText('失败页10');
        await expect(dialog.getByText(fingerprint)).toBeVisible();
        await expect(dialog.locator('#rag-detail-subtitle')).toHaveText('共 58 个分块，当前展示 50 个');
        const firstChunk = dialog.locator('article p').first();
        expect(await firstChunk.textContent()).toBe(content);
        await expect(firstChunk).toHaveCSS('white-space', 'pre-wrap');

        for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: 800 });
            const layout = await body.evaluate(element => {
                const grid = element.querySelector('#rag-detail-overview');
                const cells = [...grid.children].map(child => child.getBoundingClientRect());
                const modal = element.closest('[role="dialog"]');
                const bounds = modal.getBoundingClientRect();
                return {
                    columns: cells.filter(cell => cell.top === cells[0].top).length,
                    horizontalOverflow: element.scrollWidth > element.clientWidth + 1,
                    hasBodyScroll: element.scrollHeight > element.clientHeight,
                    withinViewport: bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.bottom <= window.innerHeight
                };
            });
            expect(layout).toEqual({ columns: width === 1280 ? 4 : 2, horizontalOverflow: false, hasBodyScroll: true, withinViewport: true });
            const closePosition = await close.boundingBox();
            await body.evaluate(element => { element.scrollTop = element.scrollHeight; });
            await expect(dialog.getByText('分块原文 50')).toBeInViewport();
            expect(await close.boundingBox()).toEqual(closePosition);
            await body.evaluate(element => { element.scrollTop = 0; });
        }
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();

        const markdownName = '会话归档.md';
        await page.route('**/api/rag/docs/457?limit=50', route => route.fulfill({ json: {
            doc: { ...doc, name: markdownName },
            chunks: [
                { content: '> 导出时间：2026-01-02\n\n---' },
                { content: '<thought>内部说明\n原样换行</thought>\n\n**回答正文**\n\n`<think>` 与 [来源](https://example.invalid)\n\n![示意图](https://example.invalid/pixel.png)' },
                { content: '跨块尾部</thinking>\n\n<em>原始 HTML 文本</em>' }
            ], totalChunks: 3
        } }));
        await trigger.click();
        const markdown = page.getByRole('dialog', { name: markdownName });
        await expect(markdown.locator('blockquote')).toHaveText('导出时间：2026-01-02');
        await expect(markdown.locator('hr')).toHaveCount(1);
        await expect(markdown.locator('article strong').filter({ hasText: '回答正文' })).toBeVisible();
        await expect(markdown.locator('article code')).toHaveText('<think>');
        await expect(markdown.locator('article a, article img, article em')).toHaveCount(0);
        await expect(markdown.getByText('<em>原始 HTML 文本</em>', { exact: true })).toBeVisible();
        await expect(markdown.getByText(/跨块尾部/)).not.toContainText('</thinking>');
        await expect(markdown.getByText(/内部说明/)).toBeHidden();
        await markdown.getByText('模型思考内容', { exact: true }).click();
        await expect(markdown.getByText(/内部说明/)).toBeVisible();
    });

    test('知识库首次打开时独立加载检索模型，失败后重新打开可恢复', async ({ page }) => {
        await ensureBrowserSession(page);
        let failSettings = true;
        let settingsCalls = 0;
        await page.route('**/api/settings', route => {
            settingsCalls++;
            return failSettings
                ? route.fulfill({ status: 503, json: { error: '暂不可用' } })
                : route.fulfill({ json: { retrievalModelConfig: { model: 'test-embedding' }, rerankConfig: { enabled: true, model: 'test-rerank' } } });
        });
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        const summary = page.locator('#knowledge-retrieval-model-summary');
        await expect(summary).toContainText('加载失败');
        expect(settingsCalls).toBe(1);
        await page.locator('#knowledge-modal-close').click();
        failSettings = false;
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        await expect(summary).toContainText('test-embedding');
        await expect(summary).toContainText('test-rerank');
        expect(settingsCalls).toBe(2);
    });

    test('普通用户在文档处理中可保持专题筛选和勾选并批量重建', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => { window.Pivot.legacy.currentUser = { ...window.Pivot.legacy.currentUser, role: 'user', permissionTier: 'user' }; });
        await page.route('**/api/rag/collections', route => route.fulfill({ json: { data: [{ id: 42, name: '测试专题', can_edit: true }] } }));
        await page.route('**/api/rag/tags**', route => route.fulfill({ json: { data: [{ tag: '审批', doc_count: 1 }] } }));
        let docsCalls = 0;
        await page.route('**/api/rag/docs?**', route => {
            docsCalls++;
            return route.fulfill({ json: { data: [{ id: 123, name: '测试文档', status: 'processing', progress: docsCalls, can_edit: true, collection_name: '测试专题' }], total: 1, page: 1, limit: 15 } });
        });
        await page.route('**/api/rag/summary**', route => route.fulfill({ json: {} }));
        let submittedIds;
        await page.route('**/api/rag/docs/batch-reindex', route => {
            submittedIds = route.request().postDataJSON().docIds;
            return route.fulfill({ json: { scheduled: 1 } });
        });
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        const filter = page.locator('#rag-collection-filter');
        await expect(filter.locator('option[value="42"]')).toHaveCount(1);
        await filter.selectOption('42');
        await expect.poll(() => docsCalls).toBeGreaterThanOrEqual(2);
        const checkbox = page.locator('.rag-doc-check[value="123"]');
        const chatButton = page.locator('#rag-docs-chat-btn');
        const selectAll = page.locator('#rag-select-all');
        await expect(checkbox).toBeVisible();
        await expect(chatButton).toBeEnabled();
        await expect(chatButton).toHaveText('带着资料去聊天');
        await selectAll.check();
        await expect(chatButton).toHaveText('带着已选 1 份资料去聊天');
        await selectAll.uncheck();
        await expect(chatButton).toBeEnabled();
        await checkbox.check();
        await expect(chatButton).toBeEnabled();
        await checkbox.focus();
        await checkbox.evaluate(node => { window.__knowledgeCheckedNode = node; });
        const callsBeforePoll = docsCalls;
        await expect.poll(() => docsCalls, { timeout: 8_000 }).toBeGreaterThan(callsBeforePoll);
        await expect(checkbox.locator('xpath=../..')).toContainText(`${callsBeforePoll + 1}%`);
        await expect(checkbox).toBeChecked();
        await expect(chatButton).toBeEnabled();
        await expect(checkbox).toBeFocused();
        expect(await checkbox.evaluate(node => node === window.__knowledgeCheckedNode)).toBe(true);
        await expect(filter).toHaveValue('42');
        await expect(page.locator('#rag-workbench-state')).toBeHidden({ timeout: 8_000 });
        await expect(page.locator('.knowledge-action-menu #rag-batch-reindex-btn')).toHaveCount(0);
        await page.locator('#rag-batch-reindex-btn').click();
        await expect.poll(() => submittedIds).toEqual([123]);
        await expect(checkbox).not.toBeChecked();
        await chatButton.click();
        const overrides = () => page.evaluate(() => window.Pivot.moduleApi('chat.autoRoute').getOverrides('采购规则'));
        await expect.poll(overrides).toMatchObject({ collections: [42], forceRag: true });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
        await checkbox.check();
        await chatButton.click();
        await expect.poll(overrides).toMatchObject({ docIds: [123], collections: [], forceRag: true });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
        await filter.selectOption('');
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(chatButton).toBeVisible();
        await expect(chatButton).toBeDisabled();
        await expect(chatButton).toHaveCSS('cursor', 'not-allowed');
        await page.locator('#rag-tag-filter').selectOption('审批');
        await expect(chatButton).toBeEnabled();
        await chatButton.click();
        await expect.poll(overrides).toMatchObject({ tagNames: ['审批'], collections: [], forceRag: true });
    });

    test('管理员核对删除清单后提交一次性审批并重新同步', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.route('**/api/knowledge/sources?kind=lan', route => route.fulfill({ json: { data: [{ id: 41, name: '测试来源', kind: 'local_dir', status: 'active' }] } }));
        await page.route('**/api/knowledge/sources/41/runs?limit=1', route => route.fulfill({ json: { data: [{ id: 9, status: 'partial', summary: { scanComplete: true, deletionBlocked: true, deletionPreview: { count: 2, documents: [{ title: '制度甲' }, { title: '制度乙' }] } } }] } }));
        let approvedBody;
        let syncBody;
        await page.route('**/api/knowledge/sources/41/deletion-approvals', route => { approvedBody = route.request().postDataJSON(); return route.fulfill({ json: { approval: { id: 21 } } }); });
        await page.route('**/api/knowledge/sources/41/sync', route => { syncBody = route.request().postDataJSON(); return route.fulfill({ json: { result: { archived: 2 } } }); });
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        await page.locator('#knowledge-tools-summary').click();
        await page.locator('#knowledge-product-open').click();
        await page.locator('[data-knowledge-product-tab="sources"]').click();
        await page.locator('[data-knowledge-source-review-deletion="41"]').click();
        await expect(page.locator('#confirm-message')).toContainText('制度甲');
        await expect(page.locator('#confirm-message')).toContainText('制度乙');
        await page.locator('#confirm-ok-btn').click();
        await expect.poll(() => syncBody).toEqual({ approvalId: 21 });
        expect(approvedBody).toEqual({ runId: 9 });
    });

    test('已识别扫描文档可通过列表补充旧版引用坐标', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.route('**/api/rag/docs?**', route => route.fulfill({
            json: {
                data: [{
                    id: 456, name: '旧扫描.pdf', status: 'ready', can_edit: true,
                    extraction_coverage_json: { processedPages: 12, complete: true }
                }],
                total: 1, page: 1, limit: 15
            }
        }));
        let calls = 0;
        await page.route('**/api/rag/docs/456/refresh-ocr-locations', route => {
            calls++;
            return route.fulfill({ json: { success: true, pendingPages: 12, message: '已加入坐标补充队列，本轮最多处理 10 页。' } });
        });
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        await page.locator('.rag-refresh-ocr-location-btn[data-rag-id="456"]').click();
        await expect.poll(() => calls).toBe(1);
        await expect(page.locator('body')).toContainText('已加入坐标补充队列');
    });

    test('知识库状态变化后刷新统计，旧统计响应不能覆盖新结果', async ({ page }) => {
        await ensureBrowserSession(page);
        let docsCalls = 0;
        let summaryCalls = 0;
        await page.route('**/api/rag/docs?**', route => {
            docsCalls++;
            return route.fulfill({ json: { data: [{ id: 5, name: '文档', status: docsCalls > 1 ? 'ready' : 'processing', can_edit: true }], total: 1, page: 1, limit: 15 } });
        });
        await page.route('**/api/rag/summary**', async route => {
            const request = ++summaryCalls;
            if (request === 1) await new Promise(resolve => setTimeout(resolve, 5_000));
            await route.fulfill({ json: { total: 1, ready: request === 1 ? 0 : 1 } });
        });
        const diagnosticRequests = [];
        page.on('request', request => {
            const path = new URL(request.url()).pathname;
            if (path === '/api/rag/quality-report' || path.startsWith('/api/rag/graph/')) diagnosticRequests.push(path);
        });
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        await expect.poll(() => summaryCalls, { timeout: 12_000 }).toBeGreaterThanOrEqual(2);
        await expect(page.locator('#rag-summary')).toContainText('1就绪');
        await page.waitForTimeout(2_500);
        await expect(page.locator('#rag-summary')).toContainText('1就绪');
        await expect(page.locator('#rag-workbench-state')).toBeHidden();
        expect(diagnosticRequests).toEqual([]);
    });

    test('知识库专题和标签旧请求不会覆盖新数据，标签缓存过期后更新', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        await expect(page.locator('#rag-docs-body')).toHaveAttribute('data-loaded', '1');
        let collectionCalls = 0;
        let tagCalls = 0;
        await page.route('**/api/rag/collections', async route => {
            const call = ++collectionCalls;
            if (call === 1) await new Promise(resolve => setTimeout(resolve, 500));
            await route.fulfill({ json: { data: [{ id: call === 1 ? 1 : 2, name: call === 1 ? '旧专题' : '新专题', can_edit: true }] } });
        });
        await page.evaluate(async () => {
            const old = window.Pivot.legacy.loadKnowledgeCollections();
            await new Promise(resolve => setTimeout(resolve, 50));
            await Promise.all([old, window.Pivot.legacy.loadKnowledgeCollections()]);
        });
        await expect(page.locator('#rag-collection-filter')).toContainText('新专题');
        await expect(page.locator('#rag-collection-filter')).not.toContainText('旧专题');
        await page.route('**/api/rag/tags**', async route => {
            const call = ++tagCalls;
            if (call === 1) await new Promise(resolve => setTimeout(resolve, 500));
            await route.fulfill({ json: { data: [{ tag: call === 1 ? '旧标签' : `新标签${call}` }] } });
        });
        const result = await page.evaluate(async () => {
            const old = window.Pivot.legacy.loadKnowledgeTags('2', { force: true });
            await new Promise(resolve => setTimeout(resolve, 50));
            await Promise.all([old, window.Pivot.legacy.loadKnowledgeTags('2', { force: true })]);
            const fresh = await window.Pivot.legacy.loadKnowledgeTags('2');
            const now = Date.now;
            Date.now = () => now() + 61_000;
            try { return { fresh, expired: await window.Pivot.legacy.loadKnowledgeTags('2') }; }
            finally { Date.now = now; }
        });
        expect(result.fresh[0].tag).toBe('新标签2');
        expect(result.expired[0].tag).toBe('新标签3');
        expect(tagCalls).toBe(3);
    });

    test('工具库目录分页、查看契约和手动执行结果', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.route('**/api/tools/catalog?*', async route => {
            const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
            const count = offset === 0 ? 100 : 1;
            await route.fulfill({ json: { meta: { total: 101 }, data: Array.from({ length: count }, (_, index) => ({
                toolRef: { toolName: 'models.list' }, title: `工具 ${offset + index + 1}`
            })) } });
        });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench());
        await page.locator('#mcp-open-catalog-modal').click();
        await expect(page.locator('#mcp-catalog-modal-count')).toContainText('101 个');
        await page.getByRole('button', { name: '下一页', exact: true }).click();
        await expect(page.locator('#mcp-product-catalog')).toContainText('工具 101');
        await page.getByRole('button', { name: '查看契约', exact: true }).click();
        await page.locator('#mcp-product-execute-btn').click();
        await expect(page.locator('#mcp-product-execute-status')).toHaveText('执行成功');
        await expect(page.locator('#mcp-product-execute-result')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#mcp-product-detail-modal')).toBeHidden();
        await expect(page.locator('#mcp-catalog-modal')).toBeVisible();
    });

    test('工具库请求较慢或部分失败时显示可恢复状态，不显示空白页', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.route('**/api/mcp/governance', async route => {
            await new Promise(resolve => setTimeout(resolve, 700));
            await route.abort('failed');
        });
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench?.(); });
        const panel = page.locator('#mcp-workbench-modal');
        const state = page.locator('#mcp-workbench-state');
        await expect(panel).toBeVisible({ timeout: 15_000 });
        await expect(state).toContainText('正在加载工具库');
        await expect(state).toContainText('工具库已打开，但部分数据暂不可用', { timeout: 15_000 });
        await expect(state.getByRole('button', { name: '重试' })).toBeVisible();
    });

    test('对话诊断按需显示历史核验明细，空结果与请求失败可区分', async ({ page }) => {
        let state = 'data';
        let detailCalls = 0;
        let trainingReportCalls = 0;
        await page.route('**/api/stats/observability/decision-maintenance?*', route => {
            trainingReportCalls++;
            return route.fulfill({ status: 503, json: { error: '学习报告不应在日常监控加载' } });
        });
        await page.route('**/api/stats/observability/decision-failures?*', route => {
            detailCalls++;
            if (state === 'error') return route.fulfill({ status: 503, json: { error: '暂不可用' } });
            if (state === 'empty') return route.fulfill({ json: { kind: 'delivery', items: [], total: 0 } });
            return route.fulfill({ json: {
                kind: 'delivery', total: 69, hasMore: true, items: [{ runId: 'test-run-details', decisionId: 'test-decision-details', username: 'task_initiator', nickname: '任务发起人', occurredAt: '2026-11-13T06:30:00Z', runCreatedAt: '2026-11-13T06:00:00Z', reasonCode: 'artifact_format_missing', label: '缺少用户要求的文件格式', missing: ['尚未生成PPTX'], ruleFailures: [], detailSource: 'event_snapshot' }]
            } });
        });
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await page.locator('#tab-monitor').click();
        await page.locator('#monitor-quality-tab').click();
        await expect(page.locator('#monitor-chat-execution-scope')).toHaveText('全局 · 最近 30 天');
        await expect(page.locator('#monitor-routing-quality')).toContainText('路由平均耗时');
        expect(detailCalls).toBe(0);
        expect(trainingReportCalls).toBe(0);
        await page.getByRole('button', { name: '查看任务核验失败明细' }).click();
        await expect(page.locator('#monitor-failure-details')).toContainText('尚未生成PPTX');
        await expect(page.locator('#monitor-failure-details')).toContainText('test-run-details');
        await expect(page.locator('#monitor-failure-details')).toContainText('69 条');
        await expect(page.locator('#monitor-failure-details')).toContainText('任务发起人（task_initiator）');
        for (const name of ['失败记录时间', '发起用户', '任务发起时间']) await expect(page.locator('#monitor-failure-details').getByRole('columnheader', { name, exact: true })).toBeVisible();
        await expect(page.locator('#monitor-failure-details')).toContainText('14:30:00');
        await expect(page.locator('#monitor-failure-details')).toContainText('14:00:00');
        const desktopTable = await page.locator('.monitor-failure-table-wrap').evaluate(element => ({ content: element.scrollWidth, width: element.clientWidth }));
        expect(desktopTable.content).toBeLessThanOrEqual(desktopTable.width + 1);
        await page.screenshot({ path: 'output/intent-diagnostics/monitor-desktop.png', fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.locator('#monitor-failure-details').scrollIntoViewIfNeeded();
        await expect(page.locator('#monitor-failure-details').getByRole('button', { name: '下一页' })).toBeVisible();
        const mobileBounds = await page.locator('#monitor-failure-modal').evaluate(element => ({ scrollWidth: document.documentElement.scrollWidth, viewport: window.innerWidth, modalWidth: element.getBoundingClientRect().width }));
        expect(mobileBounds.scrollWidth).toBeLessThanOrEqual(mobileBounds.viewport + 1); expect(mobileBounds.modalWidth).toBeLessThanOrEqual(mobileBounds.viewport);
        await page.locator('.monitor-failure-table-wrap').evaluate(element => { element.scrollLeft = element.scrollWidth; });
        await expect(page.locator('#monitor-failure-details').getByRole('cell', { name: '尚未生成PPTX', exact: true })).toBeInViewport();
        await page.locator('.monitor-failure-table-wrap').evaluate(element => { element.scrollLeft = 0; });
        await page.locator('#monitor-failure-details').screenshot({ path: 'output/intent-diagnostics/monitor-mobile.png' });
        await page.locator('#monitor-failure-modal [data-monitor-failure-close]').first().click();
        await expect(page.locator('#monitor-failure-modal')).toHaveClass(/hidden/);
        await page.setViewportSize({ width: 1280, height: 800 });
        state = 'empty';
        await page.getByRole('button', { name: '查看任务核验失败明细' }).click();
        await expect(page.locator('#monitor-failure-details')).toContainText('所选时间范围内没有对应记录');
        await page.locator('#monitor-failure-modal [data-monitor-failure-close]').first().click();
        state = 'error';
        await page.getByRole('button', { name: '查看任务核验失败明细' }).click();
        await expect(page.locator('#monitor-failure-details')).toContainText('暂不可用');
        expect(detailCalls).toBe(3);
        expect(trainingReportCalls).toBe(0);
    });

    test('系统监控按概览、服务和质量分区，桌面与移动端内容可完整访问', async ({ page }) => {
        test.setTimeout(90_000);
        let executionCalls = 0;
        page.on('request', request => {
            if (request.url().includes('/api/chat/execution-metrics')) executionCalls++;
        });
        await page.setViewportSize({ width: 1280, height: 800 });
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await page.locator('#tab-monitor').click();
        await page.locator('#monitor-overview-tab').click();
        await expect(page.locator('#monitor-summary-grid .monitor-card')).toHaveCount(6, { timeout: 15_000 });
        await expect(page.locator('#monitor-task-queue')).toContainText('待人工确认');
        await expect(page.locator('#monitor-runtime-pressure')).toContainText('事件循环 P99');
        await expect(page.locator('#monitor-health-maintenance-list')).toContainText('浏览器运行时');
        expect(executionCalls).toBe(0);
        await page.locator('#monitor-auto-refresh').uncheck();
        const response = await page.request.get('/api/stats/monitor-summary');
        expect(response.ok()).toBeTruthy();
        const snapshot = await response.json();
        expect(snapshot.runtime.taskQueue.available).toBe(true);
        expect(snapshot).not.toHaveProperty('decisionRouting');
        expect(snapshot.health.checks.some(check => check.name === 'decisionDeployment')).toBe(false);
        expect(snapshot.runtime.pgPool.available).toBe(true);
        expect(typeof snapshot.runtime.heap.heapLimit).toBe('number');

        for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: 844 });
            await expect.poll(() => page.evaluate(() => Number(window.getComputedStyle(document.querySelector('#settings-scale-canvas')).getPropertyValue('--settings-scale'))), { timeout: 15_000 }).toBe(1);
            for (const section of ['overview', 'services', 'quality']) {
                await page.locator('#monitor-' + section + '-tab').click();
                const panel = page.locator('[data-quality-panels="monitor"][data-quality-panel="' + section + '"]');
                await expect(panel).toBeVisible({ timeout: 15_000 });
                await expect.poll(() => page.evaluate(() => {
                    const content = document.querySelector('.settings-workspace-view .admin-content');
                    if (!content) return false;
                    return content.scrollWidth <= content.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth + 1;
                }), { timeout: 15_000 }).toBe(true);
                const lastCard = panel.locator('.monitor-panel-card').last();
                await lastCard.scrollIntoViewIfNeeded();
                const clipped = await panel.locator('.monitor-panel-card').evaluateAll(cards =>
                    cards.some(card => card.scrollHeight > card.clientHeight + 2));
                expect(clipped).toBe(false);
            }
        }
        expect(executionCalls).toBeGreaterThan(0);
        await expect(page.locator('#monitor-auto-refresh')).toBeDisabled();
        const refreshed = page.waitForResponse(response => response.url().includes('/api/chat/execution-metrics') && response.request().method() === 'GET');
        await page.locator('#monitor-refresh-btn').click();
        expect((await refreshed).ok()).toBeTruthy();
        await expect(page.locator('#monitor-chat-execution')).toContainText('交付核验通过');
        await page.locator('#monitor-services-tab').focus();
        await page.keyboard.press('ArrowRight');
        await expect(page.locator('#monitor-quality-tab')).toHaveAttribute('aria-selected', 'true');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.locator('#app')).toBeVisible({ timeout: 15_000 });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
        await expect(page.locator('#monitor-quality-tab')).toHaveAttribute('aria-selected', 'true');
    });

    test('工具库的动态操作在重绘后仍可刷新、自检并打开本机授权中心', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench?.());
        await expect(page.locator('#mcp-workbench-modal')).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('#mcp-refresh-btn')).toBeVisible({ timeout: 15_000 });

        const refreshRequest = page.waitForRequest(request => (
            request.method() === 'GET' && new URL(request.url()).pathname === '/api/mcp/governance'
        ));
        await page.locator('#mcp-refresh-btn').click();
        await refreshRequest;
        await expect(page.locator('#mcp-refresh-btn')).toHaveText('刷新');

        await page.evaluate(() => {
            const api = window.Pivot.moduleApi('mcp.workbench');
            window.__mcpHealthCheckCalls = 0;
            api.runMcpBatchHealthCheck = async () => {
                window.__mcpHealthCheckCalls += 1;
            };
        });
        await page.locator('#mcp-health-check-btn').click();
        await expect.poll(() => page.evaluate(() => window.__mcpHealthCheckCalls)).toBe(1);

        await page.locator('[data-mcp-section="data"]').click();
        await expect(page.locator('[data-mcp-pane="data"]')).toBeVisible();
        await expect(page.locator('[data-mcp-open-local-auth] .mcp-source-btn-wrap em')).toHaveText(/授权/);
        await page.locator('[data-mcp-open-local-auth]').first().click();
        await expect(page.locator('#mcp-local-auth-modal')).toBeVisible();
        await expect(page.locator('#mcp-local-auth-body')).toContainText(/网页端|桌面客户端|本机授权/);

        await page.locator('#mcp-local-auth-close-btn').click();
        await page.locator('[data-mcp-create="database"]').click();
        await expect(page.locator('#mcp-edit-modal')).toBeVisible();
    });

    test('工具库弹窗复用红色描边关闭按钮，配置页底部只保留业务操作', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.route('**/api/mcp/servers', route => route.fulfill({ json: { data: [{
            id: 204, name: '数据处理', server_type: 'data', status: 'active', user_id: null
        }] } }));
        await page.route('**/api/mcp/servers/204/tools', route => route.fulfill({ json: { tools: [{
            name: 'data.aggregate', fullName: 'mcp.204.data.aggregate'
        }] } }));
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench());

        const dialogs = page.locator('.modal-overlay[id^="mcp-"]');
        await expect(dialogs.getByText('取消', { exact: true })).toHaveCount(0);
        const closeButtons = dialogs.locator('button[id$="-close-btn"]');
        await expect(closeButtons).toHaveCount(await dialogs.count());
        const inconsistentStyles = await closeButtons.evaluateAll(buttons => {
            const reference = document.createElement('button');
            reference.className = 'btn-danger-outline';
            document.body.append(reference);
            const { color, borderTopColor } = window.getComputedStyle(reference);
            reference.remove();
            return buttons.filter(button => {
                const style = window.getComputedStyle(button);
                return !button.classList.contains('btn-danger-outline') || style.color !== color
                    || style.borderTopColor !== borderTopColor;
            }).map(button => button.id);
        });
        expect(inconsistentStyles).toEqual([]);

        await page.locator('[data-mcp-tools="204"]').click();
        const tools = page.getByRole('dialog', { name: '数据处理 的可用工具' });
        await expect(tools.getByRole('button', { name: '刷新工具' })).toBeVisible();
        await tools.getByRole('button', { name: '单步测试' }).click();
        await expect(page.locator('#mcp-tool-test-run-btn')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#mcp-tool-test-modal')).toBeHidden();
        await tools.getByRole('button', { name: '关闭', exact: true }).click();
        await expect(tools).toBeHidden();

        await page.setViewportSize({ width: 390, height: 844 });
        await page.locator('[data-mcp-section="data"]').click();
        await page.locator('[data-mcp-create="database"]').click();
        const config = page.locator('#mcp-edit-modal');
        await expect(config.getByRole('button', { name: '测试连接' })).toBeVisible();
        await expect(config.getByRole('button', { name: '保存修改' })).toBeVisible();
        const configClose = config.getByRole('button', { name: '关闭工具服务配置' });
        await expect(configClose).toBeInViewport({ ratio: 1 });
        await configClose.click();
        await expect(config).toBeHidden();

        await page.locator('[data-mcp-section="credentials"]').click();
        await page.locator('#mcp-hub-import-openapi').click();
        const apiImport = page.locator('#mcp-api-import-modal');
        await expect(apiImport.getByRole('button', { name: '导入操作' })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(apiImport).toBeHidden();
    });

    test('工具库通过公共分享弹窗保留单位与个人授权，并区分私有和全员范围', async ({ page }) => {
        await ensureBrowserSession(page);
        const ownerId = await page.evaluate(() => window.Pivot.legacy.currentUser.id);
        const server = {
            id: 205, name: '只读数据库', server_type: 'database', status: 'active', user_id: ownerId,
            owner: { id: ownerId, nickname: '资源所有者' }, scope: 'shared',
            allowed_units: '研发部', allowed_user_ids: '206'
        };
        const users = [
            { id: 206, username: 'existing', nickname: '已有协作者', unit: '运营部' },
            { id: 207, username: 'new-reader', nickname: '新增协作者', unit: '产品部' },
            { id: 208, username: 'unit-reader', nickname: '研发部成员', unit: '研发部' }
        ];
        let canShareAll = false;
        const saves = [];
        await page.route('**/api/mcp/servers', route => route.fulfill({ json: { data: [server] } }));
        await page.route('**/api/mcp/servers/205/share-options', route => route.fulfill({ json: {
            data: { server, users, units: ['研发部'], canShareAll, supportsSharing: true }
        } }));
        await page.route('**/api/mcp/servers/205/sharing', route => {
            const body = route.request().postDataJSON();
            saves.push(body);
            Object.assign(server, { scope: body.scope, allowed_units: body.allowedUnits.join(','), allowed_user_ids: body.allowedUserIds.join(',') });
            return route.fulfill({ json: { success: true, server } });
        });

        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench({ tab: 'data' }));
        const open = page.locator('[data-mcp-share="205"]');
        const modal = page.getByRole('dialog', { name: '工具协作者与共享' });
        const scope = modal.getByLabel('共享范围');
        const close = modal.locator('.presentation-collab-actions').getByRole('button', { name: '关闭', exact: true });
        const save = modal.getByRole('button', { name: '保存', exact: true });
        await open.click();
        await expect(modal.locator('.pivot-collab-dialog')).toBeVisible();
        await expect(close).toHaveClass(/\bbtn-danger-outline\b/);
        await expect(scope).toHaveValue('shared');
        await expect(scope.locator('option[value="all"]')).toHaveCount(0);
        await expect(modal.getByText('已有协作者', { exact: true })).toBeVisible();
        await close.click();
        await expect(modal).toBeHidden();
        await expect(open).toBeFocused();
        expect(saves).toHaveLength(0);

        await open.click();
        const unitTab = modal.getByRole('tab', { name: '按单位批量授权' });
        const unit = modal.getByRole('checkbox', { name: /研发部/ });
        await unitTab.click();
        await expect(unit).toHaveAttribute('aria-checked', 'true');
        await expect(modal.getByRole('checkbox', { name: /运营部|产品部/ })).toHaveCount(0);
        await modal.getByRole('tab', { name: '直接搜索用户' }).click();
        await modal.getByLabel('直接搜索或输入用户').fill('new-reader');
        await modal.getByRole('button', { name: '添加成员', exact: true }).click();
        await save.click();
        await expect(modal).toBeHidden();
        expect(saves).toEqual([{ scope: 'shared', allowedUnits: ['研发部'], allowedUserIds: [206, 207] }]);

        await page.setViewportSize({ width: 390, height: 844 });
        await open.click();
        await expect(close).toBeInViewport({ ratio: 1 });
        await unitTab.click();
        await unit.click();
        await modal.getByRole('button', { name: '移除', exact: true }).first().click();
        await modal.getByRole('button', { name: '移除', exact: true }).click();
        await save.click();
        await expect(modal.getByRole('alert')).toContainText('请至少选择一个单位或个人');
        expect(saves).toHaveLength(1);
        await scope.selectOption('personal');
        await save.click();
        await expect(modal).toBeHidden();
        expect(saves.at(-1)).toEqual({ scope: 'personal', allowedUnits: [], allowedUserIds: [] });

        canShareAll = true;
        await open.click();
        await scope.selectOption('all');
        await save.click();
        await expect(modal).toBeHidden();
        expect(saves.at(-1)).toEqual({ scope: 'shared', allowedUnits: [], allowedUserIds: [] });
    });

    test('工具库独立新建触发器，处理工作流加载状态并保存配置', async ({ page }) => {
        test.setTimeout(60_000);
        await ensureBrowserSession(page);
        const suffix = Date.now().toString(36);
        const workflowName = `触发器验收工作流 ${suffix}`;
        const triggerName = `入站触发器 ${suffix}`;
        const workflow = await page.evaluate(async name => {
            const response = await window.Pivot.api.fetch('/api/agents/workflows', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, dagSpec: { nodes: [{ id: 'check', tool: 'agent.http', input: { url: 'https://example.com/health', method: 'GET' } }] } })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || '创建验收工作流失败');
            return data.workflow;
        }, workflowName);
        let triggerId;
        let releaseWorkflowLoad;
        let releaseLateWorkflowLoad;
        const workflowLoad = new Promise(resolve => { releaseWorkflowLoad = resolve; });
        try {
            await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench());
            const tools = page.locator('#mcp-workbench-modal');
            await tools.getByRole('tab', { name: '连接与凭据' }).click();
            await tools.getByRole('button', { name: '管理抽屉' }).click();
            const resources = page.locator('#agent-automation-resources-modal');
            const subtitle = resources.locator('#agent-automation-resources-subtitle');
            const editor = resources.locator('#agent-automation-resources-editor');
            const create = resources.getByRole('button', { name: '新建触发器', exact: true });
            const close = resources.getByRole('button', { name: '关闭安全凭据与自动化资源' });
            const back = editor.getByRole('button', { name: '返回列表' });
            const submit = editor.getByRole('button', { name: '创建触发器' });
            await expect(subtitle).toContainText('凭据内容只会加密');
            await resources.getByRole('tab', { name: '触发器' }).click();
            await expect(subtitle).toContainText('触发器只会启动已发布工作流');

            await page.route('**/api/agents/workflows', async route => {
                await workflowLoad;
                await route.fulfill({ status: 503, json: { error: '工作流暂时不可用' } });
            }, { times: 1 });
            await create.click();
            await expect(editor.getByRole('status')).toHaveText('正在加载已发布工作流…');
            await expect(back).toBeFocused();
            await expect(close).toHaveClass(/\bbtn-danger-outline\b/);
            await expect(close).toBeVisible();
            await expect(submit).toHaveCount(0);
            releaseWorkflowLoad();
            await expect(editor.getByRole('alert')).toHaveText('无法加载已发布工作流，请重试。');

            await page.route('**/api/agents/workflows', route => route.fulfill({ json: { data: [workflow] } }), { times: 1 });
            await editor.getByRole('button', { name: '重试' }).click();
            await expect(editor.getByRole('status')).toContainText('暂无可选的已发布工作流');
            await expect(submit).toHaveCount(0);

            const lateWorkflowLoad = new Promise(resolve => { releaseLateWorkflowLoad = resolve; });
            await page.route('**/api/agents/workflows', async route => {
                await lateWorkflowLoad;
                await route.fulfill({ json: { data: [{ ...workflow, published_version: 1 }] } });
            }, { times: 1 });
            await editor.getByRole('button', { name: '刷新工作流' }).click();
            await expect(back).toBeFocused();
            await back.click();
            await expect(create).toBeFocused();
            const lateResponse = page.waitForResponse(response => response.url().endsWith('/api/agents/workflows'));
            releaseLateWorkflowLoad();
            await (await lateResponse).finished();
            await expect(editor).toBeEmpty();

            const published = await page.evaluate(async id => (await window.Pivot.api.fetch(`/api/agents/workflows/${id}/publish`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 'current' })
            })).status, workflow.id);
            expect(published).toBe(200);
            await page.setViewportSize({ width: 390, height: 844 });
            await create.click();
            const name = editor.getByLabel('触发器名称');
            const workflowPicker = editor.getByLabel('已发布工作流');
            const type = editor.getByLabel('触发方式');
            const status = editor.getByRole('combobox', { name: '状态', exact: true });
            await expect(name).toBeFocused();
            await expect(name).toBeInViewport({ ratio: 1 });
            await expect(workflowPicker).toBeInViewport({ ratio: 1 });
            await expect(editor.getByRole('button', { name: '取消', exact: true })).toHaveCount(0);
            await name.fill(triggerName);
            await workflowPicker.selectOption(String(workflow.id));
            await status.selectOption('paused');
            await editor.getByLabel('去重字段路径').fill('event.id');
            await type.selectOption('file');
            await editor.getByLabel('监听目录').fill('测试目录');
            await type.selectOption('database');
            await expect(editor.getByLabel('增量查询 SQL')).toBeVisible();
            await type.selectOption('file');
            await expect(editor.getByLabel('监听目录')).toHaveValue('测试目录');
            await type.selectOption('webhook');
            await expect(editor.getByLabel('去重字段路径')).toHaveValue('event.id');
            await expect(name).toHaveValue(triggerName);
            await expect(workflowPicker).toHaveValue(String(workflow.id));
            await expect(status).toHaveValue('paused');

            const creation = page.waitForResponse(response => response.url().endsWith('/api/agents/triggers') && response.request().method() === 'POST');
            await submit.click();
            const response = await creation;
            expect(response.status()).toBe(201);
            const { trigger } = await response.json();
            triggerId = trigger.id;
            expect(trigger).toMatchObject({ name: triggerName, workflowId: Number(workflow.id), status: 'paused', triggerType: 'webhook', config: { dedupePath: 'event.id' } });
            await expect(resources.locator('#agent-automation-resources-notice')).toContainText('已生成新的访问地址');
            await expect(resources.locator('.agent-automation-resource-row').filter({ hasText: triggerName })).toContainText('已暂停');
            await close.click();

            await page.setViewportSize({ width: 1280, height: 800 });
            await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAgentDagWorkbench({ tab: 'workflows' }));
            const workflowRow = page.getByRole('row').filter({ hasText: workflowName });
            await workflowRow.getByTitle('更多操作').click();
            await workflowRow.getByRole('button', { name: '自动启动', exact: true }).click();
            await expect(subtitle).toContainText(workflowName);
            await create.click();
            await expect(workflowPicker).toHaveValue(String(workflow.id));
            await expect(workflowPicker).toBeDisabled();
            await back.click();
            await expect(create).toBeFocused();
        } finally {
            releaseWorkflowLoad();
            releaseLateWorkflowLoad?.();
            await page.evaluate(async ({ workflowId, triggerId }) => {
                if (triggerId) await window.Pivot.api.fetch(`/api/agents/triggers/${triggerId}`, { method: 'DELETE' });
                await window.Pivot.api.fetch(`/api/agents/workflows/${workflowId}`, { method: 'DELETE' });
            }, { workflowId: workflow.id, triggerId });
        }
    });

    test('工具库新建凭据共用共享弹窗，按实际名单配置并随表单保存', async ({ page }) => {
        test.setTimeout(60_000);
        await ensureBrowserSession(page);
        const suffix = Date.now().toString(36);
        const unit = `凭据验收单位 ${suffix}`;
        const username = `credential_reader_${suffix}`;
        const member = await page.evaluate(async ({ username, unit }) => {
            const addUser = async (account, nickname, userUnit) => {
                const response = await window.Pivot.api.fetch('/api/admin/users', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: account, nickname, unit: userUnit, role: 'user', password: 'E2eReader123' })
                });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || '无法创建共享验收用户');
                return data.user;
            };
            await addUser(`${username}_unit`, '单位接收人', unit);
            return addUser(username, '个人接收人', '');
        }, { username, unit });
        await page.route('**/api/agents/workflows/share-options', route => route.fulfill({
            status: 503,
            json: { error: '共享对象暂时不可用，请重试。' }
        }), { times: 1 });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench({ tab: 'credentials' }));
        await page.locator('#mcp-hub-create-credential').click();
        const resources = page.locator('#agent-automation-resources-modal');
        const editor = resources.locator('#agent-automation-resources-editor');
        const share = editor.getByRole('button', { name: '设置共享' });
        const summary = editor.getByRole('status');
        const secret = 'e2e-credential-placeholder';
        const name = `共享凭据验收 ${suffix}`;
        await editor.getByLabel('凭据名称').fill(name);
        await editor.getByLabel('引用名').fill(`CREDENTIAL_${suffix}`);
        await editor.getByLabel('凭据内容').fill(secret);
        await expect(summary).toHaveText('仅自己可用');
        await share.click();
        await expect(editor.getByRole('alert')).toContainText('共享对象暂时不可用');

        let writes = 0;
        page.on('request', request => {
            if (/\/api\/agents\/credentials(?:\/\d+)?$/.test(request.url()) && ['POST', 'PUT'].includes(request.method())) writes++;
        });
        await share.click();
        const modal = page.getByRole('dialog', { name: '凭据协作者与共享' });
        await expect(modal.locator('.pivot-collab-dialog')).toBeVisible();
        await expect(modal.locator('textarea')).toHaveCount(0);
        const scope = modal.getByLabel('共享范围');
        const close = modal.getByRole('button', { name: '关闭', exact: true });
        const save = modal.getByRole('button', { name: '保存', exact: true });
        await expect(close).toHaveClass(/\bbtn-danger-outline\b/);
        await expect(scope).toHaveValue('personal');
        await expect(scope.locator('option[value="all"]')).toHaveCount(1);
        await close.focus();
        await page.keyboard.press('Tab');
        await expect(scope).toBeFocused();
        await scope.selectOption('shared');
        await save.click();
        await expect(modal.getByRole('alert')).toContainText('请至少选择一个单位或个人');
        const unitTab = modal.getByRole('tab', { name: '按单位批量授权' });
        const unitCheckbox = modal.getByRole('checkbox', { name: new RegExp(unit) });
        await unitTab.click();
        await unitCheckbox.click();
        await modal.getByRole('tab', { name: '直接搜索用户' }).click();
        await modal.getByLabel('直接搜索或输入用户').fill(username);
        await modal.getByRole('button', { name: '添加成员', exact: true }).click();
        await save.click();
        await expect(modal).toBeHidden();
        await expect(share).toBeFocused();
        await expect(summary).toContainText(unit);
        await expect(summary).toContainText('1 名个人');
        await expect(editor.getByLabel('凭据内容')).toHaveValue(secret);
        expect(writes).toBe(0);

        await page.setViewportSize({ width: 390, height: 844 });
        await share.click();
        await expect(close).toBeInViewport({ ratio: 1 });
        await scope.selectOption('personal');
        await page.keyboard.press('Escape');
        await expect(modal).toBeHidden();
        await expect(share).toBeFocused();
        await expect(summary).toContainText(unit);
        const createResponse = page.waitForResponse(response => response.url().endsWith('/api/agents/credentials') && response.request().method() === 'POST');
        await editor.getByRole('button', { name: '创建凭据' }).click();
        const created = await createResponse;
        expect(created.status()).toBe(201);
        const { credential } = await created.json();
        expect(credential).toMatchObject({ scope: 'shared', allowed_units: [unit], allowed_user_ids: [member.id] });
        expect(JSON.stringify(credential)).not.toContain(secret);

        const row = resources.locator('.agent-automation-resource-row').filter({ hasText: name });
        await row.getByRole('button', { name: '编辑', exact: true }).click();
        await share.click();
        await expect(modal.getByText('个人接收人', { exact: true })).toBeVisible();
        await unitTab.click();
        await expect(unitCheckbox).toHaveAttribute('aria-checked', 'true');
        await scope.selectOption('personal');
        await save.click();
        const saveResponse = page.waitForResponse(response => response.url().endsWith(`/api/agents/credentials/${credential.id}`) && response.request().method() === 'PUT');
        await editor.getByRole('button', { name: '保存凭据' }).click();
        const updated = await saveResponse;
        expect(updated.status()).toBe(200);
        expect(updated.request().postDataJSON()).not.toHaveProperty('secretValue');
        expect((await updated.json()).credential).toMatchObject({ scope: 'personal', allowed_units: [], allowed_user_ids: [] });
        await expect(row).toContainText('仅自己可用');
    });

    test('个人工作台入口可打开并关闭所有按需工作区', async ({ page }) => {
        test.setTimeout(90_000);
        await ensureBrowserSession(page);
        await page.evaluate(() => {
            sessionStorage.setItem('pivot.agent.onboarding.dismissed', '1');
            window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('personal');
        });
        await expect(page.locator('#personal-workbench-modal')).toBeVisible();
        const onboardingSkip = page.locator('#personal-agent-onboarding [data-onboarding-action="skip"]');
        if (await onboardingSkip.isVisible()) {
            await onboardingSkip.click();
            await expect(page.locator('#personal-agent-onboarding')).toBeHidden();
        }

        const cases = [
            ['open-apps', '#apps-workbench-modal', '#apps-modal-close'],
            ['open-automation', '#agent-dag-workbench-modal', '#automation-close-btn'],
            ['open-knowledge', '#knowledge-workbench-modal', '#knowledge-modal-close'],
            ['open-tools', '#mcp-workbench-modal', '#mcp-modal-close'],
            ['open-settings', '#admin-container', '#admin-modal-close']
        ];
        let finishWorkflowLoad;
        const holdWorkflowLoad = new Promise(resolve => { finishWorkflowLoad = resolve; });
        await page.route('**/api/agents/workflows', async route => {
            await holdWorkflowLoad;
            await route.continue();
        }, { times: 1 });
        try {
            for (const [action, panel, close] of cases) {
                await page.locator(`[data-personal-action="${action}"]`).first().click();
                await expect(page.locator(panel)).toBeVisible({ timeout: 20_000 });
                await page.locator(close).click();
                await expect(page.locator(panel)).toBeHidden({ timeout: 15_000 });
                await expect(page.locator('#personal-workbench-modal')).toBeVisible({ timeout: 15_000 });
                if (action === 'open-automation') finishWorkflowLoad();
            }
        } finally {
            finishWorkflowLoad();
        }
    });

    test('统一分页与设置页分页均可翻页，并会钳制越界页码', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => {
            const pager = document.createElement('div');
            pager.id = 'pagination-contract-smoke';
            document.body.appendChild(pager);
            window.__workspacePaginationPages = [];
            window.Pivot.legacy.renderWorkspacePagination(pager, {
                total: 30,
                limit: 15,
                page: 99,
                onPageChange: pageNo => window.__workspacePaginationPages.push(pageNo)
            });
        });
        await expect(page.locator('#pagination-contract-smoke')).toContainText('第 2 / 2 页');
        await expect(page.locator('#pagination-contract-smoke button', { hasText: '下一页' })).toBeDisabled();
        await page.locator('#pagination-contract-smoke button', { hasText: '上一页' }).click();
        await expect.poll(() => page.evaluate(() => window.__workspacePaginationPages)).toEqual([1]);

        await page.evaluate(() => {
            const pager = document.getElementById('pagination-contract-smoke');
            window.__workspacePaginationPages = [];
            window.Pivot.legacy.renderWorkspacePagination(pager, {
                total: 30,
                limit: 15,
                page: 1,
                onPageChange: pageNo => window.__workspacePaginationPages.push(pageNo)
            });
        });
        await page.locator('#pagination-contract-smoke button', { hasText: '末页' }).click();
        await expect.poll(() => page.evaluate(() => window.__workspacePaginationPages)).toEqual([2]);

        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
        await expect(page.locator('#admin-container')).toBeVisible({ timeout: 15_000 });
        const modelsLoaded = page.waitForResponse(response => {
            const url = new URL(response.url());
            return url.pathname === '/api/models' && url.searchParams.get('limit') === '15';
        });
        await page.locator('#tab-models').click();
        await modelsLoaded;
        await expect(page.locator('#tab-content-models')).toBeVisible();
        await page.evaluate(() => {
            window.__settingsPaginationCalls = [];
            window.Pivot.legacy.loadTabData = async (tab, pageNo) => {
                window.__settingsPaginationCalls.push({ tab, pageNo });
            };
            window.renderPagination('models', 30, 1);
        });
        await page.locator('#pagination-models button', { hasText: '下一页' }).click();
        await expect.poll(() => page.evaluate(() => window.__settingsPaginationCalls)).toEqual([{ tab: 'models', pageNo: 2 }]);
    });

    test('chat shell loads safe HTML and Pivot module namespace', async ({ page }) => {
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await expect(page.locator('body')).toBeVisible();
        await page.waitForFunction('() => Boolean(window.Pivot && window.Pivot.modules && window.Pivot.html)');
        await page.waitForFunction('() => Boolean(window.Pivot.modules["chat.ui"])');
        await page.waitForFunction('() => Boolean(window.Pivot.modules["chat.attachments"])');
        await page.waitForFunction('() => Boolean(window.Pivot.modules["chat.messageVirtualizer"])');
    });

    test('Markdown code and formula vendors load only when a rendered message needs them', async ({ page }) => {
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction('() => Boolean(window.Pivot && window.renderMarkdown)');
        await expect(page.locator('script[src*="highlight.min.js"]')).toHaveCount(0);
        await expect(page.locator('script[src*="katex.min.js"]')).toHaveCount(0);
        await page.evaluate(() => window.renderMarkdown('```js\nconst value = 1;\n```\n\n$x^2$'));
        await page.waitForFunction('() => Boolean(window.hljs && window.katex)', null, { timeout: 10_000 });
        await expect(page.locator('script[src*="highlight.min.js"]')).toHaveCount(1);
        await expect(page.locator('script[src*="katex.min.js"]')).toHaveCount(1);
        await expect(page.locator('link[href*="katex.min.css"]')).toHaveCount(1);
    });

    test('knowledge workspace exposes RAG debug controls', async ({ page }) => {
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await expect(page.locator('#rag-debug-modal')).toHaveCount(1);
        await expect(page.locator('#rag-debug-history')).toHaveCount(0);
        await expect(page.locator('#rag-debug-results')).toHaveCount(1);
    });

    test('召回测试每次打开重置界面，带入聊天会明确请求知识库', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.());
        await expect(page.locator('#knowledge-workbench-modal')).toBeVisible({ timeout: 15_000 });
        const retrievalMenu = page.locator('.knowledge-action-menu').filter({ hasText: '知识工具' });
        await retrievalMenu.locator('summary').click();
        const openDebug = page.locator('#rag-debug-modal-open-btn');
        await expect(openDebug).toBeVisible();
        await openDebug.click();
        const debugModal = page.locator('#rag-debug-modal');
        await expect(debugModal).toBeVisible();
        await page.locator('#rag-debug-query').fill('上一轮调试问题');
        await page.locator('#rag-debug-results').evaluate(element => { element.textContent = '上一轮结果'; });
        await page.locator('#rag-debug-modal-close').click();
        if (!(await openDebug.isVisible())) await retrievalMenu.locator('summary').click();
        await openDebug.click();
        await expect(page.locator('#rag-debug-query')).toHaveValue('');
        await expect(page.locator('#rag-debug-results')).toContainText('请输入测试问题');
        await expect(page.locator('#rag-debug-history')).toHaveCount(0);

        await page.locator('#rag-debug-query').fill('请说明当前资料的审批流程');
        await page.locator('#rag-debug-results').evaluate(element => {
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.ragDebugChat = '请说明当前资料的审批流程';
            button.textContent = '带着资料去聊天';
            element.replaceChildren(button);
        });
        await page.locator('[data-rag-debug-chat]').click();
        await expect.poll(() => page.evaluate(() => window.Pivot.moduleApi('chat.autoRoute').getOverrides('请说明当前资料的审批流程').forceRag)).toBe(true);
        await expect(page.locator('#user-input')).toHaveValue('请说明当前资料的审批流程');
    });

    test('long chat opens at the newest message and remains scrollable both ways', async ({ page }) => {
        const authCheck = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/me').catch(() => null);
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await authCheck;
        await page.waitForFunction('() => Boolean(window.Pivot?.modules?.["chat.messageVirtualizer"])');
        await page.evaluate(() => window.Pivot?.api?.waitForInitialAuth?.());
        await page.evaluate(() => {
            const container = document.getElementById('message-container');
            document.body.appendChild(container);
            Object.assign(container.style, {
                display: 'flex',
                height: '600px',
                inset: '0',
                position: 'fixed',
                width: '900px',
                zIndex: '99999'
            });
            const records = Array.from({ length: 140 }, (_, index) => ({
                id: index + 1,
                role: index % 2 ? 'assistant' : 'user',
                content: 'virtual-message-' + (index + 1) + ' ' + 'variable height content '.repeat(18),
                created_at: '2026-08-17 12:00:00',
                token_count: index + 1
            }));
            window.Pivot.modules['chat.messageVirtualizer'].start({
                sessionId: 'virtual-scroll-smoke',
                records,
                page: { hasMore: false, beforeId: 1 }
            });
        });
        const readWindow = () => page.locator('#message-container').evaluate(container => ({
            distanceFromBottom: container.scrollHeight - container.clientHeight - container.scrollTop,
            firstId: Number(container.querySelector('.message')?.dataset.virtualMessageKey?.split(':')[1] || 0),
            lastId: Number(Array.from(container.querySelectorAll('.message')).at(-1)?.dataset.virtualMessageKey?.split(':')[1] || 0)
        }));

        await expect.poll(async () => (await readWindow()).lastId).toBe(140);
        await expect.poll(async () => (await readWindow()).distanceFromBottom).toBeLessThanOrEqual(5);
        const initial = await readWindow();

        await page.locator('#message-container').evaluate(container => {
            container.scrollTop = Math.max(0, container.scrollTop - 5000);
            container.dispatchEvent(new Event('scroll'));
        });
        await expect.poll(async () => (await readWindow()).firstId).toBeLessThan(initial.firstId);

        await page.locator('#message-container').evaluate(container => {
            container.scrollTop = container.scrollHeight;
            container.dispatchEvent(new Event('scroll'));
        });
        await expect.poll(async () => (await readWindow()).lastId).toBe(140);
        await expect.poll(async () => (await readWindow()).distanceFromBottom).toBeLessThanOrEqual(5);
    });

    test('对话保持默认直答，加号菜单提供附件、应用与已发布工作流', async ({ page }) => {
        await page.setViewportSize({ width: 1024, height: 520 });
        await page.addInitScript(() => {
            window.localStorage.setItem('pivot_chat_mcp_tool_mode', 'manual');
            window.localStorage.setItem('pivot_chat_mcp_tool_allowlist', JSON.stringify([
                'mcp.17.report.read_report',
                'mcp.17.report.list_reports',
                'mcp.17.report.export_report',
                'mcp.17.report.share_report',
                'mcp.17.report.refresh_report',
                'mcp.17.report.archive_report',
                'mcp.17.report.seventh_report'
            ]));
        });
        await page.route('**/api/mcp/tools', route => route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
                tools: [
                    { fullName: 'mcp.17.report.read_report', name: 'report.read_report', title: 'read report', displayTitle: '读取报表', description: 'Read a report.', displayDescription: '读取指定报表的数据与摘要。', searchAliases: ['读取报表', 'read report'], serverName: '报表工具' },
                    { fullName: 'mcp.17.report.list_reports', name: 'report.list_reports', title: '列出报表', serverName: '报表工具' },
                    { fullName: 'mcp.17.report.export_report', name: 'report.export_report', title: '导出报表', serverName: '报表工具' },
                    { fullName: 'mcp.17.report.share_report', name: 'report.share_report', title: '共享报表', serverName: '报表工具' },
                    { fullName: 'mcp.17.report.refresh_report', name: 'report.refresh_report', title: '刷新报表', serverName: '报表工具' },
                    { fullName: 'mcp.17.report.archive_report', name: 'report.archive_report', title: '归档报表', serverName: '报表工具' },
                    { fullName: 'mcp.17.report.seventh_report', name: 'report.seventh_report', title: '第七报表工具', serverName: '报表工具' },
                    { fullName: 'mcp.17.report.delete_report', name: 'report.delete_report', title: '删除报表', serverName: '报表工具' }
                ]
            })
        }));
        await ensureBrowserSession(page);
        await page.evaluate(() => {
            const models = window.Pivot.legacy._cachedModels || [];
            const visionModel = models.find(m => Number(m.supports_vision || 0) === 1);
            if (visionModel) {
                window.Pivot.legacy.selectDropdownModel(visionModel.id, true);
            } else {
                const currentId = document.getElementById('model-selector')?.value;
                const current = models.find(m => String(m.id) === String(currentId));
                if (current) current.supports_vision = 1;
                const uploadBtn = document.getElementById('chat-tools-menu-btn');
                if (uploadBtn) {
                    uploadBtn.disabled = false;
                    uploadBtn.style.opacity = '1';
                    uploadBtn.style.cursor = 'pointer';
                    uploadBtn.title = '添加文件或文件夹';
                }
            }
        });

        await expect(page.locator('#chat-auto-route-enabled')).toHaveCount(0);
        await expect(page.locator('#chat-rag-enabled')).toHaveCount(0);
        await expect(page.locator('#chat-mcp-enabled')).toHaveCount(0);
        await expect(page.locator('#chat-mode-trigger')).toHaveCount(0);
        await expect(page.locator('#chat-agent-execute-btn')).toHaveCount(0);
        await expect(page.locator('#chat-task-suggestion')).toHaveCount(0);
        await expect(page.locator('#user-input')).toHaveAttribute('placeholder', '输入消息… 需要指定资料或工具时可输入 @');
        await expect.poll(() => page.evaluate(() => (
            window.Pivot.moduleApi('chat.inputMenu').getAutoRouteEnabled()
        ))).toBe(true);

        await page.locator('#chat-tools-menu-btn').click();
        await expect(page.locator('#chat-tools-menu-panel')).toBeVisible();
        await expect(page.locator('#upload-file-choice')).toBeVisible();
        await expect(page.locator('#upload-folder-choice')).toBeVisible();
        await expect(page.locator('#open-apps-choice')).toBeVisible();
        await expect(page.locator('#open-published-workflows-choice')).toBeVisible();
        await expect(page.locator('#chat-tools-menu-panel button:not([data-chat-app-command])')).toHaveCount(4);
        await expect(page.locator('#chat-tools-menu-panel button[data-chat-app-command]')).toHaveCount(0);
        const attachmentMenuBounds = await page.locator('#chat-tools-menu-panel').evaluate(panel => {
            const rect = panel.getBoundingClientRect();
            return { top: rect.top, bottom: rect.bottom, viewportHeight: window.innerHeight };
        });
        expect(attachmentMenuBounds.top).toBeGreaterThanOrEqual(11.5);
        expect(attachmentMenuBounds.bottom).toBeLessThanOrEqual(attachmentMenuBounds.viewportHeight - 11.5);

        // 裸 @ 同时提供知识库、Wiki 综合和当前执行白名单内工具的能力范围选择；选中工具仅形成显式候选，
        // 不会绕过后续的本会话授权与重新发送步骤。
        await page.locator('#user-input').fill('@');
        await expect(page.locator('[data-route-mention-scope]')).toHaveCount(3);
        await expect(page.locator('[data-route-mention-scope="collection"]')).toBeVisible();
        await expect(page.locator('[data-route-mention-scope="wiki"]')).toBeVisible();
        await expect(page.locator('[data-route-mention-scope="tool"]')).toBeVisible();
        await expect(page.locator('.chat-route-mention-item')).toHaveCount(0);
        await page.locator('[data-route-mention-scope="tool"]').click();
        const mentionSearch = page.locator('.chat-route-mention-search');
        await expect(mentionSearch).toBeVisible();
        await expect(page.locator('.chat-route-mention-result-summary')).toHaveText('已显示 1–6 / 7');
        await expect(page.locator('.chat-route-mention-item')).toHaveCount(6);
        await page.locator('.chat-route-mention-pager button', { hasText: '下一页' }).click();
        await expect(page.locator('.chat-route-mention-result-summary')).toHaveText('已显示 7–7 / 7');
        await expect(page.locator('.chat-route-mention-item', { hasText: '@第七报表工具' })).toBeVisible();
        await page.locator('.chat-route-mention-pager button', { hasText: '上一页' }).click();
        await expect(page.locator('.chat-route-mention-result-summary')).toHaveText('已显示 1–6 / 7');
        await mentionSearch.fill('read report');
        const allowedTool = page.locator('.chat-route-mention-item', { hasText: '@读取报表' });
        await expect(allowedTool).toBeVisible();
        await expect(page.locator('#chat-route-mention-menu')).toContainText('@读取报表');
        await expect(page.locator('#chat-route-mention-menu')).not.toContainText('@read report');
        await expect(page.locator('.chat-route-mention-item', { hasText: '@删除报表' })).toHaveCount(0);
        await allowedTool.click();
        await expect(page.locator('#user-input')).toHaveValue('@读取报表 ');
        await expect.poll(() => page.evaluate(() => (
            window.Pivot.moduleApi('chat.inputMenu').getRouteOverrides(document.getElementById('user-input').value)
        ))).toEqual({ collections: [], tools: ['mcp.17.report.read_report'], wikiSpaces: [] });
    });

    test('普通发送默认保持直答不触发通用任务，自然纠正与知识库问答正常生效', async ({ page }) => {
        const requests = [];
        const agentRunRequests = [];
        page.on('request', request => {
            if (new URL(request.url()).pathname === '/api/chat' && request.method() === 'POST') {
                requests.push(request.postDataJSON());
            }
            if (/^\/api\/agents\/runs\//.test(new URL(request.url()).pathname) && request.method() === 'GET') {
                agentRunRequests.push(request.url());
            }
        });
        const login = await page.request.post('/api/auth/login', {
            data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
        });
        expect(login.ok()).toBeTruthy();
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const modelName = `E2E explicit agent ${Date.now()}`;
        const created = await page.request.post('/api/models', {
            headers: { 'x-csrf-token': csrf },
            data: { name: modelName, url: process.env.E2E_MODEL_URL, model_name: 'e2e-explicit-agent' }
        });
        expect(created.ok()).toBeTruthy();
        const models = await (await page.request.get('/api/models?limit=100')).json();
        const model = (models.data || []).find(item => item.name === modelName);
        expect(model).toBeTruthy();
        const defaultResponse = await page.request.put('/api/settings/default-model', {
            headers: { 'x-csrf-token': csrf }, data: { default_model_id: model.id }
        });
        expect(defaultResponse.ok()).toBeTruthy();
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat'));
        await page.evaluate(() => Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: undefined }));
        await expect(page.locator('#user-input')).toBeVisible({ timeout: 10_000 });
        await page.locator('#user-input').fill('请简要解释什么是向量检索。');
        await page.locator('#send-btn').click();
        await expect.poll(() => requests.length).toBe(1);
        expect(requests[0].chatMode).toBe('normal');
        expect(requests[0].clientRequestId).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
        await expect(page.locator('#send-btn')).toBeVisible();
        await expect(page.locator('.chat-task-suggestion-card')).toHaveCount(0);

        const reportResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat' && response.request().method() === 'POST').then(response => response.text());
        await page.locator('#user-input').fill('请汇总本周订单，核对异常并生成一份风险报告。');
        await page.locator('#send-btn').click();
        await expect.poll(() => requests.length).toBe(2);
        expect(requests[1].chatMode).toBe('normal');
        expect(requests[1].clientRequestId).not.toBe(requests[0].clientRequestId);
        const reportStream = await reportResponse;
        expect(reportStream).not.toContain('"status":"automatic_execution"');
        expect(reportStream).not.toContain('"type":"agent_handoff"');
        expect(agentRunRequests).toHaveLength(0);
        await expect(page.locator('.chat-task-suggestion-card')).toHaveCount(0);
        expect(requests).toHaveLength(2);

        await expect(page.locator('#send-btn')).toBeVisible();
        const correctionResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat' && response.request().method() === 'POST').then(response => response.text());
        await page.locator('#user-input').fill('我只是问一下，不需要执行');
        await page.locator('#send-btn').click();
        const correctionStream = await correctionResponse;
        expect(correctionStream).toContain('"status":"corrected"');
        expect(correctionStream).not.toContain('"status":"automatic_execution"');
        await expect(page.locator('.chat-route-feedback-form')).toHaveCount(0);
        expect(requests).toHaveLength(3);

        await expect(page.locator('#send-btn')).toBeVisible();
        const knowledgeResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/chat' && response.request().method() === 'POST').then(response => response.text());
        await page.locator('#user-input').fill('我们公司婚假有几天？');
        await page.locator('#send-btn').click();
        const knowledgeStream = await knowledgeResponse;
        expect(knowledgeStream).toContain('"type":"rag"');
        expect(knowledgeStream).not.toContain('"status":"automatic_execution"');
        expect(requests).toHaveLength(4);
    });

    test('个人工作台无需首次配置，移除首页偏好与记忆区块且刷新后不弹向导', async ({ page }) => {
        await ensureBrowserSession(page);
        for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: 844 });
            await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('personal'));
            await expect(page.locator('#personal-workbench-modal')).toBeVisible();
            await expect(page.locator('#personal-agent-onboarding')).toHaveCount(0);
            await expect(page.locator('#personal-assistant-list')).toHaveCount(0);
        }
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.locator('#personal-agent-onboarding')).toHaveCount(0);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat'));
        await expect(page.locator('#user-input')).toBeVisible();
    });

    test('自然纠正替代路由表单，管理员区分异常复核和自动归档', async ({ page }) => {
        await page.route('**/api/stats/observability/decision-feedback?*', route => {
            const archived = new URL(route.request().url()).searchParams.get('reviewStatus') === 'not_required';
            return route.fulfill({
                contentType: 'application/json', body: JSON.stringify({
                    data: [{
                        feedback_id: archived ? 'archived' : 'incident', decision_id: 'decision-correction', scenario: 'chat.execution',
                        selected_action_id: 'agent_run', corrected_action_id: 'direct_answer', review_status: archived ? 'not_required' : 'pending',
                        username: 'admin', session_title: '纠正回归', query_preview: '请分析订单',
                        metadata: {
                            note: '我只是问一下，不需要执行', reviewReasons: archived ? [] : ['execution_scope'],
                            naturalCorrection: { sourceMessageId: 12, priorMessageId: 10, applied: { pausedRunIds: ['r'] } }, executionEvidence: []
                        }
                    }]
                })
            });
        });
        await ensureBrowserSession(page);
        const replay = await page.evaluate(() => {
            const holder = document.createElement('div');
            document.body.appendChild(holder);
            const streaming = window.Pivot.moduleApi('chat.streaming');
            streaming.renderAssistantRouteMetadata(holder, { decisions: [{ decisionId: 'd', scenario: 'chat.execution', selectedActionId: 'agent_run', allowedActionIds: ['agent_run', 'direct_answer'] }] });
            const retiredControls = holder.querySelectorAll('[data-chat-trace-action="decision-feedback"], .chat-route-feedback-form').length;
            streaming.renderAssistantTraceEvent(holder, { type: 'route', status: 'corrected', message: '已暂停当前任务，并按本次要求调整处理方式' });
            const visibleText = holder.textContent;
            holder.remove();
            return { retiredControls, visibleText };
        });
        expect(replay.retiredControls).toBe(0);
        expect(replay.visibleText).toContain('已暂停当前任务');
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await expect(page.locator('#tab-decision-review')).toHaveCount(0);
        await page.locator('#tab-monitor').click();
        await page.locator('#monitor-quality-tab').click();
        await expect(page.locator('#route-feedback-review-list')).toContainText('任务执行与续接');
        await expect(page.locator('#route-feedback-review-list')).toContainText('任务执行范围纠正');
        const tableScroll = await page.locator('.route-feedback-table-wrap').evaluate(element => {
            element.scrollLeft = element.scrollWidth;
            const reached = element.scrollLeft > 0;
            element.scrollLeft = 0;
            return reached;
        });
        expect(tableScroll).toBeTruthy();
        await page.screenshot({ path: path.resolve(__dirname, '../../output/quality-navigation-desktop.png') });
        await page.locator('#route-feedback-review-list [data-route-feedback-detail]').first().click();
        await expect(page.locator('#route-feedback-detail-modal')).toBeVisible();
        await expect(page.locator('#route-feedback-detail-content')).toContainText('sourceMessageId');
        for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: 844 });
            const box = await page.locator('.route-feedback-detail-dialog').boundingBox();
            expect(box.x).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
            const overflow = await page.locator('#route-feedback-detail-content').evaluate(element => element.scrollWidth - element.clientWidth);
            expect(overflow).toBeLessThanOrEqual(1);
            if (width === 390) await page.screenshot({ path: path.resolve(__dirname, '../../output/quality-navigation-mobile.png') });
        }
        await page.setViewportSize({ width: 1280, height: 844 });
        await page.locator('#route-feedback-detail-footer').getByRole('button', { name: '关闭', exact: true }).click();
        await page.locator('#route-feedback-status-filter').selectOption('not_required');
        await expect(page.locator('#route-feedback-review-list')).toContainText('无需逐条复核');
        await expect(page.locator('#route-feedback-review-list [data-route-feedback-review]')).toHaveCount(0);
        await page.evaluate(() => window.Pivot.legacy.switchTab('route-feedback'));
        await expect(page.locator('#monitor-quality-tab')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('#monitor-overview-panel')).toBeHidden();
        await page.locator('#monitor-quality-tab').focus();
        await page.keyboard.press('Home');
        await expect(page.locator('#monitor-overview-tab')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('#monitor-overview-panel')).toBeVisible();
        await page.locator('#monitor-quality-tab').click();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
        await expect(page.locator('#monitor-quality-tab')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('#decision-review-feedback-panel')).toBeVisible();
    });

    test('chat Agent detail button lazy-loads the task detail and shows safe reasoning summary', async ({ page }) => {
        await page.route(/\/api\/agents\/runs\/run-lazy-detail\/context-windows(?:\?.*)?$/, route => route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({ data: [{ window_version: 1, status: 'active', opened_reason: '开始执行' }] })
        }));
        await page.route(/\/api\/agents\/runs\/run-lazy-detail\/world-states(?:\?.*)?$/, route => route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({ data: [{ snapshot_version: 7, state: { detail: '<img src=x onerror=alert(1)>' } }] })
        }));
        await page.route(/\/api\/agents\/runs\/run-lazy-detail(?:\?.*)?$/, route => route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
                run: {
                    id: 'run-lazy-detail',
                    title: '连续 Agent 测试任务',
                    goal: '检查详情按钮和执行判断摘要',
                    status: 'running',
                    run_mode: 'standard',
                    tool_policy: 'builtin_only',
                    metadata: {},
                    created_at: '2026-08-24 14:00:00'
                },
                steps: [{
                    step_index: 1,
                    type: 'plan',
                    title: '先检查当前任务上下文',
                    output: { thought: '先检查当前任务上下文', action: 'final', answer: '测试' },
                    status: 'success',
                    duration_ms: 12
                }],
                dagNodes: [],
                progress: { stepCount: 1, roundCount: 1, maxSteps: 30, percent: 20, totalDurationMs: 12 },
                trace: {
                    spans: [{
                        id: 'trace-lazy-detail',
                        name: 'plan',
                        span_type: 'plan',
                        status: 'error',
                        duration_ms: 12,
                        error_message: '<img src=x onerror=alert(1)>'
                    }],
                    summary: { errorCount: 1 }
                },
                checkpoints: { total: 0 }
            })
        }));
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction('() => Boolean(window.attachChatAgentControls && window.ensureWorkspaceScripts)');
        await page.evaluate(() => {
            const card = document.createElement('div');
            card.id = 'chat-agent-detail-smoke';
            card.style.position = 'fixed';
            card.style.inset = '20px auto auto 20px';
            card.style.zIndex = '99999';
            card.style.background = 'white';
            const actions = document.createElement('div');
            actions.className = 'message-actions';
            card.appendChild(actions);
            document.body.appendChild(card);
            window.attachChatAgentControls(card, 'run-lazy-detail', 'running');
        });

        await page.locator('#chat-agent-detail-smoke .chat-agent-controls button', { hasText: '详情' }).click();
        await expect(page.locator('#agent-run-detail-modal')).toBeVisible();
        await expect(page.locator('#agent-run-detail')).toContainText('先检查当前任务上下文');
        const processPanel = page.locator('#agent-run-detail details.agent-run-process');
        if (!(await processPanel.evaluate(element => element.open))) await processPanel.locator(':scope > summary').click();
        const tracePanel = processPanel.locator('details.agent-trace-panel');
        await expect(tracePanel).toBeVisible();
        await tracePanel.locator(':scope > summary').click();
        const traceBar = tracePanel.locator('.agent-trace-track rect');
        await expect(traceBar).toHaveAttribute('width', '100.00');
        expect(await traceBar.evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(0);
        const traceDetail = tracePanel.locator('details.agent-trace-detail');
        await traceDetail.locator(':scope > summary').click();
        await expect(traceDetail).toContainText('<img src=x onerror=alert(1)>');
        await expect(traceDetail.locator('img')).toHaveCount(0);
        const diagnostics = page.locator('#agent-run-detail .agent-run-harness-diagnostics');
        await diagnostics.locator(':scope > summary').click();
        await expect(diagnostics.locator('[data-agent-harness-panel="context"]')).toContainText('开始执行');
        await diagnostics.locator('[data-agent-harness-diagnostic-tab="world"]').click();
        await expect(diagnostics.locator('[data-agent-harness-panel="world"]')).toContainText('快照 7');
        await expect(diagnostics.locator('[data-agent-harness-panel="world"] img')).toHaveCount(0);
        await page.evaluate(() => window.Pivot.legacy.openAgentRun('run-lazy-detail', { silent: true }));
        await expect(page.locator('#agent-run-detail details.agent-run-process')).toHaveAttribute('open', '');
        await expect(page.locator('#agent-run-detail details.agent-trace-panel')).toHaveAttribute('open', '');
        await expect(page.locator('#agent-run-detail details.agent-trace-detail')).toHaveAttribute('open', '');
        await expect(page.locator('#agent-run-detail [data-agent-harness-diagnostic-tab="world"]')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('#agent-run-detail [data-agent-harness-panel="world"]')).toContainText('快照 7');
    });

    test('chat desktop connector sync uses the desktop bridge without browser heartbeat', async ({ page }) => {
        let browserHeartbeats = 0;
        await page.route('**/api/mcp/local-device/heartbeat', async route => {
            browserHeartbeats++;
            await route.fulfill({ status: 500, body: 'unexpected' });
        });
        await page.goto('/chat', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction('() => typeof window.syncChatLocalMcpBridgeBeforeSend === "function"');
        const result = await page.evaluate(async () => {
            const calls = [];
            window.pivotDesktop = {
                getLocalAuthorizationStatus: async () => ({ grants: { local_database: { authorized: true } } }),
                syncLocalMcpConnector: async () => { calls.push('sync'); return { status: 'ok' }; },
                getLocalMcpConnectorStatus: async () => { calls.push('status'); return { running: true, identity: { deviceName: '测试电脑' } }; }
            };
            const debug = await window.syncChatLocalMcpBridgeBeforeSend();
            return { calls, debug };
        });
        expect(result.calls).toEqual(['sync', 'status']);
        expect(result.debug.status).toBe('persistent_connector_synced');
        expect(result.debug.grants.local_database).toBe(true);
        expect(browserHeartbeats).toBe(0);
    });

    test('管理员的旧评测链接迁移到对话诊断，模型配置照常进入', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await expect(page.locator('#admin-container')).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('#tab-evaluation-review')).toHaveCount(0);
        await page.evaluate(() => window.Pivot.legacy.switchTab('decision-gold-review'));
        await expect(page.locator('#monitor-quality-tab')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('#decision-review-feedback-panel')).toBeVisible();
        const archived = await page.request.get('/api/stats/observability/decision-evaluation-sets/v2/cases');
        expect(archived.status()).toBe(410);
        expect((await archived.json()).code).toBe('DECISION_LEARNING_RETIRED');
        await page.evaluate(() => window.Pivot.legacy.switchTab('models', { subtab: 'evaluation' }));
        await expect(page.locator('#tab-content-models')).toBeVisible();
    });

    test('普通用户无法通过旧审核入口或保存状态打开管理员质量与评测数据', async ({ page, browser }) => {
        await ensureBrowserSession(page);
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const username = `quality_user_${Date.now()}`;
        const password = 'QualityUser123!';
        const created = await page.request.post('/api/admin/users', { headers: { 'x-csrf-token': csrf }, data: { username, password, nickname: '质量权限回归', unit: 'QA', role: 'user' } });
        expect(created.ok()).toBeTruthy();
        const context = await browser.newContext();
        try {
            const login = await context.request.post(`${process.env.PIVOT_E2E_BASE_URL}/api/auth/login`, { data: { username, password } });
            expect(login.ok()).toBeTruthy();
            const regular = await context.newPage();
            await regular.goto(`${process.env.PIVOT_E2E_BASE_URL}/chat`, { waitUntil: 'domcontentloaded' });
            await regular.evaluate(() => {
                sessionStorage.setItem('pivot_settings_tab', 'decision-review');
                sessionStorage.setItem('pivot_settings_decision_review_subtab', 'gold');
                sessionStorage.setItem('pivot_settings_models_section', 'evaluation');
            });
            await regular.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
            await expect(regular.locator('#tab-content-models')).toBeVisible();
            await expect(regular.locator('#tab-evaluation-review')).toHaveCount(0);
            await regular.evaluate(() => window.Pivot.legacy.switchTab('evaluation-review'));
            await expect(regular.locator('#tab-content-models')).toBeVisible();
            await expect(regular.locator('#tab-monitor')).toBeHidden();
            await regular.evaluate(() => window.Pivot.legacy.switchTab('route-feedback'));
            await expect(regular.locator('#decision-review-feedback-panel')).toBeHidden();
            const feedback = await context.request.get(`${process.env.PIVOT_E2E_BASE_URL}/api/stats/observability/decision-feedback`);
            const evaluation = await context.request.get(`${process.env.PIVOT_E2E_BASE_URL}/api/stats/observability/decision-evaluation-sets/v2/cases`);
            expect(feedback.status()).toBe(403);
            expect(evaluation.status()).toBe(403);
        } finally { await context.close(); }
    });

    test('usage audit workspace switches between statistics, details and report', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.route('**/api/stats/details?*', route => route.fulfill({ json: { total: 3, data: [
            { role: 'chat_provider', token_count: 24 },
            { role: 'chat_estimated', token_count: 15 },
            { role: 'chat_mixed', token_count: 18 }
        ] } }));

        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
        await expect(page.locator('#admin-container')).toBeVisible();
        await page.locator('#tab-usage').click();

        await expect(page.locator('#usage-title')).toHaveText('用量统计');
        await expect(page.locator('#tab-content-stats')).toBeVisible();
        await expect(page.locator('#tab-content-details')).toBeHidden();
        await expect(page.locator('#tab-content-report')).toBeHidden();

        await page.locator('#usage-subtab-details').click();
        await expect(page.locator('#usage-subtab-details')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('#usage-title')).toHaveText('用量明细');
        await expect(page.locator('#tab-content-stats')).toBeHidden();
        await expect(page.locator('#tab-content-details')).toBeVisible();
        for (const source of ['对话 · 端点报告', '对话 · 估算', '对话 · 部分估算']) {
            await expect(page.locator('#details-list-body').getByRole('cell', { name: source, exact: true })).toBeVisible();
        }

        await page.locator('#usage-subtab-report').click();
        await expect(page.locator('#usage-subtab-report')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('#usage-title')).toHaveText('审计报表');
        await expect(page.locator('#tab-content-details')).toBeHidden();
        await expect(page.locator('#tab-content-report')).toBeVisible();
        await expect(page.locator('#report-query-btn')).toBeVisible();
    });

    test('知识库预加载配置后，设置工作区仍会绑定运行时参数和记忆操作', async ({ page }) => {
        test.setTimeout(60_000);
        await ensureBrowserSession(page);

        // 知识库会按需预加载 admin-settings.js；这里刻意在设置模板挂载前走这条路径，
        // 防止脚本缓存后设置页的事件监听未重新绑定。
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.());
        await expect(page.locator('#knowledge-workbench-modal')).toBeVisible({ timeout: 15_000 });

        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
        await expect(page.locator('#admin-container')).toBeVisible({ timeout: 15_000 });

        await page.locator('#tab-memories').click();
        await expect(page.locator('#memory-refresh-btn')).toBeVisible();
        await page.evaluate(() => {
            window.__memoryRefreshCalls = 0;
            window.Pivot.legacy.loadMemories = async () => { window.__memoryRefreshCalls += 1; };
        });
        await page.locator('#memory-refresh-btn').click();
        await expect.poll(() => page.evaluate(() => window.__memoryRefreshCalls)).toBe(1);

        await page.locator('#tab-global-params').click();
        await expect(page.locator('#runtime-settings-page-refresh')).toBeVisible();
        await page.evaluate(() => {
            window.__runtimeSettingsRefreshCalls = 0;
            window.Pivot.legacy.loadSettings = async () => { window.__runtimeSettingsRefreshCalls += 1; };
        });
        await page.locator('#runtime-settings-page-refresh').click();
        await expect.poll(() => page.evaluate(() => window.__runtimeSettingsRefreshCalls)).toBe(1);
    });

    test('长期记忆使用记录在设置页首次加载后可打开', async ({ page }) => {
        await ensureBrowserSession(page);
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const created = await page.request.post('/api/memories/remember', {
            headers: csrf ? { 'x-csrf-token': csrf } : {},
            data: { content: '使用记录按钮的首次加载回归验证内容。', type: 'fact', scope: 'user' }
        });
        expect(created.ok()).toBeTruthy();
        const memory = await created.json();
        expect(memory?.id).toBeTruthy();

        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await expect(page.locator('#admin-container')).toBeVisible({ timeout: 15_000 });
        await page.locator('#tab-memories').click();
        const usageButton = page.locator(`[data-memory-action="usage"][data-memory-id="${memory.id}"]`);
        await expect(usageButton).toBeVisible({ timeout: 15_000 });
        const usageResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/memories/${memory.id}/usage`);
        await usageButton.click();
        await expect((await usageResponse).ok()).toBeTruthy();
        await expect(page.locator('#memory-source-modal')).toBeVisible();
        await expect(page.locator('#memory-source-body')).toContainText('实际使用记录');
        await expect.poll(() => page.evaluate(() => {
            const modal = document.querySelector('#memory-source-modal .memory-source-modal');
            return modal
                ? Math.round(modal.getBoundingClientRect().width) === Math.round(Math.min(960, window.innerWidth - 32))
                : false;
        })).toBe(true);
    });

    test('长期记忆导出提供真实下载并使用重复读一致性快照', async ({ page }) => {
        await ensureBrowserSession(page);
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const createdIds = [];
        for (const suffix of ['甲', '乙']) {
            const response = await page.request.post('/api/memories/remember', {
                headers: csrf ? { 'x-csrf-token': csrf } : {},
                data: { content: `用于导出回归验证的独立长期记忆${suffix}。`, type: 'fact', scope: 'user' }
            });
            expect(response.ok()).toBeTruthy();
            createdIds.push(String((await response.json()).id));
        }
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await expect(page.locator('#admin-container')).toBeVisible({ timeout: 15_000 });
        await page.locator('#tab-memories').click();
        const downloadEvent = page.waitForEvent('download');
        await page.locator('#memory-export-btn').click();
        const download = await downloadEvent;
        const exported = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
        expect(exported.consistency).toBe('repeatable_read_snapshot');
        expect(exported.complete).toBe(true);
        expect(exported.exportedCount).toBe(exported.memories.length);
        for (const id of createdIds) expect(exported.memories.some(memory => String(memory.id) === id)).toBe(true);
        await expect(page.getByText(/一致性快照/)).toBeVisible();
    });

    test('长期记忆合并建议使用独立弹窗，评测取消编辑不占用字段操作行', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.route('**/api/memories/merge-suggestions?limit=20', async route => route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
                success: true,
                suggestions: [{
                    score: 0.92,
                    primary: { id: 101, type: 'fact', content: '项目交付采用受控目录。' },
                    duplicate: { id: 102, type: 'fact', content: '项目文件通过授权目录交付。' }
                }]
            })
        }));
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const evaluation = await page.request.post('/api/memories/evaluations/cases', {
            headers: csrf ? { 'x-csrf-token': csrf } : {},
            data: { name: '评测编辑布局', query: '验证评测取消编辑按钮布局' }
        });
        expect(evaluation.ok()).toBeTruthy();
        const evaluationCase = (await evaluation.json()).case;
        expect(evaluationCase?.id).toBeTruthy();

        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await expect(page.locator('#admin-container')).toBeVisible({ timeout: 15_000 });
        await page.locator('#tab-memories').click();

        await page.locator('#memory-merge-suggestions-btn').click();
        await expect(page.locator('#memory-merge-modal')).toBeVisible();
        await expect(page.locator('#memory-merge-body')).toContainText('项目交付采用受控目录。');
        await expect(page.locator('#memory-merge-panel')).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => {
            const modal = document.querySelector('#memory-merge-modal .memory-merge-modal');
            return modal
                ? Math.round(modal.getBoundingClientRect().width) === Math.round(Math.min(900, window.innerWidth - 32))
                : false;
        })).toBe(true);
        await page.locator('#memory-merge-close').click();
        await expect(page.locator('#memory-merge-modal')).toBeHidden();

        await page.locator('#memory-evaluations-open-btn').click();
        const editButton = page.locator(`[data-memory-evaluation-action="edit"][data-memory-evaluation-id="${evaluationCase.id}"]`);
        await expect(editButton).toBeVisible({ timeout: 15_000 });
        await editButton.click();
        const resetButton = page.locator('#memory-evaluation-reset-btn');
        await expect(resetButton).toBeVisible();
        await expect.poll(() => resetButton.evaluate(button => button.closest('.memory-eval-form-head-actions') !== null)).toBe(true);
        await expect.poll(() => page.locator('.field-actions').evaluate(actions => !actions.contains(document.getElementById('memory-evaluation-reset-btn')))).toBe(true);
        await resetButton.click();
        await expect(resetButton).toBeHidden();
        await expect(page.locator('#memory-evaluation-case-form button[type="submit"]')).toHaveText('添加用例');
    });

    test('长期记忆没有失败任务时重试按钮仍提供明确反馈', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: false }));
        await expect(page.locator('#admin-container')).toBeVisible({ timeout: 15_000 });
        await page.locator('#tab-memories').click();
        const retryButton = page.locator('#memory-jobs-retry-btn');
        await expect(retryButton).toBeVisible({ timeout: 15_000 });
        await expect(retryButton).toBeEnabled();
        const retryResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/memories/jobs/retry');
        await retryButton.click();
        await expect((await retryResponse).ok()).toBeTruthy();
        await expect(page.locator('#toast-container')).toContainText('没有可重试的失败任务');
        await expect(page.locator('#memory-jobs-panel')).toContainText('0 失败');
    });

    test('system monitor renders RAG diagnostics and embedding latency state', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
        await page.locator('#tab-monitor').click();

        await expect(page.locator('#tab-content-monitor')).toBeVisible();
        await page.locator('#monitor-overview-tab').click();
        await expect(page.locator('#monitor-summary-grid')).toContainText('HTTP P95');
        await page.locator('#monitor-services-tab').click();
        await expect(page.locator('#monitor-rag-storage-list')).toContainText('检索诊断（24h）');
        await expect(page.locator('#monitor-rag-latency-trend')).toContainText(/Embedding|暂无/);
    });

    test('model configuration sends the native tool-call mode selected by an administrator', async ({ page }) => {
        let savedPayload = null;
        await page.route('**/api/models', async route => {
            if (route.request().method() !== 'POST') return route.continue();
            savedPayload = route.request().postDataJSON();
            return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true }) });
        });
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAdminPanel?.({ restore: true }));
        await page.locator('#tab-models').click();
        await page.locator('#model-add-btn').click();
        await expect(page.locator('#m-tool-call-mode')).toHaveValue('auto');
        await page.locator('#m-name').fill('E2E tool mode');
        await page.locator('#m-url').fill('https://models.example.com/v1');
        await page.locator('#m-model').fill('e2e-tool-mode');
        await page.locator('#m-tool-call-mode').selectOption('disabled');
        await page.locator('#m-submit-btn').click();
        await expect.poll(() => savedPayload).not.toBeNull();
        expect(savedPayload.tool_call_mode).toBe('disabled');
    });

    test('chat submits an SSE request and renders the persisted streaming answer', async ({ page }) => {
        const login = await page.request.post('/api/auth/login', {
            data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
        });
        expect(login.ok()).toBeTruthy();
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const modelName = `E2E real model ${Date.now()}`;
        const created = await page.request.post('/api/models', {
            headers: { 'x-csrf-token': csrf },
            data: { name: modelName, url: process.env.E2E_MODEL_URL, model_name: 'e2e-real-model' }
        });
        expect(created.ok()).toBeTruthy();
        const modelsResponse = await page.request.get('/api/models?limit=100');
        expect(modelsResponse.ok()).toBeTruthy();
        const modelsBody = await modelsResponse.json();
        const model = (modelsBody.data || []).find(item => item.name === modelName);
        expect(model).toBeTruthy();
        const defaultResponse = await page.request.put('/api/settings/default-model', {
            headers: { 'x-csrf-token': csrf },
            data: { default_model_id: model.id }
        });
        expect(defaultResponse.ok()).toBeTruthy();
        await ensureBrowserSession(page);
        await expect(page.locator(`#model-dropdown-list .model-item[data-id="${model.id}"]`)).toHaveCount(1, { timeout: 15_000 });
        await expect(page.locator('#model-selector')).toHaveValue(String(model.id));
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat'));
        await expect(page.locator('#user-input')).toBeVisible({ timeout: 10_000 });
        await page.locator('#user-input').fill('请返回一段 E2E 流式文本');
        const chatResponsePromise = page.waitForResponse(response => response.url().endsWith('/api/chat'));
        await page.locator('#send-btn').click();
        const chatResponse = await chatResponsePromise;
        expect(chatResponse.ok()).toBeTruthy();
        await expect(page.locator('#message-container')).toContainText('真实 E2E 流式回答', { timeout: 20_000 });
        await expect(page.locator('#send-btn')).toBeVisible();
        await page.evaluate(async () => window.Pivot.legacy.selectSession(window.Pivot.legacy.getStoredActiveChatSession()));
        await expect.poll(() => page.evaluate(() => window.Pivot.moduleApi('chat.messageVirtualizer').isActive())).toBe(true);
        await page.locator('#user-input').fill('再次返回 E2E 流式文本');
        const secondResponse = page.waitForResponse(response => response.url().endsWith('/api/chat'));
        await page.locator('#send-btn').click();
        expect((await secondResponse).ok()).toBeTruthy();
        await expect(page.locator('#send-btn')).toBeVisible({ timeout: 20_000 });
        await expect.poll(() => page.evaluate(() => window.Pivot.moduleApi('chat.messageVirtualizer').isActive())).toBe(true);
    });

    test('对话可概述指定专题并在追问中列出真实文档目录', async ({ page }) => {
        test.setTimeout(90_000);
        test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离 PostgreSQL 测试库');
        const login = await page.request.post('/api/auth/login', { data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' } });
        expect(login.ok()).toBeTruthy();
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const modelName = `知识库对话 ${Date.now()}`;
        expect((await page.request.post('/api/models', { headers: { 'x-csrf-token': csrf }, data: { name: modelName, url: process.env.E2E_MODEL_URL, model_name: 'e2e-knowledge-chat' } })).ok()).toBeTruthy();
        const model = ((await (await page.request.get('/api/models?limit=100')).json()).data || []).find(item => item.name === modelName);
        expect(model).toBeTruthy();
        expect((await page.request.put('/api/settings/default-model', { headers: { 'x-csrf-token': csrf }, data: { default_model_id: model.id } })).ok()).toBeTruthy();
        await ensureBrowserSession(page);
        const currentCsrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const created = await page.request.post('/api/rag/collections', { headers: { 'x-csrf-token': currentCsrf }, data: { name: '法律' } });
        expect(created.ok()).toBeTruthy();
        const collectionId = (await created.json()).collection.id;
        const headers = { 'x-csrf-token': currentCsrf };
        const upload = await page.request.post('/api/rag/upload', { headers, multipart: {
            collectionId: String(collectionId), file: { name: '刑法测试.md', mimeType: 'text/markdown',
                buffer: Buffer.from('E2E_KNOWLEDGE_刑事案件：刑事案件应依照法律规定办理。') }
        } });
        expect(upload.ok()).toBeTruthy();
        const docId = Number((await upload.json()).docId);
        await expect.poll(async () => {
            const detail = await (await page.request.get(`/api/rag/docs/${docId}`)).json();
            return ['ready', 'lexical_ready'].includes(detail.doc?.status);
        }).toBe(true);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('chat'));
        await expect(page.locator('#model-selector')).toHaveValue(String(model.id));
        await page.locator('#user-input').fill('@法律 文档内有哪些内容');
        const firstResponse = page.waitForResponse(response => response.url().endsWith('/api/chat') && response.request().method() === 'POST')
            .then(response => response.text());
        await page.locator('#send-btn').click();
        const firstStream = await firstResponse;
        expect(firstStream).toContain('"status":"hit"');
        expect(firstStream).toContain('刑事案件应依照法律规定办理');
        expect(firstStream).toContain('不能代表文档或专题的全部内容');
        await expect(page.locator('#send-btn')).toBeVisible();
        await page.locator('#user-input').fill('这个知识库专题有哪些文档，文档的名称是什么？');
        await page.locator('#send-btn').click();
        const answer = page.locator('#message-container .message.assistant').last();
        await expect(answer).toContainText('刑法测试.md');
        const sessionId = await page.evaluate(() => window.Pivot.legacy.getStoredActiveChatSession());
        await expect.poll(async () => {
            const response = await page.request.get(`/api/sessions/${encodeURIComponent(sessionId)}`);
            const { messages } = await response.json();
            return messages?.filter(message => message.role === 'assistant').at(-1)?.content || '';
        }).toContain('刑法测试.md');
        const otherDoc = await page.request.post('/api/rag/upload', { headers, multipart: {
            collectionId: String(collectionId), file: { name: '其他专题材料.md', mimeType: 'text/markdown', buffer: Buffer.from('本轮没有勾选这份文件。') }
        } });
        expect(otherDoc.ok()).toBeTruthy();
        const requestCatalog = routeOverrides => page.request.post('/api/chat', { headers, data: {
            sessionId, modelId: model.id, content: '知识库有哪些文档，列出文档名称。', routeOverrides
        } });
        const selected = await (await requestCatalog({ docIds: [docId], forceRag: true })).text();
        expect(selected).toContain('刑法测试.md');
        expect(selected).not.toContain('其他专题材料.md');
        const invalid = await (await requestCatalog({ docIds: [docId, '失效编号'], forceRag: true })).text();
        expect(invalid).toContain('KNOWLEDGE_SCOPE_DENIED');
        expect(invalid).not.toContain('刑法测试.md');
        const emptyCollection = await page.request.post('/api/rag/collections', { headers: { 'x-csrf-token': currentCsrf }, data: { name: '空专题' } });
        expect(emptyCollection.ok()).toBeTruthy();
        await expect(page.locator('#send-btn')).toBeVisible();
        await page.locator('#user-input').fill('@空专题 规定是什么？');
        await page.locator('#send-btn').click();
        await expect(answer).toContainText('知识库中未找到足够依据');
        await expect(answer).not.toContainText('真实 E2E 流式回答');
    });

    test('knowledge upload queue accepts a selected file and sends it through the guarded upload route', async ({ page }) => {
        const login = await page.request.post('/api/auth/login', {
            data: { username: 'admin', password: process.env.DEFAULT_ADMIN_PASSWORD || 'E2eAdmin123' }
        });
        expect(login.ok()).toBeTruthy();
        await ensureBrowserSession(page);
        await page.evaluate(async () => window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench());
        await expect(page.locator('#knowledge-workbench-modal')).toBeVisible({ timeout: 15_000 });
        await page.locator('#rag-upload-btn').click();
        const uploadDialog = page.getByRole('dialog', { name: '上传文档' });
        await expect(uploadDialog).toBeVisible();
        await expect(uploadDialog).toHaveAccessibleDescription(/选择或拖拽文件.*自动索引文档内容/);
        const instructions = uploadDialog.locator('#knowledge-upload-instructions');
        const sharedText = page.locator('#input-prompt-message');
        for (const property of ['font-family', 'font-size', 'line-height', 'color']) {
            const expected = await sharedText.evaluate((element, name) => window.getComputedStyle(element).getPropertyValue(name), property);
            await expect(instructions).toHaveCSS(property, expected);
        }
        const desktopViewport = page.viewportSize();
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(instructions).toBeVisible();
        const mobileInstructions = await instructions.evaluate(element => ({
            width: element.clientWidth,
            scrollWidth: element.scrollWidth,
            height: element.clientHeight,
            lineHeight: parseFloat(window.getComputedStyle(element).lineHeight)
        }));
        expect(mobileInstructions.scrollWidth).toBeLessThanOrEqual(mobileInstructions.width + 1);
        expect(mobileInstructions.height).toBeGreaterThan(mobileInstructions.lineHeight);
        await page.setViewportSize(desktopViewport);
        await page.locator('#rag-upload-input').setInputFiles({
            name: 'e2e-knowledge.md',
            mimeType: 'text/markdown',
            buffer: Buffer.from('# E2E 知识库\n\n用于验证上传队列。', 'utf8')
        });
        await expect(page.locator('#knowledge-upload-list')).toContainText('e2e-knowledge.md');
        await expect(page.locator('#knowledge-upload-submit-btn')).toBeEnabled();
        const uploadResponsePromise = page.waitForResponse(response => response.url().includes('/api/rag/upload') && response.request().method() === 'POST');
        await page.locator('#knowledge-upload-submit-btn').click();
        const uploadResponse = await uploadResponsePromise;
        expect(uploadResponse.ok()).toBeTruthy();
        const uploadBody = await uploadResponse.json();
        expect(Number(uploadBody.docId)).toBeGreaterThan(0);
        await expect(page.locator('#knowledge-upload-modal')).toBeHidden();
    });

    test('真实 PDF 引用高亮可访问且跨用户被拒绝', async ({ page, browser }) => {
        test.setTimeout(90_000);
        test.skip(process.env.PIVOT_E2E_ISOLATED !== 'true', '需要隔离 PostgreSQL 测试库');
        await ensureBrowserSession(page);
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const pdf = await require('pdf-lib').PDFDocument.create();
        pdf.addPage([320, 240]).drawText('The policy applies to all staff.', { x: 30, y: 180, size: 16 });
        const upload = await page.request.post('/api/rag/upload', { headers: { 'x-csrf-token': csrf }, multipart: { file: { name: 'citation.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) } } });
        expect(upload.ok()).toBeTruthy();
        const docId = (await upload.json()).docId;
        let chunkId;
        await expect.poll(async () => {
            const response = await page.request.get(`/api/rag/docs/${docId}`);
            if (!response.ok()) return false;
            const result = await response.json();
            chunkId = result.chunks?.[0]?.id;
            return Boolean(chunkId);
        }, { timeout: 30_000 }).toBe(true);
        let citationKey;
        await expect.poll(async () => {
            const response = await page.request.get(`/api/knowledge/citations/by-chunk/${chunkId}`);
            if (!response.ok()) return false;
            citationKey = (await response.json()).citation?.citationKey;
            return Boolean(citationKey);
        }, { timeout: 20_000 }).toBe(true);
        const highlighted = await page.request.get(`/api/knowledge/citations/${encodeURIComponent(citationKey)}/highlight`);
        expect(highlighted.ok()).toBeTruthy();
        expect(highlighted.headers()['content-type']).toContain('image/png');
        await page.evaluate(() => { void window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.(); });
        await page.locator('#knowledge-tools-summary').click();
        await page.locator('#knowledge-product-open').click();
        await page.evaluate(key => {
            window.Pivot.legacy.showConfirm = async () => true;
            window.open = url => { window.__knowledgeHighlightOpened = String(url); return null; };
            const button = document.createElement('button');
            button.dataset.knowledgeCitation = key;
            button.textContent = '测试引用高亮';
            document.getElementById('knowledge-product-panel-search').appendChild(button);
        }, citationKey);
        await page.getByRole('button', { name: '测试引用高亮' }).click();
        await expect.poll(() => page.evaluate(() => window.__knowledgeHighlightOpened)).toMatch(/^blob:/);
        const userName = `highlight_${Date.now()}`;
        const created = await page.request.post('/api/admin/users', { headers: { 'x-csrf-token': csrf }, data: { username: userName, password: 'HighlightTest123!', nickname: '隔离测试', unit: 'QA', role: 'user' } });
        expect(created.ok()).toBeTruthy();
        const other = await browser.newContext();
        try {
            expect((await other.request.post(`${process.env.PIVOT_E2E_BASE_URL}/api/auth/login`, { data: { username: userName, password: 'HighlightTest123!' } })).ok()).toBeTruthy();
            const denied = await other.request.get(`${process.env.PIVOT_E2E_BASE_URL}/api/knowledge/citations/${encodeURIComponent(citationKey)}/highlight`);
            expect(denied.status()).toBe(404);
        } finally { await other.close(); }
    });

    test('数据分析侧边菜单保持等宽左对齐的导航布局', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.());
        await expect(page.locator('#apps-workbench-modal')).toBeVisible({ timeout: 15_000 });
        await page.evaluate(async () => {
            await window.Pivot.loadScriptOnce('/chat/apps-workbench-data-analysis.js');
            await window.Pivot.legacy.showDataAnalysisApp({ tab: 'overview' });
        });
        await expect(page.locator('#data-analysis-view')).toBeVisible({ timeout: 15_000 });
        await expectDataAnalysisSidebarNavigationLayout(page);
        for (const [tab, title] of [
            ['governance', '字段治理'],
            ['assets', '分析资产'],
            ['dashboards', '仪表盘']
        ]) {
            await page.locator(`[data-data-analysis-tab="${tab}"]`).click();
            await expect(page.locator('#data-analysis-title')).toHaveText(title);
        }
    });

    test('数据分析完成上传、非破坏性清洗、图表、字段治理、计算字段、保存视图和仪表盘刷新闭环', async ({ page }) => {
        test.setTimeout(90_000);
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.());
        await expect(page.locator('#apps-workbench-modal')).toBeVisible({ timeout: 15_000 });
        await page.evaluate(async () => {
            window.Pivot.legacy.showConfirm = async () => true;
            await window.Pivot.loadScriptOnce('/chat/apps-workbench-data-analysis.js');
            await window.Pivot.legacy.showDataAnalysisApp({ tab: 'overview' });
        });
        await expect(page.locator('#data-analysis-view')).toBeVisible({ timeout: 15_000 });
        await expectDataAnalysisSidebarNavigationLayout(page);
        const initialDatasetCount = await page.locator('#data-analysis-dataset-table-body .data-analysis-dataset-name').count();
        await page.locator('#data-analysis-file').setInputFiles({
            name: 'e2e-sales.csv',
            mimeType: 'text/csv',
            buffer: Buffer.from('区域,销售额,客户密钥\n华东,100,S-001\n华南,200,S-002\n华东,100,S-001\n', 'utf8')
        });
        await expect(page.locator('#data-analysis-dataset-table-body')).toContainText('e2e-sales', { timeout: 15_000 });
        await page.locator('[data-data-analysis-tab="cleaning"]').click();
        await expect(page.locator('#data-analysis-cleaning-panel')).toBeVisible();
        await page.locator('#data-cleaning-add-rule').click();
        await page.locator('#data-cleaning-apply').click();
        await expect(page.locator('#data-analysis-overview-panel')).toBeVisible({ timeout: 15_000 });
        const expectedCount = Math.min(10, initialDatasetCount + 2);
        await expect(page.locator('#data-analysis-dataset-table-body .data-analysis-dataset-name')).toHaveCount(expectedCount, { timeout: 15_000 });
        await expect(page.locator('#data-analysis-dataset-table-body')).toContainText('e2e-sales', { timeout: 15_000 });

        await page.locator('[data-data-analysis-tab="chart"]').click();
        await page.locator('#data-analysis-chart-x').selectOption('c_1');
        await page.locator('#data-analysis-chart-y').selectOption('c_2');
        await page.locator('#data-analysis-build-chart').click();
        await expect(page.locator('#data-analysis-chart-result')).toContainText(/区域|销售额/, { timeout: 15_000 });

        await page.locator('[data-data-analysis-tab="governance"]').click();
        await page.locator('#data-analysis-governance-dataset').selectOption({ index: 1 });
        await expect(page.locator('#data-analysis-field-governance')).toContainText('区域', { timeout: 15_000 });
        const amountRow = page.locator('[data-analysis-governance-field="c_2"]');
        await amountRow.locator('[data-governance-input="displayName"]').fill('已确认销售额');
        await amountRow.locator('[data-governance-input="isMetric"]').check();
        const fieldsSaved = page.waitForResponse(response => response.url().endsWith('/fields') && response.request().method() === 'PUT');
        const saveGovernance = page.locator('#data-analysis-governance-save');
        await saveGovernance.click();
        const savedFields = await fieldsSaved;
        expect(savedFields.ok(), await savedFields.text()).toBeTruthy();
        await expect(saveGovernance).toBeEnabled();
        await page.locator('#data-analysis-open-calc-modal').click();
        await page.locator('#data-analysis-calc-name').fill('含税销售额');
        await page.locator('#data-analysis-calc-expression').fill('{{c_2}} * 1.13');
        const calculation = page.waitForResponse(response => response.url().endsWith('/calculated-fields/preview') && response.request().method() === 'POST');
        await page.locator('#data-analysis-calc-preview').click();
        const preview = await calculation;
        expect(preview.ok(), await preview.text()).toBeTruthy();
        await expect(page.locator('#data-analysis-calc-preview-result')).toContainText('calculated_value', { timeout: 15_000 });
        await page.locator('#data-analysis-calc-modal [data-analysis-modal-close="data-analysis-calc-modal"]').first().click();
        await expect(page.locator('#data-analysis-calc-modal')).toBeHidden();

        await page.locator('#data-analysis-open-scale-modal').click();
        await expect(page.locator('#data-analysis-scalability-panel')).toBeVisible({ timeout: 15_000 });
        if (!await page.locator('#data-analysis-scale-dataset').inputValue()) {
            await page.locator('#data-analysis-scale-dataset').selectOption({ index: 1 });
        }
        await page.locator('#data-analysis-scale-partition-field').selectOption('c_1');
        const partitionResponse = page.waitForResponse(response => response.url().endsWith('/partitions') && response.request().method() === 'POST');
        await page.locator('#data-analysis-scale-partition').click();
        await expect((await partitionResponse).status()).toBe(201);
        await expect(page.locator('#data-analysis-scale-assets')).toContainText('分区', { timeout: 15_000 });
        await page.locator('#data-analysis-scale-materialization-name').fill('区域销售额物化');
        await page.locator('#data-analysis-scale-materialization-group').selectOption('c_1');
        await page.locator('#data-analysis-scale-materialization-field').selectOption('c_2');
        const materializationResponse = page.waitForResponse(response => response.url().endsWith('/materializations') && response.request().method() === 'POST');
        await page.locator('#data-analysis-scale-materialization-save').click();
        await expect((await materializationResponse).status()).toBe(201);
        await expect(page.locator('#data-analysis-scale-assets')).toContainText('区域销售额物化', { timeout: 15_000 });
        await page.locator('#data-analysis-scalability-modal [data-analysis-modal-close="data-analysis-scalability-modal"]').first().click();
        await expect(page.locator('#data-analysis-scalability-modal')).toBeHidden();

        await page.locator('[data-data-analysis-tab="assets"]').click();
        await page.locator('#data-analysis-assets-dataset').selectOption({ index: 1 });
        await page.locator('#data-analysis-open-save-view-modal').click();
        await page.locator('#data-analysis-view-name').fill('区域销售额图表');
        await page.locator('#data-analysis-view-type').selectOption('chart');
        const saveViewResponse = page.waitForResponse(response => response.url().includes('/api/apps/data-analysis/datasets/') && response.url().endsWith('/views') && response.request().method() === 'POST');
        await page.locator('#data-analysis-save-view').click();
        await expect((await saveViewResponse).status()).toBe(201);
        await expect(page.locator('#data-analysis-saved-views')).toContainText('区域销售额图表', { timeout: 15_000 });

        await page.locator('[data-data-analysis-tab="dashboards"]').click();
        await page.locator('#data-analysis-open-create-dashboard-modal').click();
        await page.locator('#data-analysis-dashboard-name').fill('销售看板');
        await page.locator('#data-analysis-dashboard-create').click();
        await expect(page.locator('#data-analysis-dashboard-title')).toContainText('销售看板', { timeout: 15_000 });
        await page.locator('#data-analysis-open-add-view-modal').click();
        const savedViewId = await page.locator('#data-analysis-dashboard-view-select option').filter({ hasText: '区域销售额图表' }).first().getAttribute('value');
        await page.locator('#data-analysis-dashboard-view-select').selectOption(String(savedViewId));
        await page.locator('#data-analysis-dashboard-add-view').click();
        await expect(page.locator('#data-analysis-dashboard-items')).toContainText('区域销售额图表', { timeout: 15_000 });
        await page.locator('#data-analysis-dashboard-refresh').click();
        await expect(page.locator('#data-analysis-dashboard-snapshot')).toContainText(/最近刷新|本次运行成功/, { timeout: 15_000 });

        await page.locator('[data-data-analysis-tab="query"]').click();
        await page.locator('#data-analysis-query-mode-sql').click();
        await page.locator('#data-analysis-query-sql').fill('SELECT COUNT(*) AS total FROM data');
        await page.locator('#data-analysis-run-query-async').click();
        await expect(page.locator('#data-analysis-async-query-jobs')).toContainText('后台查询', { timeout: 15_000 });
    });

    test('数据分析在浏览器中导入 XLSX 和 SQLite，并保留表格字段与记录计数', async ({ page }) => {
        test.setTimeout(180_000);
        const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-analysis-e2e-import-'));
        const workbookPath = path.join(fixtureDir, 'e2e-orders.xlsx');
        const sqlitePath = path.join(fixtureDir, 'e2e-inventory.sqlite');
        try {
            const workbook = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
                ['订单号', '金额'],
                ['SO-001', 120],
                ['SO-002', 260]
            ]), '订单');
            XLSX.writeFile(workbook, workbookPath);
            const sqlite = new Sqlite(sqlitePath);
            sqlite.exec('CREATE TABLE inventory (sku TEXT NOT NULL, stock INTEGER NOT NULL); INSERT INTO inventory VALUES (\'SKU-01\', 8), (\'SKU-02\', 13);');
            sqlite.close();

            await ensureBrowserSession(page);
            await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.());
            await expect(page.locator('#apps-workbench-modal')).toBeVisible({ timeout: 15_000 });
            await page.evaluate(async () => {
                await window.Pivot.loadScriptOnce('/chat/apps-workbench-data-analysis.js');
                await window.Pivot.legacy.showDataAnalysisApp({ tab: 'overview' });
            });
            await expect(page.locator('#data-analysis-view')).toBeVisible({ timeout: 15_000 });

            const workbookUpload = page.waitForResponse(response => response.url().endsWith('/api/apps/data-analysis/datasets') && response.request().method() === 'POST');
            await page.locator('#data-analysis-file').setInputFiles({ name: 'e2e-orders.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: await fs.promises.readFile(workbookPath) });
            expect((await workbookUpload).ok()).toBeTruthy();
            await expect(page.locator('#data-analysis-dataset-table-body')).toContainText('e2e-orders', { timeout: 15_000 });
            await expect(page.locator('#data-analysis-dataset-table-body')).toContainText('2 行');

            const sqliteUpload = page.waitForResponse(response => response.url().endsWith('/api/apps/data-analysis/datasets') && response.request().method() === 'POST');
            await page.locator('#data-analysis-file').setInputFiles({ name: 'e2e-inventory.sqlite', mimeType: 'application/vnd.sqlite3', buffer: await fs.promises.readFile(sqlitePath) });
            const sqliteUploadResponse = await sqliteUpload;
            expect(sqliteUploadResponse.ok(), await sqliteUploadResponse.text()).toBeTruthy();
            await expect(page.locator('#data-analysis-dataset-table-body')).toContainText('e2e-inventory', { timeout: 15_000 });
            await expect(page.locator('#data-analysis-dataset-table-body')).toContainText('2 行');
        } finally {
            expect(path.dirname(fixtureDir)).toBe(path.resolve(os.tmpdir()));
            expect(path.basename(fixtureDir)).toMatch(/^pivot-analysis-e2e-import-/);
            await fs.promises.rm(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    });

    test('数据分析全量语义任务可启动、取消、重试并在刷新后恢复历史记录', async ({ page }) => {
        await ensureBrowserSession(page);
        const csrf = (await page.context().cookies()).find(cookie => cookie.name === 'pivot_csrf_token')?.value;
        const modelName = `E2E semantic model ${Date.now()}`;
        const createdModel = await page.request.post('/api/models', {
            headers: { 'x-csrf-token': csrf },
            data: { name: modelName, url: process.env.E2E_MODEL_URL, model_name: 'e2e-semantic-model' }
        });
        expect(createdModel.ok()).toBeTruthy();
        const models = await page.request.get('/api/models?limit=100');
        const model = (await models.json()).data.find(item => item.name === modelName);
        expect(model).toBeTruthy();
        const defaultModel = await page.request.put('/api/settings/default-model', {
            headers: { 'x-csrf-token': csrf },
            data: { default_model_id: model.id }
        });
        expect(defaultModel.ok()).toBeTruthy();

        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.());
        await expect(page.locator('#apps-workbench-modal')).toBeVisible({ timeout: 15_000 });
        await page.evaluate(async () => {
            window.Pivot.legacy.showConfirm = async () => true;
            await window.Pivot.loadScriptOnce('/chat/apps-workbench-data-analysis.js');
            await window.Pivot.legacy.showDataAnalysisApp({ tab: 'overview' });
        });
        await expect(page.locator('#data-analysis-view')).toBeVisible({ timeout: 15_000 });
        await expect(page.locator('#data-analysis-file')).toHaveCount(1, { timeout: 15_000 });
        const upload = page.waitForResponse(response => response.url().endsWith('/api/apps/data-analysis/datasets') && response.request().method() === 'POST');
        await page.locator('#data-analysis-file').setInputFiles({
            name: 'e2e-semantic.csv',
            mimeType: 'text/csv',
            buffer: Buffer.from('编号,反馈\n1,物流速度需要改进\n2,客服响应及时\n', 'utf8')
        });
        expect((await upload).ok()).toBeTruthy();
        await expect(page.locator('#data-analysis-dataset-table-body')).toContainText('e2e-semantic', { timeout: 15_000 });

        await page.locator('[data-data-analysis-tab="ai"]').click();
        await page.locator('[data-ai-subtab="semantic"]').click();
        await expect(page.locator('#data-analysis-ai-subpanel-semantic')).toBeVisible();
        await page.locator('#data-analysis-semantic-field').selectOption('c_2');
        await page.locator('#data-analysis-semantic-instruction').fill('E2E_SEMANTIC_DELAY：提取反馈主题');
        const createJob = page.waitForResponse(response => response.url().includes('/semantic-analysis') && response.request().method() === 'POST');
        await page.locator('#data-analysis-semantic-run').click();
        expect((await createJob).status()).toBe(202);
        await expect(page.locator('#data-analysis-semantic-cancel')).toBeVisible({ timeout: 15_000 });

        const cancelJob = page.waitForResponse(response => response.url().includes('/semantic-analysis/jobs/') && response.url().endsWith('/cancel') && response.request().method() === 'POST');
        await page.locator('#data-analysis-semantic-cancel').click();
        expect((await cancelJob).ok()).toBeTruthy();
        await expect(page.locator('#data-analysis-semantic-status')).toContainText('已取消');
        await expect(page.locator('#data-analysis-semantic-retry')).toBeVisible();

        const retryJob = page.waitForResponse(response => response.url().includes('/semantic-analysis/jobs/') && response.url().endsWith('/retry') && response.request().method() === 'POST');
        await page.locator('#data-analysis-semantic-retry').click();
        expect((await retryJob).status()).toBe(202);
        await expect(page.locator('#data-analysis-semantic-job option:not([value=""])')).toHaveCount(1);
        const jobId = await page.locator('#data-analysis-semantic-job').inputValue();
        expect(jobId).not.toBe('');
        const datasetId = await page.evaluate(() => window.Pivot.legacy.PivotDataAnalysis.state.activeId);
        expect(datasetId).not.toBe('');

        await page.reload({ waitUntil: 'domcontentloaded' });
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.());
        await expect(page.locator('#apps-workbench-modal')).toBeVisible({ timeout: 15_000 });
        await page.evaluate(async restoredDatasetId => {
            window.Pivot.legacy.showConfirm = async () => true;
            await window.Pivot.loadScriptOnce('/chat/apps-workbench-data-analysis.js');
            await window.Pivot.legacy.showDataAnalysisApp({ tab: 'ai', datasetId: restoredDatasetId });
        }, datasetId);
        await expect(page.locator('#data-analysis-view')).toBeVisible({ timeout: 15_000 });
        await page.locator('[data-ai-subtab="semantic"]').click();
        await expect(page.locator('#data-analysis-semantic-job')).toHaveValue(jobId, { timeout: 15_000 });
    });

    test('数据分析对非法查询和网络中断提供中文可操作提示', async ({ page }) => {
        await ensureBrowserSession(page);
        await page.evaluate(() => window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench?.());
        await expect(page.locator('#apps-workbench-modal')).toBeVisible({ timeout: 15_000 });
        await page.evaluate(async () => {
            window.Pivot.legacy.showConfirm = async () => true;
            await window.Pivot.loadScriptOnce('/chat/apps-workbench-data-analysis.js');
            await window.Pivot.legacy.showDataAnalysisApp({ tab: 'overview' });
        });
        const upload = page.waitForResponse(response => response.url().endsWith('/api/apps/data-analysis/datasets') && response.request().method() === 'POST');
        await page.locator('#data-analysis-file').setInputFiles({ name: 'e2e-query-errors.csv', mimeType: 'text/csv', buffer: Buffer.from('地区,金额\n华东,100\n', 'utf8') });
        expect((await upload).ok()).toBeTruthy();
        await page.locator('[data-data-analysis-tab="query"]').click();
        await page.locator('#data-analysis-query-mode-sql').click();
        await page.locator('#data-analysis-query-sql').fill('SELECT * FROM data; DROP TABLE data');
        const rejected = page.waitForResponse(response => response.url().includes('/query') && response.request().method() === 'POST');
        await page.locator('#data-analysis-run-query').click();
        expect((await rejected).status()).toBe(400);
        await expect(page.locator('#toast-container')).toContainText(/单条查询|不允许/, { timeout: 10_000 });

        await page.route('**/api/apps/data-analysis/datasets/*/query', route => route.abort('failed'));
        await page.locator('#data-analysis-query-sql').fill('SELECT * FROM data');
        await page.locator('#data-analysis-run-query').click();
        await expect(page.locator('#toast-container')).toContainText('网络连接中断，请检查网络后重试。', { timeout: 10_000 });
    });
});
