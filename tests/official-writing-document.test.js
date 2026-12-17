const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const model = require('../client/common/official-writing-document');
const { buildOfficialWritingMessages, parseOfficialWritingReviewResult } = require('../server/services/official-writing');
const { createOfficialWritingTextFilter } = require('../server/services/official-writing-stream');
const {
    OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS,
    createOfficialWritingSaveAuditor
} = require('../server/services/official-writing-save-audit');

test('公文历史材料去重，旧备份可迁移且总历史受字节预算限制', () => {
    const material = '材'.repeat(180000);
    const state = model.normalize({ source: material, draft: '当前正文', autoSaves: Array.from({ length: 8 }, (_, index) => ({ id: String(index), draft: '版本' + index, source: material })) });
    assert.equal(Object.keys(state.materialVersions).length, 1);
    assert.equal(state.materialVersions[state.autoSaves[0].sourceRef], material);
    assert.ok(state.autoSaves.every(entry => !Object.hasOwn(entry, 'source')));
    assert.ok(model.bytes(state) < 1100000);
    const large = model.normalize({ versions: Array.from({ length: 30 }, (_, index) => ({ id: String(index), draft: '文'.repeat(60000), source: material + index })) });
    assert.ok(model.bytes({ versions: large.versions, autoSaves: large.autoSaves, materialVersions: large.materialVersions }) <= model.HISTORY_BYTES);
    assert.deepEqual(model.normalize(state), state);
});

test('服务端正文过滤器跨块剥离思考，支持标签拆分与未闭合输出', () => {
    const filter = createOfficialWritingTextFilter();
    let visible = '';
    for (const part of ['<thi', 'nk>内部思考</thi', 'nk>正文一', '<think>再次推理</', 'think>正文二']) visible += filter.push(part);
    visible += filter.finish();
    assert.equal(visible, '正文一正文二');
    const truncated = createOfficialWritingTextFilter();
    assert.equal(truncated.push('<think>尚未完成'), '');
    assert.equal(truncated.finish(), '');
});

test('建议锚点支持前文插入，拒绝多处同文和原文被改', () => {
    const anchor = model.anchor('甲乙丙丁', 2, 3);
    assert.equal(model.locate('甲甲甲乙丙丁', anchor).start, 4);
    assert.equal(model.locate('甲乙新丁', anchor), null);
    assert.equal(model.locate('重复重复', { original: '重复', start: 0, end: 2 }), null);
    assert.deepEqual(model.locate('前段重复后段与重复', { original: '重复', before: '前段', after: '后段' }), { start: 2, end: 4, contextual: true });
});

test('选区应用在文档有修订时复核定位，不能改写另一处同文片段', () => {
    const before = `前段${'甲'.repeat(42)}片段${'乙'.repeat(42)}后段还有一处片段`;
    const start = before.indexOf('片段');
    const anchor = model.anchor(before, start, start + 2);
    const option = { requireContext: true };
    assert.equal(model.locate('人工增加的前缀' + before, anchor, option).start, start + 7);
    assert.equal(model.locate(before.replace('片段', '人工修订'), anchor, option), null);
    const repeated = before.slice(0, before.indexOf('后段')) + '分隔' + before;
    const first = repeated.indexOf('片段');
    const repeatedAnchor = model.anchor(repeated, first, first + 2);
    assert.deepEqual(model.locate(repeated, repeatedAnchor, option), { start: first, end: first + 2 });
    assert.equal(model.locate(repeated.replace('片段', '人工修订'), repeatedAnchor, option), null);
});

test('相邻改写句可以单独采纳，句子合并时保留整段选择', () => {
    const choices = [{ checked: true }, { checked: false }];
    const scope = vm.createContext({ document: { querySelectorAll: () => choices } });
    vm.runInContext(fs.readFileSync(require.resolve('../client/chat/apps-workbench-rewrite.js'), 'utf8'), scope);
    const suggestion = { original: '推进数字治理。完善管理制度。', replacement: '加快数字治理。健全管理制度。' };
    assert.equal(scope.getOfficialWritingSelectedRewrite(suggestion), '加快数字治理。完善管理制度。');
    choices[0].checked = false;
    choices[1].checked = true;
    assert.equal(scope.getOfficialWritingSelectedRewrite(suggestion), '推进数字治理。健全管理制度。');
    const merged = scope.buildOfficialWritingSentenceDiff(suggestion.original, '推进治理并健全制度。');
    assert.equal(merged.length, 1);
    assert.equal(merged[0].original, suggestion.original);
    assert.equal(merged[0].rewritten, '推进治理并健全制度。');
});

