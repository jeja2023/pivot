'use strict';
/* global officialWritingExportBody, window, document, Response, File, Event, getActiveOfficialWritingDoc, flushOfficialWritingSaves, setOfficialWritingTextareaValue, syncOfficialWritingStateFromInputs, buildOfficialWritingDocumentIr, officialWritingState, pushOfficialWritingUndoSnapshot, applyOfficialWritingHistory, openOfficialWritingDrawer, closeOfficialWritingDrawer, showOfficialWritingLibrary, createOfficialWritingDoc, switchOfficialWritingDoc, deleteOfficialWritingDoc, addOfficialWritingComment, saveOfficialWritingVersion, removeOfficialWritingReference, addOfficialWritingMaterial, loadOfficialWritingVersion, confirmOfficialWritingVersionRestore, compareOfficialWritingVersions, checkOfficialWritingReferenceSources, runOfficialWritingAiTask, officialWritingDocument, officialWritingRagResults, selectOfficialWritingRagMatch, pollOfficialWritingMaterial, importOfficialWritingBackup, importOfficialWritingMaterialFiles, openOfficialWritingMaterialEditor, clearOfficialWritingMaterialEditor, saveOfficialWritingMaterialEditor, applyOfficialWritingHandoff, closeOfficialWritingDraftDialog, openOfficialWritingDraftDialog, clearOfficialWritingHistory, loadOfficialWritingState */
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { createOfficialWritingPage } = require('./helpers/official-writing-browser');

let browser;
test.before(async () => { browser = await chromium.launch({ headless: true }); });
test.after(async () => { await browser?.close(); });
async function run(t, action) {
    const { page, errors } = await createOfficialWritingPage(browser);
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    await page.evaluate(async () => {
        await flushOfficialWritingSaves();
        window.field = name => document.getElementById('official-writing-' + name);
        window.edit = text => { setOfficialWritingTextareaValue('draft', text); syncOfficialWritingStateFromInputs(); };
        window.saved = () => window.testDocs.get(getActiveOfficialWritingDoc().id).state;
    });
    return action ? page.evaluate(action) : page;
}

test('导出保留正文尾行、小数、日期和对话的独立标题，回读真实文件', async t => {
    const { ir, single, dotted, plain, repeated } = await run(t, () => {
        const meta = { documentTitle: '项目会议通知', signoff: '综合管理部' };
        const map = draft => buildOfficialWritingDocumentIr({ ...officialWritingState, draft, meta }).ir;
        return { ir: map('各部门：\n3.14亿元投资已到位。\n具体问询请联系办公室\n2026年12月1日'),
            plain: officialWritingExportBody({ meta, draft: '各部门：' }),
            repeated: officialWritingExportBody({ meta, draft: '项目会议通知\n各部门：' }),
            single: map('仅一段正文。'), dotted: map('0.5%为上限。\n2026.12.01') };
    });
    assert.equal(plain, '项目会议通知\n各部门：');
    assert.equal(repeated, plain);
    assert.equal(single.meta.title, '项目会议通知');
    assert.equal(single.blocks[0].runs[0].text, '仅一段正文。');
    assert.equal(dotted.meta.issued_at, '2026-12-01');
    assert.equal(dotted.blocks[0].runs[0].text, '0.5%为上限。');
    assert.equal(ir.meta.recipient, '各部门：');
    assert.equal(ir.blocks[1].runs[0].text, '具体问询请联系办公室');
    if (!await require('./helpers/official-writing-rendering').officialFontsOrSkip(t)) return;
    const checked = require('../server/services/document-ir').validateDocumentIr(ir);
    assert.equal(checked.valid, true);
    const docx = await require('../server/services/document-rendering/docx-renderer').renderDocx(checked.ir);
    const zip = await require('jszip').loadAsync(docx);
    const xml = await zip.file('word/document.xml').async('string');
    const pdf = await require('../server/services/document-rendering/pdf-renderer').renderPdf(checked.ir);
    const parser = new (require('pdf-parse').PDFParse)({ data: pdf });
    try {
        for (const text of [xml.replace(/<[^>]*>/g, ''), (await parser.getText()).text]) {
            for (const line of ['项目会议通知', '各部门：', '3.14亿元投资已到位。', '具体问询请联系办公室', '综合管理部']) assert.ok(text.includes(line), line);
        }
    } finally { await parser.destroy(); }
});

