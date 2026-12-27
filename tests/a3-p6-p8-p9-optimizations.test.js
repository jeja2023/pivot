'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const postcss = require('postcss');

const { addColorMixFallbacks, minifyCss } = require('../scripts/build_chat_css');
const { buildRetrievalScopeSql } = require('../server/services/rag-index/retrieval-scope-builder');
const journalFiles = require('../server/services/data-analysis/bi/security-journal-files');
const cjkFonts = require('../server/services/document-rendering/cjk-fonts');

const root = path.resolve(__dirname, '..');

test('A3: 样式构建器 @supports 仅保留混色及后续同族声明，剔除无关属性并保留关键帧', () => {
    const input = minifyCss(`
        .demo-card {
            display: flex;
            padding: 12px;
            border: 1px solid color-mix(in srgb, var(--primary) 24%, transparent);
            border-left-color: var(--primary);
            gap: 8px;
            background: color-mix(in srgb, var(--surface) 88%, transparent);
            margin: 4px;
        }
        @keyframes pulse-mix {
            from { background: color-mix(in srgb, var(--primary) 12%, transparent); opacity: 0.4; }
            to { background: var(--surface); opacity: 1; }
        }
    `);
    const output = addColorMixFallbacks(input);
    const parsed = postcss.parse(output);
    const supportsBlocks = [];
    parsed.walkAtRules('supports', rule => supportsBlocks.push(rule));
    assert.equal(supportsBlocks.length, 2);

    const cardSupports = supportsBlocks[0];
    const props = [];
    cardSupports.walkDecls(decl => props.push(decl.prop));
    assert.deepEqual(props, ['border', 'border-left-color', 'background']);

    const keyframeSupports = supportsBlocks[1];
    let keyframeCount = 0;
    keyframeSupports.walkAtRules('keyframes', () => { keyframeCount += 1; });
    assert.equal(keyframeCount, 1);
});

test('P6: buildRetrievalScopeSql 按鉴权与筛选条件按需拼接 LEFT JOIN，且 RAG 向量缓存改用 CRC32 指纹', () => {
    const noUserNoFilter = buildRetrievalScopeSql({}, 'd', null);
    assert.equal(noUserNoFilter.accessJoin, '');

    const userNoFilter = buildRetrievalScopeSql({}, 'd', { id: 1, role: 'user', unit: '研发部' });
    assert.match(userNoFilter.accessJoin, /knowledge_collections c_access/);
    assert.doesNotMatch(userNoFilter.accessJoin, /knowledge_documents kd_product/);
    assert.doesNotMatch(userNoFilter.accessJoin, /knowledge_sources ks_product/);
    assert.doesNotMatch(userNoFilter.accessJoin, /users owner_user/);

    const verifiedOnly = buildRetrievalScopeSql({ verifiedStatus: 'verified' }, 'd', { id: 1, role: 'user' });
    assert.match(verifiedOnly.accessJoin, /knowledge_documents kd_product/);
    assert.doesNotMatch(verifiedOnly.accessJoin, /knowledge_sources ks_product/);
    assert.doesNotMatch(verifiedOnly.accessJoin, /users owner_user/);

    const fullMetadata = buildRetrievalScopeSql({ sourceKind: 'upload', ownerUnit: '财务部' }, 'd', { id: 1, role: 'user' });
    assert.match(fullMetadata.accessJoin, /knowledge_collections c_access/);
    assert.match(fullMetadata.accessJoin, /knowledge_documents kd_product/);
    assert.match(fullMetadata.accessJoin, /knowledge_sources ks_product/);
    assert.match(fullMetadata.accessJoin, /users owner_user/);

    const ragSrc = fs.readFileSync(path.join(root, 'server/services/rag-index/index.js'), 'utf8');
    assert.match(ragSrc, /const \{ crc32 \} = require\('node:zlib'\);/);
    assert.match(ragSrc, /computeEmbeddingFingerprint/);
    assert.doesNotMatch(ragSrc, /createHash\('sha256'\)/);
});

test('P8: BI 安全日志 retainRecords=false 仅保留紧凑摘要与事件编号，且维持防篡改与重复冲突检测', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pivot-sec-journal-mem-'));
    const originId = crypto.randomUUID();
    const config = { root: tmpDir, key: crypto.randomBytes(32).toString('hex') };
    try {
        const initialChain = await journalFiles.readChain(config, originId, { retainRecords: false });
        assert.equal(initialChain.retainRecords, false);
        const rec1 = { origin_id: originId, event_id: crypto.randomUUID(), payload_json: { large: '甲'.repeat(2048) } };
        const appended1 = await journalFiles.append(config, initialChain, rec1);
        assert.equal(appended1.position, 1);
        assert.deepEqual(appended1.record, rec1);
        assert.equal(initialChain.entries[0].record, undefined);
        assert.equal(initialChain.entries[0].eventId, rec1.event_id);
        assert.ok(initialChain.entries[0].recordHash);

        // 相同 event_id 且内容一致时幂等返回；内容被篡改则拒绝。
        const dupOk = await journalFiles.append(config, initialChain, rec1);
        assert.equal(dupOk.position, 1);
        await assert.rejects(
            journalFiles.append(config, initialChain, { ...rec1, payload_json: { large: '篡改数据' } }),
            err => err.code === 'ANALYSIS_SECURITY_JOURNAL_UNAVAILABLE' && err.status === 503
        );

        // 紧凑重读与完整重读分别满足常驻内存与灾备重放需求。
        const compact = await journalFiles.readChain(config, originId, { retainRecords: false });
        assert.equal(compact.position, 1);
        assert.equal(compact.entries[0].record, undefined);
        assert.equal(compact.entries[0].eventId, rec1.event_id);
        assert.equal(compact.entries[0].hash, appended1.hash);

        const full = await journalFiles.readChain(config, originId);
        assert.equal(full.position, 1);
        assert.deepEqual(full.entries[0].record, rec1);
    } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    }
});

test('P8: cjk-fonts 异步自检并发单飞合并并与同步接口保持一致', async () => {
    cjkFonts.resetCjkFontCache();
    const [r1, r2, r3] = await Promise.all([
        cjkFonts.verifyCjkFontAsync(),
        cjkFonts.verifyCjkFontAsync(),
        cjkFonts.verifyCjkFontAsync()
    ]);
    assert.strictEqual(r1, r2);
    assert.strictEqual(r2, r3);
    assert.strictEqual(cjkFonts.verifyCjkFont(), r1);

    if (r1.available) {
        const asyncBuf = await cjkFonts.getCjkFontBufferAsync();
        const syncBuf = cjkFonts.getCjkFontBuffer();
        assert.strictEqual(asyncBuf, syncBuf);
        assert.ok(Buffer.isBuffer(asyncBuf) && asyncBuf.length > 0);
    } else {
        await assert.rejects(
            cjkFonts.getCjkFontBufferAsync(),
            err => err.code === 'PDF_FONT_UNAVAILABLE' && err.status === 503
        );
    }
});

test('P9: server/db/client.js SQL 参数转换缓存容量不少于 2048', () => {
    const src = fs.readFileSync(path.join(root, 'server/db/client.js'), 'utf8');
    const match = src.match(/const sqlParamsCache = new LruCache\(\{\s*max:\s*(\d+)\s*\}\);/);
    assert.ok(match, '应存在 sqlParamsCache 定义');
    assert.ok(Number(match[1]) >= 2048, `sqlParamsCache 容量应 >= 2048，实际为 ${match[1]}`);
});