test('公文状态统一显示占位风险、审校快照与有效日期', () => {
    const state = model.normalize({ draft: '关于工作的通知\n【待补充】', meta: { issuedAt: '2026-11-04' } });
    assert.equal(model.summary(state).status, '待核对');
    state.draft = '关于工作的通知\n正文';
    state.review = { status: 'complete', inputDigest: model.reviewDigest(state) };
    assert.equal(model.summary(state).status, '已审校');
    state.draft += '有更新';
    assert.equal(model.summary(state).status, '已起草');
    assert.equal(model.isoDate('2026年2月30日'), '');
    assert.equal(model.isoDate('2028年2月29日'), '2028-02-29');
});

test('审校契约区分说明、可替换正文、无问题、截断与解析失败', () => {
    const valid = parseOfficialWritingReviewResult('[{"title":"用词","original":"截止目前","explanation":"应使用截至","replacement":"截至目前","severity":"低"}]', 'stop');
    assert.equal(valid.status, 'complete');
    assert.equal(valid.items[0].replacement, '截至目前');
    const legacy = parseOfficialWritingReviewResult('[{"title":"意见","suggestion":"建议修改"}]', 'stop');
    assert.equal(legacy.items[0].replacement, null);
    assert.deepEqual(parseOfficialWritingReviewResult('[]', 'stop'), { status: 'complete', items: [] });
    assert.equal(parseOfficialWritingReviewResult('无问题', 'stop').status, 'error');
    assert.equal(parseOfficialWritingReviewResult('[{"title":"截断"}]', 'length').status, 'partial');
    const messages = buildOfficialWritingMessages({ mode: 'draft', title: '年度检查安排', docType: '通知' });
    assert.ok(messages.messages[1].content.includes('年度检查安排'));
});

test('公文保存审计策略：新建与主动节点必记，高频自动保存按窗口合并，无变动跳过', () => {
    const auditor = createOfficialWritingSaveAuditor({ windowMs: OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS, maxEntries: 2 });
    const t0 = 1_700_000_000_000;

    // 1. 新建必记，且开启 5 分钟窗口，紧随其后的自动保存不重复刷屏
    const created = auditor.evaluate({
        userId: 1,
        document: { id: 'doc-1', title: '关于年度检查的通知', version: 1, isCreated: true, isModified: true },
        saveReason: 'create',
        now: t0
    });
    assert.deepEqual(created, {
        action: '新建公文写作草稿',
        details: '公文标识: doc-1，标题: 关于年度检查的通知，版本: v1'
    });

    assert.equal(auditor.evaluate({
        userId: 1,
        document: { id: 'doc-1', title: '关于年度检查的通知', version: 2, isCreated: false, isModified: true },
        saveReason: 'auto',
        now: t0 + 10_000
    }), null);

    // 未携带 saveReason 的旧客户端保存同样按自动保存节流
    assert.equal(auditor.evaluate({
        userId: 1,
        document: { id: 'doc-1', title: '关于年度检查的通知', version: 3, isCreated: false, isModified: true },
        now: t0 + 60_000
    }), null);

    // 2. 超过 5 分钟窗口后，自动保存重新记录 1 条，并再次进入 5 分钟合并期
    const autoAfterWindow = auditor.evaluate({
        userId: 1,
        document: { id: 'doc-1', title: '关于年度检查的通知', version: 4, isCreated: false, isModified: true },
        saveReason: 'auto',
        now: t0 + OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS
    });
    assert.deepEqual(autoAfterWindow, {
        action: '自动保存公文草稿',
        details: '公文标识: doc-1，标题: 关于年度检查的通知，版本: v4'
    });
    assert.equal(auditor.evaluate({
        userId: 1,
        document: { id: 'doc-1', title: '关于年度检查的通知', version: 5, isCreated: false, isModified: true },
        saveReason: 'auto',
        now: t0 + OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS + 30_000
    }), null);

    // 3. 主动关键操作（如保存版本、重命名）不受节流限制，且刷新窗口
    const snapshot = auditor.evaluate({
        userId: 1,
        document: { id: 'doc-1', title: '关于年度检查的通知', version: 6, isCreated: false, isModified: true },
        saveReason: 'version_snapshot',
        now: t0 + OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS + 45_000
    });
    assert.deepEqual(snapshot, {
        action: '保存公文写作草稿',
        details: '公文标识: doc-1，标题: 关于年度检查的通知，方式: 保存版本，版本: v6'
    });
    assert.equal(auditor.evaluate({
        userId: 1,
        document: { id: 'doc-1', title: '关于年度检查的通知', version: 7, isCreated: false, isModified: true },
        saveReason: 'auto',
        now: t0 + OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS + 50_000
    }), null);

    // 4. 内容无变动时不记录审计
    assert.equal(auditor.evaluate({
        userId: 1,
        document: { id: 'doc-1', title: '关于年度检查的通知', version: 7, isCreated: false, isModified: false },
        saveReason: 'manual',
        now: t0 + OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS + 60_000
    }), null);

    // 5. 不同文档/不同用户独立计时，超长与多行标题自动清洗截断，超出容量自动淘汰
    const otherDoc = auditor.evaluate({
        userId: 1,
        document: { id: 'doc-2', title: `多行\n标题${'甲'.repeat(80)}`, version: 2, isCreated: false, isModified: true },
        saveReason: 'auto',
        now: t0 + OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS + 65_000
    });
    assert.equal(otherDoc.action, '自动保存公文草稿');
    assert.ok(!otherDoc.details.includes('\n'));
    assert.ok(otherDoc.details.includes('…'));

    const otherUser = auditor.evaluate({
        userId: 2,
        document: { id: 'doc-1', title: '另一用户公文', version: 2, isCreated: false, isModified: true },
        saveReason: 'auto',
        now: t0 + OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS + 70_000
    });
    assert.equal(otherUser.action, '自动保存公文草稿');
    assert.ok(auditor.getTrackedCount() <= 2);

    // 6. 删除/清理后移除节流状态
    auditor.clear(2, 'doc-1');
    const afterClear = auditor.evaluate({
        userId: 2,
        document: { id: 'doc-1', title: '另一用户公文', version: 3, isCreated: false, isModified: true },
        saveReason: 'auto',
        now: t0 + OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS + 75_000
    });
    assert.equal(afterClear.action, '自动保存公文草稿');
});