test('保存途中撤销到上个已保存指纹也要补存', async t => {
    assert.deepEqual(await run(t, async () => {
        window.edit('旧稿'); await flushOfficialWritingSaves();
        let release, start;
        const began = new Promise(resolve => { start = resolve; });
        window.testApiOverride = async (_url, options) => {
            if (options.method === 'PUT' && !release) { start(); await new Promise(resolve => { release = resolve; }); }
        };
        pushOfficialWritingUndoSnapshot(); window.edit('新稿');
        const saving = flushOfficialWritingSaves(); await began;
        applyOfficialWritingHistory('undo'); release(); await saving;
        return [window.saved().draft, getActiveOfficialWritingDoc()._saveStatus];
    }), ['旧稿', 'saved']);
});

test('重新打开文档时批注、附件、历史对照与交接说明均以当前文档为准', async t => {
    const result = await run(t, async () => {
        applyOfficialWritingHandoff({ text: '甲材料', sourceSessionId: '甲对话' }); closeOfficialWritingDraftDialog();
        const doc = getActiveOfficialWritingDoc();
        const field = window.field;
        openOfficialWritingDrawer('comments'); field('comment-text').value = '甲意见'; addOfficialWritingComment(); field('comment-text').value = '未提交';
        openOfficialWritingDrawer('elements'); field('add-attachment-btn').click();
        const input = field('attachments-editor').querySelector('textarea');
        input.value = '甲附件'; input.dispatchEvent(new Event('input'));
        await flushOfficialWritingSaves();
        let release;
        window.testApiOverride = async url => url.endsWith('/compare') ? new Promise(resolve => { release = resolve; }) : null;
        const pending = compareOfficialWritingVersions();
        await showOfficialWritingLibrary();
        createOfficialWritingDoc({ title: '乙稿' });
        input.value = '不应写入甲稿'; input.dispatchEvent(new Event('input'));
        openOfficialWritingDrawer('elements'); const count = field('attachments-editor').childElementCount;
        openOfficialWritingDrawer('comments'); const comments = [field('comments-list').textContent, field('comment-text').value];
        openOfficialWritingDrawer('versions');
        release(new Response(JSON.stringify({ comparison: { changed: 1, moves: [], changes: [{ type: 'add', text: '甲差异' }] }, delivery: { artifactId: 7 } })));
        await pending; closeOfficialWritingDrawer(); openOfficialWritingDraftDialog(); await flushOfficialWritingSaves();
        return { original: window.testDocs.get(doc.id).state.attachments[0].content, count, comments,
            diff: field('diff-result').textContent, handoff: !!field('handoff-return-btn'), desc: field('draft-modal-desc').textContent };
    });
    assert.equal(result.original, '甲附件');
    assert.equal(result.count, 0);
    assert.deepEqual(result.comments, ['暂无批注', '']);
    assert.equal(result.diff, '');
    assert.equal(result.handoff, false);
    assert.match(result.desc, /预览/);
});

test('新建失败可重开重试，历史保存和清理只在确认后提示成功', async t => {
    assert.deepEqual(await run(t, async () => {
        window.testApiOverride = async (_url, opts) => opts.method === 'PUT' ? new Response('{}', { status: 503 }) : null;
        const doc = createOfficialWritingDoc({ title: '保存失败场景' }); window.edit('保留这段');
        await saveOfficialWritingVersion(); await clearOfficialWritingHistory(); await showOfficialWritingLibrary();
        const visible = window.field('home-doc-table-body').textContent.includes(doc.title);
        const success = window.testToasts.some(item => /版本已保存|历史版本已清理/.test(item.message));
        window.testApiOverride = null; await switchOfficialWritingDoc(doc.id); await flushOfficialWritingSaves();
        return [visible, success, window.saved().draft, window.saved().versions.length];
    }), [true, false, '保留这段', 1]);
});

test('刷新发起请求，远端更新后重新打开不会额外保存旧稿，附件稿删除先确认', async t => {
    assert.deepEqual(await run(t, async () => {
        const doc = getActiveOfficialWritingDoc();
        window.edit('旧稿'); await showOfficialWritingLibrary();
        const row = window.testDocs.get(doc.id); row.version++; row.state.draft = '更新稿';
        const before = window.testRequests.length; window.field('refresh-docs-btn').click();
        const calls = window.testRequests.length - before;
        await loadOfficialWritingState(); await switchOfficialWritingDoc(doc.id); await flushOfficialWritingSaves();
        const opened = window.saved().draft;
        const count = window.testDocs.size;
        const other = createOfficialWritingDoc({ title: '附件稿', state: { attachments: [{ name: '附件', content: '附件正文' }] } });
        await flushOfficialWritingSaves();
        let confirmed = false; window.Pivot.legacy.showConfirm = async () => { confirmed = true; return false; };
        await deleteOfficialWritingDoc(other.id);
        return [calls, opened, count, confirmed, window.testDocs.has(other.id)];
    }), [1, '更新稿', 1, true, true]);
});

