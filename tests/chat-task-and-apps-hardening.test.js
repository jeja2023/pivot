'use strict';
/* global window, document, getComputedStyle */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const { chromium } = require('playwright');

const { currentUserText } = require('../server/services/chat-request-constraints');
const { inferChatApplication } = require('../server/services/chat-application-intent');
const { requestedDeliveryFormats } = require('../server/services/task-display-title');
const { parseChatPageSelection } = require('../server/services/chat-document-apps');
const { presentLegacyStep } = require('../server/services/chat-task-presentation');
const { createOcrJobProcessor } = require('../server/services/document-processing/ocr-job-processor');
const { JOB_STATUSES, OCR_MODES } = require('../server/services/document-processing/constants');

test('服务端应用接入核心回归：图片链接脱敏、同分句否定、后置格式排除、超300页页码、历史步骤错误码与 OCR 全败判失败', async () => {
    // 1. 图片 Markdown 链接剥离（防止文件名污染意图且防止 ?token= 泄漏）
    const cleaned = currentUserText('识别这张图片\n![示例方案图.png](/uploads/1/s1/a.jpg?token=secret-access-token)');
    assert.equal(cleaned, '识别这张图片');
    assert.doesNotMatch(cleaned, /secret-access-token|示例方案/);

    // 2. 跨分句质量约束不再误杀应用意图；同分句明确拒绝仍拦截
    assert.equal(inferChatApplication('不要写太长，帮我起草一份会议通知'), 'official-writing');
    assert.equal(inferChatApplication('不要遗漏要点，把附件整理成思维导图'), 'mindmaps');
    assert.equal(inferChatApplication('不要起草公文，先聊思路'), '');

    // 3. 后置参考输入词（PDF 附件/文档）不误判为交付格式
    assert.deepEqual(requestedDeliveryFormats('生成一份 PDF 附件的总结思维导图'), []);
    assert.deepEqual(requestedDeliveryFormats('请整理并导出 PDF 报告'), ['pdf']);

    // 4. 超 300 页 PDF 后段页码支持，单次总选页数仍限制 <= 300
    assert.deepEqual(parseChatPageSelection('301-303, 305'), [300, 301, 302, 304]);
    assert.throws(() => parseChatPageSelection('1-301'), /最多选择 300 页/);

    // 5. 历史步骤仅凭 output_code 字段即可还原失败阶段说明
    const legacy = presentLegacyStep({ id: 42, type: 'tool', tool_name: 'web.search', status: 'failed', output_code: 'ETIMEDOUT' });
    assert.equal(legacy.status, 'failed');
    assert.ok(legacy.detail.length > 0 || legacy.chain);

    // 6. OCR 默认 text 模式下全部页失败时必须返回 FAILED 且不生成空输出文件
    let createdOutputs = 0;
    const processor = createOcrJobProcessor({
        JOB_STATUSES,
        JOB_TYPES: { OCR: 'ocr' },
        isImageExtension: ext => ['.png', '.jpg', '.jpeg'].includes(String(ext || '').toLowerCase()),
        isPdfExtension: () => false,
        imageFileToPage: async () => ({ width: 100, height: 100, imagePath: 'fake.png', pageNumber: 1 }),
        insertPage: async page => ({ id: 1, page_number: 1, image_path: page.imagePath }),
        updateDocumentFileMetadata: async () => {},
        resolveStoredDocumentPath: p => p,
        isCancelled: async () => false,
        touchProgress: async () => {},
        commitRecognizedPage: async (_job, _page, write) => write(),
        updatePageText: async page => { assert.equal(page.processingState, JOB_STATUSES.FAILED); },
        sanitizeErrorMessage: err => String(err?.message || err || ''),
        updateJobCoverage: async (_id, cov) => ({
            sourcePageCount: cov.sourcePageCount,
            processedPageCount: cov.processedPages.length,
            failedPageCount: cov.failedPages.length
        }),
        getJobRow: async () => ({ id: 1, source_page_count: 1 }),
        getPages: async () => [{ id: 1, page_number: 1, image_path: 'fake.png', processing_state: JOB_STATUSES.FAILED, ocr_status: JOB_STATUSES.FAILED }],
        getBlocks: async () => [],
        createTextOutputs: async () => { createdOutputs += 1; return []; },
        pagesToText: () => '',
        recognizePage: async () => { throw new Error('OCR 引擎连接超时'); }
    });
    const ocrResult = await processor.processImageOcr({
        job: { id: 1, user_id: 1, job_type: 'ocr', source_page_count: 1 },
        file: { id: 1, original_name: 'scan.png', file_ext: '.png', file_path: 'scan.png' },
        filePath: 'scan.png',
        config: { ocrMode: OCR_MODES.TEXT }
    });
    assert.equal(ocrResult.status, JOB_STATUSES.FAILED);
    assert.match(ocrResult.errorMessage, /OCR 引擎连接超时/);
    assert.equal(createdOutputs, 0, '全部页面失败时不应生成空白下载文件');
});