test('公文保存路由按审计策略分层记录日志，并在删除时清理窗口', async () => {
    const docsServicePath = require.resolve('../server/services/official-writing-documents');
    const routesPath = require.resolve('../server/routes/apps/official-writing');
    const originalDocsService = require.cache[docsServicePath];
    const originalRoutes = require.cache[routesPath];

    let callSeq = 0;
    const stubResponses = [
        { id: 'doc-route', title: '公文甲', version: 1, isCreated: true, isModified: true },
        { id: 'doc-route', title: '公文甲', version: 2, isCreated: false, isModified: true },
        { id: 'doc-route', title: '公文甲', version: 3, isCreated: false, isModified: true },
        { id: 'doc-route', title: '公文甲', version: 3, isCreated: false, isModified: false }
    ];

    try {
        require.cache[docsServicePath] = {
            id: docsServicePath,
            filename: docsServicePath,
            loaded: true,
            exports: {
                ensureOfficialWritingExportArtifact: async () => ({}),
                getOfficialWritingDocument: async () => null,
                listOfficialWritingDocumentPage: async () => ({ data: [], total: 0, page: 1, limit: 10 }),
                deleteOfficialWritingDocument: async () => true,
                saveOfficialWritingDocument: async () => stubResponses[callSeq++]
            }
        };
        delete require.cache[routesPath];
        const { registerOfficialWritingRoutes } = require('../server/routes/apps/official-writing');

        const routes = new Map();
        const router = {
            get: () => {},
            post: () => {},
            put: (path, ...handlers) => routes.set(`PUT ${path}`, handlers),
            delete: (path, ...handlers) => routes.set(`DELETE ${path}`, handlers)
        };
        const auditLogs = [];
        const saveAuditor = createOfficialWritingSaveAuditor({ windowMs: OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS });
        registerOfficialWritingRoutes({
            router,
            authMiddleware: (_req, _res, next) => next(),
            logAction: (_req, action, details) => auditLogs.push({ action, details }),
            saveAuditor
        });

        async function invoke(key, req) {
            const handlers = routes.get(key);
            let statusCode = 200;
            return new Promise((resolve, reject) => {
                let settled = false;
                const finish = payload => {
                    if (settled) return;
                    settled = true;
                    resolve({ statusCode, payload });
                };
                const fail = err => {
                    if (settled) return;
                    settled = true;
                    reject(err);
                };
                const res = {
                    headersSent: false,
                    writableEnded: false,
                    status(code) { statusCode = code; return this; },
                    json(data) { this.headersSent = true; this.writableEnded = true; finish(data); return this; }
                };
                const dispatch = index => {
                    if (settled) return;
                    const fn = handlers[index];
                    if (!fn) { finish(null); return; }
                    try {
                        fn(req, res, err => (err ? fail(err) : dispatch(index + 1)));
                    } catch (error) {
                        fail(error);
                    }
                };
                dispatch(0);
            });
        }

        const baseState = { schemaVersion: 2, draft: '正文' };
        // 1. 创建 -> 记录 新建公文写作草稿
        const r1 = await invoke('PUT /apps/official-writing/documents/:clientId', {
            user: { id: 9 }, params: { clientId: 'doc-route' },
            body: { title: '公文甲', version: 0, saveReason: 'create', state: baseState }
        });
        assert.equal(r1.statusCode, 200);
        // 2. 紧接着自动保存 -> 窗口内合并，不新增日志
        await invoke('PUT /apps/official-writing/documents/:clientId', {
            user: { id: 9 }, params: { clientId: 'doc-route' },
            body: { title: '公文甲', version: 1, saveReason: 'auto', state: baseState }
        });
        // 3. 用户保存版本 -> 必记 保存公文写作草稿
        await invoke('PUT /apps/official-writing/documents/:clientId', {
            user: { id: 9 }, params: { clientId: 'doc-route' },
            body: { title: '公文甲', version: 2, saveReason: 'version_snapshot', state: baseState }
        });
        // 4. 内容无变动 -> 不记
        await invoke('PUT /apps/official-writing/documents/:clientId', {
            user: { id: 9 }, params: { clientId: 'doc-route' },
            body: { title: '公文甲', version: 3, saveReason: 'manual', state: baseState }
        });
        assert.equal(saveAuditor.getTrackedCount(), 1);
        // 5. 删除 -> 记 删除公文写作草稿 并清理节流窗口
        const r5 = await invoke('DELETE /apps/official-writing/documents/:clientId', {
            body: { version: 3 }, user: { id: 9 }, params: { clientId: 'doc-route' }
        });
        assert.equal(r5.statusCode, 200);
        assert.equal(saveAuditor.getTrackedCount(), 0);

        assert.deepEqual(auditLogs, [
            { action: '新建公文写作草稿', details: '公文标识: doc-route，标题: 公文甲，版本: v1' },
            { action: '保存公文写作草稿', details: '公文标识: doc-route，标题: 公文甲，方式: 保存版本，版本: v3' },
            { action: '删除公文写作草稿', details: '公文标识: doc-route' }
        ]);
    } finally {
        if (originalDocsService) require.cache[docsServicePath] = originalDocsService;
        else delete require.cache[docsServicePath];
        if (originalRoutes) require.cache[routesPath] = originalRoutes;
        else delete require.cache[routesPath];
    }
});