test('材料历史还原对应来源，撤销和清空不残留引用或额外要求', async t => {
    const result = await run(t, async () => {
        const doc = getActiveOfficialWritingDoc();
        window.field('requirements').value = '我的要求';
        window.edit('旧正文');
        const text = '依据'.repeat(450) + '关键例外条件';
        officialWritingRagResults.history = [{ chunkId: 2, source: '甲', text: text.slice(0, 800), selected: false }];
        window.testApiOverride = async url => url.endsWith('/reference') ? new Response(JSON.stringify({
            reference: { chunkId: 2, source: '甲', documentId: '3', version: '4', page: '7、8', text }
        })) : null;
        window.Pivot.legacy.showConfirm = async () => false;
        await selectOfficialWritingRagMatch(0, 'history', false);
        const declined = doc.state.source;
        window.Pivot.legacy.showConfirm = async () => true;
        await selectOfficialWritingRagMatch(0, 'history', false);
        applyOfficialWritingHistory('undo');
        const undo = [doc.state.references.length, doc.state.source, doc.state.requirements];
        applyOfficialWritingHistory('redo');
        await saveOfficialWritingVersion();
        const id = doc.state.versions[0].id;
        removeOfficialWritingReference(doc.state.references[0].id);
        addOfficialWritingMaterial(doc, '乙', '另一份材料'); window.edit('新正文'); await flushOfficialWritingSaves();
        window.field('restore-materials').checked = true;
        loadOfficialWritingVersion(id); await confirmOfficialWritingVersionRestore();
        const restored = window.saved();
        openOfficialWritingMaterialEditor(); clearOfficialWritingMaterialEditor(); saveOfficialWritingMaterialEditor(); await flushOfficialWritingSaves();
        return { declined, undo, restored: [restored.draft, restored.references[0]?.source, restored.references[0]?.page,
            restored.source.endsWith('关键例外条件')], cleared: window.saved().references.length };
    });
    assert.deepEqual(result, { declined: '', undo: [0, '', '我的要求'], restored: ['旧正文', '甲', '7、8', true], cleared: 0 });
});

test('冲突只影响本稿，部分识别结果先核对再加入且保留实际页码', async t => {
    assert.deepEqual(await run(t, async () => {
        window.edit('冲突稿'); window.testDocs.get(getActiveOfficialWritingDoc().id).version++;
        await flushOfficialWritingSaves(); await showOfficialWritingLibrary();
        const doc = createOfficialWritingDoc({ title: '乙稿' });
        const entry = { id: '42', name: '扫描件.pdf', status: 'queued' };
        doc.state.imports = [entry];
        window.testApiOverride = async url => {
            if (url.endsWith('/jobs/42')) return new Response(JSON.stringify({ job: { status: 'partial_success' },
                pages: [{ pageNumber: 1, text: '页一' }, { pageNumber: 2, text: '' }, { pageNumber: 3, text: '页三' }] }));
            if (url.endsWith('/references/check')) return new Response(JSON.stringify({ checks: [{ id: 'job-42', status: 'snapshot' }] }));
        };
        await pollOfficialWritingMaterial(doc, entry);
        const pending = [entry.status, doc.state.source, doc.state.references.length];
        await pollOfficialWritingMaterial(doc, entry, true);
        window.field('result-apply-btn').click(); await checkOfficialWritingReferenceSources(); await flushOfficialWritingSaves();
        const ref = window.saved().references[0];
        return [pending, ref.page, ref.reviewConfirmed, ref.reviewNote.includes('无文字页：2'), ref.sourceStatus];
    }), [['awaiting_review', '', 0], '1、3', true, true, 'snapshot']);
});