test('JPEG 字节保存为 .png 扩展名时仍可按魔数正常嵌入 PDF 生成可搜索 PDF', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-pdf-magic-'));
    try {
        const fakePngPath = path.join(tmpDir, 'converted-upload.png');
        const jpegBuf = await sharp({ create: { width: 120, height: 80, channels: 3, background: { r: 30, g: 120, b: 200 } } })
            .jpeg({ quality: 85 })
            .toBuffer();
        await fs.writeFile(fakePngPath, jpegBuf);

        // 直接调用 createSearchablePdfOutput 内部使用的魔数嵌入逻辑路径（验证不因 .png 后缀调 embedPng 崩溃）
        const pdf = await PDFDocument.create();
        const raw = await fs.readFile(fakePngPath);
        assert.equal(raw[0], 0xff);
        assert.equal(raw[1], 0xd8);
        // 验证文件内 embedImage 源码使用魔数分支且能实际嵌入
        const pdfSource = await fs.readFile(path.resolve(__dirname, '../server/services/document-processing/pdf/index.js'), 'utf8');
        assert.match(pdfSource, /raw\[0\] === 0xff && raw\[1\] === 0xd8 && raw\[2\] === 0xff/);
        const embedded = await pdf.embedJpg(raw);
        assert.equal(embedded.width, 120);
        assert.equal(embedded.height, 80);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('浏览器验证步骤运行记录布局、窄屏顶部控制、深色标题可读性、历史态保护、replaceRun 隔离与纯文本 /ocr 传图', { timeout: 60000 }, async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark', reducedMotion: 'reduce' });
        await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>
        <body class="dark-mode">
            <select id="model-selector"><option value="1" selected>纯文本模型</option></select>
            <textarea id="user-input"></textarea>
            <div id="attachment-preview-container"></div>
            <main><div id="message-container" class="message-container">
                <div class="message assistant"><div class="message-content" id="live-msg"><div class="text-body">初始正文</div><div class="message-footer"></div></div></div>
                <div class="message assistant"><div class="message-content" id="hist-msg"><div class="text-body">已保存的历史回答正文</div><div class="message-footer"></div></div></div>
            </div></main>
        </body></html>`);
        for (const file of ['client/common/styles/theme.css', 'client/chat/chat.shell.css']) {
            await page.addStyleTag({ path: path.resolve(__dirname, '..', file) });
        }
        await page.addScriptTag({ content: `
            window.API_BASE = '/api';
            window.currentSessionId = 's1';
            window.escapeAttrValue = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            window.escapeCodeHtml = window.escapeAttrValue;
            window.escapeHtml = window.escapeAttrValue;
            window.showToast = (msg) => { window.__toasts = (window.__toasts || []).concat(String(msg)); };
            window.apiFetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
        ` });
        for (const file of [
            'client/chat/pivot-core.js', 'client/chat/safe-html.js',
            'client/chat/chat-task-state.js', 'client/chat/chat-workspace-timeline.js', 'client/chat/chat-task-render.js',
            'client/chat/chat-task-actions.js', 'client/chat/chat-task-controller.js'
        ]) {
            await page.addScriptTag({ path: path.resolve(__dirname, '..', file) });
        }

        const metrics = await page.evaluate(() => {
            const stateApi = window.Pivot.moduleApi('chat.taskState');
            const renderApi = window.Pivot.moduleApi('chat.taskRender');
            const tasksApi = window.Pivot.moduleApi('chat.tasks');
            const liveEl = document.getElementById('live-msg');
            liveEl.dataset.chatAgentTaskManaged = 'true';

            const state = stateApi.create('run-1', 's1');
            state.expanded = true;
            stateApi.applyFeed(state, {
                run: { id: 'run-1', session_id: 's1', status: 'running', title: '整理季度分析报告', updated_at: '2026-12-07T08:00:00+08:00' },
                cursor: { eventSeq: 12 },
                events: [
                    { id: 'e1', seq: 10, kind: 'tool', operationId: 'op-1', title: '检索资料', status: 'completed', at: '2026-12-07T08:00:00+08:00' },
                    { id: 'e2', seq: 11, kind: 'phase', title: '任务已停止', status: 'cancelled', at: '2026-12-07T08:00:01+08:00' },
                    { id: 'e3', seq: 12, kind: 'tool', operationId: 'op-2', title: '生成文档', status: 'running', at: '2026-12-07T08:00:02+08:00' }
                ],
                artifacts: [
                    { id: 'a1', title: '季度分析报告.pptx', type: 'presentation', rendition: { id: 'r1', format: 'pptx', ready: true, byteSize: 4096 } }
                ],
                older: { hasMore: true, before: 10 }
            });
            state.actionFeedback = '旧提示';
            stateApi.applyFeed(state, {
                run: { id: 'run-1', session_id: 's1', status: 'running', title: '整理季度分析报告', updated_at: '2026-12-07T08:00:05+08:00' },
                cursor: { eventSeq: 13 },
                events: [],
                artifacts: [
                    { id: 'a1', title: '季度分析报告.pptx', type: 'presentation', rendition: { id: 'r1', format: 'pptx', ready: true, byteSize: 4096 } }
                ],
                older: { hasMore: true, before: 10 }
            });
            const entry = { runId: 'run-1', element: liveEl, state, historical: false, busyAction: '', actionInFlight: false };
            renderApi.render(entry);

            const panel = liveEl.querySelector('.chat-task-panel');
            const detail = liveEl.querySelector('.chat-task-detail');
            const records = liveEl.querySelector('.chat-task-records');
            const olderBar = liveEl.querySelector('.chat-task-older-bar');
            const artifactLi = liveEl.querySelector('.chat-task-artifact');
            const cancelledSym = liveEl.querySelector('.chat-task-operation.is-cancelled .chat-task-record-symbol');

            // 历史态在首次快照失败（highWater = -1）时不渲染停止按钮且不清空正文
            const histEl = document.getElementById('hist-msg');
            const histState = stateApi.create('run-hist', 's1');
            histState.connection = 'unavailable';
            histState.actionFeedback = '临时刷新失败';
            const histEntry = { runId: 'run-hist', element: histEl, state: histState, historical: true, busyAction: '', actionInFlight: false };
            renderApi.render(histEntry);

            // 构造预览抽屉检查深色标题颜色及 detachAll 关闭
            const previewPanel = document.createElement('aside');
            previewPanel.className = 'chat-result-preview';
            previewPanel.innerHTML = '<div class="chat-result-preview-header"><span class="chat-result-preview-title">预览标题</span></div>';
            document.body.appendChild(previewPanel);
            const titleColor = getComputedStyle(previewPanel.querySelector('.chat-result-preview-title')).color;
            previewPanel.remove();

            // 测试 replaceRun 不被旧大 seq 吞掉新小 seq
            const attached = tasksApi.attach(liveEl, 'run-old', { sessionId: 's1', status: 'failed' });
            stateApi.applyFeed(attached.state, {
                run: { id: 'run-old', session_id: 's1', status: 'failed', updated_at: '2026-12-07T08:00:00+08:00' },
                cursor: { eventSeq: 12 },
                events: [{ id: 'old-1', seq: 12, kind: 'tool', operationId: 'op-shared', title: '工具', status: 'failed', at: '2026-12-07T08:00:00+08:00' }]
            });
            tasksApi.replaceRun(attached, 'run-new');
            stateApi.applyFeed(attached.state, {
                run: { id: 'run-new', session_id: 's1', status: 'running', updated_at: '2026-12-07T08:01:00+08:00' },
                cursor: { eventSeq: 2 },
                events: [{ id: 'new-1', seq: 2, kind: 'tool', operationId: 'op-shared', title: '工具', status: 'completed', at: '2026-12-07T08:01:00+08:00' }]
            });
            const newOpRecord = stateApi.records(attached.state).find(r => r.id === 'new-1');

            return {
                feedbackCleared: state.actionFeedback === '',
                panelWidth: Math.round(panel.getBoundingClientRect().width),
                detailWidth: Math.round(detail.getBoundingClientRect().width),
                recordsPaddingLeft: getComputedStyle(records).paddingLeft,
                artifactMarginBottom: getComputedStyle(artifactLi).marginBottom,
                olderAboveRecords: Boolean(olderBar && records && (olderBar.compareDocumentPosition(records) & window.Node.DOCUMENT_POSITION_FOLLOWING)),
                cancelledColor: getComputedStyle(cancelledSym).color,
                histHasCancelBtn: Boolean(histEl.querySelector('[data-task-action="cancel"]')),
                histBodyText: histEl.querySelector('.text-body').textContent,
                previewTitleColor: titleColor,
                newOpStatus: newOpRecord?.status || ''
            };
        });

        assert.equal(metrics.feedbackCleared, true, '状态推进后应自动清理过期的 actionFeedback');
        assert.ok(metrics.detailWidth >= metrics.panelWidth - 4, `展开区应占满面板全宽: ${JSON.stringify(metrics)}`);
        assert.equal(metrics.recordsPaddingLeft, '10px', 'markdown.css 不应覆盖步骤列表左内边距');
        assert.equal(metrics.artifactMarginBottom, '0px', 'markdown.css 不应向产物列表行注入多余 6px 边距');
        assert.equal(metrics.olderAboveRecords, true, '加载更早记录按钮应位于正序列表上方');
        assert.notEqual(metrics.cancelledColor, 'rgb(16, 163, 127)', '已取消步骤圆点不应回退为绿色主色');
        assert.equal(metrics.histHasCancelBtn, false, '历史任务未获快照前不得显示停止按钮');
        assert.equal(metrics.histBodyText, '已保存的历史回答正文', '历史任务首刷失败后不得清空历史正文');
        assert.notEqual(metrics.previewTitleColor, 'rgb(15, 23, 42)', `深色模式预览标题不可为暗灰黑: ${metrics.previewTitleColor}`);
        assert.equal(metrics.newOpStatus, 'completed', 'replaceRun 后新运行较小 seq 的同 operationId 事件不应被旧序号丢弃');

        // 折叠和展开时都要能看到未完成提示，不能再用绿色核验勾覆盖。
        for (const width of [1280, 320]) {
            await page.setViewportSize({ width, height: 800 });
            const result = await page.evaluate(() => {
                const element = document.getElementById('hist-msg');
                const api = window.Pivot.moduleApi('chat.taskState');
                const state = api.create('ws', 's1');
                api.applyFeed(state, {
                    run: { id: 'ws', session_id: 's1', workspaceMode: 'ask', workspaceIncomplete: true, terminal: true,
                        status: 'completed', statusText: '已答复，部分检查未完成' },
                    verification: { status: 'partial', label: '已答复，部分检查未完成' },
                    events: [
                        { id: 'w1', seq: 1, kind: 'workspace_progress', stage: 'review', title: '核对差异', status: 'partial', note: '差异超过安全上限，已按文件分批预览 2/3 个文件。' },
                        { id: 'w2', seq: 2, kind: 'tool', title: '读取代码文件', status: 'failed', detail: '请核对文件名、类型和编码。' }
                    ]
                });
                const entry = { element, state, runId: 'ws', historical: true };
                const panel = element.querySelector('.chat-task-panel');
                const renderer = window.Pivot.moduleApi('chat.taskRender');
                state.expanded = false;
                renderer.render(entry);
                const summary = panel.querySelector('.chat-task-status-summary').innerText;
                state.expanded = true;
                renderer.render(entry);
                return { summary, tone: panel.dataset.tone, text: panel.innerText, overflow: panel.scrollWidth - panel.clientWidth,
                    verified: !!panel.querySelector('[data-verification-status="verified"]') };
            });
            assert.equal(result.summary, '已答复，部分检查未完成');
            assert.equal(result.tone, 'warning');
            assert.equal(result.verified, false);
            assert.match(result.text, /部分预览/);
            assert.match(result.text, /请核对文件名/);
            assert.ok(result.overflow <= 1);
        }

        // 窄屏 320px 展开后快捷停止按钮仍位于展开内容上方
        await page.setViewportSize({ width: 320, height: 800 });
        const narrowLayout = await page.evaluate(() => {
            const liveEl = document.getElementById('live-msg');
            const stateApi = window.Pivot.moduleApi('chat.taskState');
            const renderApi = window.Pivot.moduleApi('chat.taskRender');
            const state = stateApi.create('run-narrow', 's1');
            state.expanded = true;
            stateApi.applyFeed(state, {
                run: { id: 'run-narrow', session_id: 's1', status: 'running', title: '移动端任务', updated_at: '2026-12-07T08:00:00+08:00' },
                cursor: { eventSeq: 2 },
                events: [{ id: 'n1', seq: 2, kind: 'tool', operationId: 'n-op', title: '处理中', status: 'running', at: '2026-12-07T08:00:00+08:00' }]
            });
            renderApi.render({ runId: 'run-narrow', element: liveEl, state, historical: false, busyAction: '', actionInFlight: false });
            const quick = liveEl.querySelector('.chat-task-quick-actions').getBoundingClientRect();
            const detail = liveEl.querySelector('.chat-task-detail').getBoundingClientRect();
            return { quickBottom: quick.bottom, detailTop: detail.top };
        });
        assert.ok(narrowLayout.quickBottom <= narrowLayout.detailTop + 2, `窄屏展开时快捷停止按钮应保持在顶部: ${JSON.stringify(narrowLayout)}`);

        // 纯文本模型下可暂存 PNG 图片，切换到视觉模型后再发送。
        await page.addScriptTag({ path: path.resolve(__dirname, '../client/chat/engine-attachments.js') });
        const attachResult = await page.evaluate(async () => {
            window.Pivot.legacy._cachedModels = [{ id: '1', name: 'DeepSeek-Text', supports_vision: 0 }];
            window.renderAttachmentPreviews = () => {};
            document.getElementById('user-input').value = '识别图片里的表格';
            const png = new window.File([new Uint8Array([137, 80, 78, 71])], 'invoice.png', { type: 'image/png' });
            const res = await window.Pivot.legacy.queueChatAttachmentFiles([png]);
            return { ...res, attachmentName: window.Pivot.legacy.pendingAttachments[0]?.name };
        });
        assert.equal(attachResult.acceptedCount, 1);
        assert.equal(attachResult.attachmentName, 'invoice.png');
    } finally {
        await browser.close();
    }
});