test('审校摘要随模型输入失效，旧式正文摘要不会继续宣称已审校', () => {
    const state = model.normalize({ draft: '正文', source: '旧版材料', comments: [{ text: '已核对' }] });
    state.review = { status: 'complete', inputDigest: model.reviewDigest(state) };
    for (const change of [{ docType: '函' }, { standard: '党政机关公文格式' }, { requirements: '重点核对金额' },
        { comments: [] }, { meta: { documentTitle: '独立标题' } }, { source: '新材料' }, { draft: '新正文' }]) {
        assert.equal(model.summary({ ...state, ...change }).reviewed, false);
    }
    const { toPublicDocument } = require('../server/services/official-writing-documents');
    const old = toPublicDocument({ client_id: 'chatdoc_legacy', title: '旧对话稿', state: '{"draft":"各部门："}' });
    assert.equal(old.state.meta.documentTitle, '旧对话稿');
    assert.equal(toPublicDocument({ client_id: 'legacy', summary: { reviewed: true, status: '已审校' } }).summary.reviewed, false);
    assert.equal(toPublicDocument({ client_id: 'legacy', state: '{"draft":"标题"}' }).state.meta.documentTitle, '');
});

test('版本来源只记录定位并复核内容摘要，旧快照不沿用当前来源', () => {
    const ref = { id: 'rag-7', content: '片段原文', page: '3', sourceStatus: 'current', checkedAt: '2026-12-15' };
    const source = '材料正文：片段原文';
    const references = model.referenceSnapshot({ source, references: [ref] });
    assert.equal(references[0].content, undefined);
    const [restored] = model.restoreReferences({ references }, source);
    assert.equal(restored.content, ref.content);
    assert.equal(restored.page, '3');
    assert.equal(restored.sourceStatus, '');
    assert.equal(restored.checkedAt, '');
    assert.deepEqual(model.restoreReferences({ references }, '材料正文：其他片段'), []);
    assert.deepEqual(model.restoreReferences({}, source), []);
});