test('审校超过二十条保留高等级项，超容量明确提示，修改材料后完成状态失效', async t => {
    assert.deepEqual(await run(t, async () => {
        window.edit('关于年度工作的通知\n工作内容。\n2026年12月1日');
        let count = 0;
        window.testApiOverride = async url => url.endsWith('/ai') ? new Response(JSON.stringify({ status: 'complete', content: '[]',
            items: Array.from({ length: count }, (_, i) => ({ title: '问题' + i, severity: i === count - 1 ? '高' : '低', replacement: null })) })) : null;
        await runOfficialWritingAiTask('review');
        const before = officialWritingDocument.summary(officialWritingState).reviewed;
        addOfficialWritingMaterial(getActiveOfficialWritingDoc(), '甲', '材料已变更');
        const after = officialWritingDocument.summary(officialWritingState).reviewed;
        count = 21; await runOfficialWritingAiTask('review');
        const twentyOne = officialWritingState.suggestions.length;
        count = 203; await runOfficialWritingAiTask('review');
        await flushOfficialWritingSaves();
        const s = window.saved();
        return [before, after, twentyOne, s.review.status, s.review.omitted, s.suggestions.length, s.suggestions[0].title];
    }), [true, false, 21, 'partial', 3, 200, '问题202']);
});

test('超限材料不改原稿，接近上限的缩进备份可恢复，长首段保持文字', async t => {
    assert.deepEqual(await run(t, async () => {
        window.edit('原稿');
        await importOfficialWritingMaterialFiles([new File(['甲'.repeat(720000)], '示例.txt')]); await flushOfficialWritingSaves();
        const kept = [window.saved().draft, window.saved().source, window.saved().references.length];
        const state = officialWritingDocument.normalize({ draft: '乙'.repeat(1397000) });
        const limit = officialWritingDocument.MAX_STATE_BYTES;
        state.draft += 'x'.repeat(limit - officialWritingDocument.bytes(state) - 120);
        const backup = new File([JSON.stringify({ format: 'pivot-official-writing', version: 2, title: '长稿', state }, null, 2)], '长稿.json');
        await importOfficialWritingBackup(backup);
        return [kept, backup.size > limit, window.saved().draft === state.draft];
    }), [['原稿', '', 0], true, true]);
});

test('键盘能离开正文并访问更多操作，不插入缩进', async t => {
    const page = await run(t);
    const draft = page.locator('#official-writing-draft-surface');
    await draft.click(); await page.keyboard.type('abc'); await page.keyboard.press('Shift+Tab');
    assert.equal(await draft.evaluate(el => el === document.activeElement), false);
    assert.equal(await page.locator('#official-writing-draft').inputValue(), 'abc');
    assert.equal(await page.evaluate(() => {
        openOfficialWritingDrawer('suggestions'); closeOfficialWritingDrawer();
        return [...document.querySelectorAll('#official-writing-command-extra-menu [data-official-writing-drawer-tab]')].every(btn => btn.tabIndex === 0);
    }), true);
});

test('保存清理历史后刷新不重建旧快照，改正文后重新采样', async t => {
    assert.deepEqual(await run(t, async () => {
        window.edit('清理前'); await saveOfficialWritingVersion(); await clearOfficialWritingHistory();
        await flushOfficialWritingSaves();
        const empty = [window.saved().versions.length, window.saved().autoSaves.length];
        window.edit('再次编辑'); await flushOfficialWritingSaves();
        return [...empty, window.saved().autoSaves[0].draft];
    }), [0, 0, '再次编辑']);
});

test('异步任务切稿后仍保留待复核记录，成功任务使用实际页码', async t => {
    assert.deepEqual(await run(t, async () => {
        const doc = getActiveOfficialWritingDoc();
        const pending = { id: '43', name: '甲扫描件.pdf', status: 'queued' };
        const ready = { id: '44', name: '乙材料.pdf', status: 'queued' };
        doc.state.imports = [pending, ready];
        window.testApiOverride = async url => url.includes('/jobs/') ? new Response(JSON.stringify({
            job: { status: url.endsWith('43') ? 'needs_review' : 'succeeded' },
            pages: [{ pageNumber: 5, text: url.endsWith('43') ? '待确认' : '准确内容' }]
        })) : null;
        createOfficialWritingDoc({ title: '切换后的稿件' });
        await pollOfficialWritingMaterial(doc, pending); await pollOfficialWritingMaterial(doc, ready);
        await switchOfficialWritingDoc(doc.id); openOfficialWritingDrawer('references');
        return [pending.status, window.field('reference-list').textContent.includes('复核后加入'),
            doc.state.source.includes('待确认'), doc.state.references[0].page, doc.state.references[0].content];
    }), ['awaiting_review', true, false, '5', '准确内容']);
});
