'use strict';

// 局域网知识来源服务。首个可运行连接器是受白名单约束的本地/SMB 映射目录：
// 扫描原目录、复制一份到 Pivot 受控存储、通过原有解析索引链路入库，并用
// source + canonical_uri + 文件 hash 做增量和删除同步。网络/数据库来源沿用同一
// source 契约，后续不会再出现另一套文档身份模型。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createDatabasePoll } = require('./database-poll');
const deletionApprovals = require('../repositories/knowledge-source-deletion-approvals');
const { assertSyncLease, claimSyncRun, enqueueSyncRun, lockSyncLease, refreshSyncLease } = require('../repositories/knowledge-source-sync-runs');
const { query, queryOne, transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');
const { getKnowledgeLimits } = require('./resource-limits');
const { readTypedEnv } = require('../config/env-registry');
const { isAdmin, isSuperAdmin } = require('../permissions');
const { assertSafeMcpOutboundUrl, createSafeHttpAgentsForUser } = require('../security');
const { safeJsonGet } = require('./safe-http-client');
const { resolveCredentialSecret } = require('./workflow-credentials');
const {
    executeDatabaseConnectionTool,
    getDatabaseConnectionForServerAsync
} = require('./database-mcp');
const { getApprovedKnowledgeDatabaseQueryTemplate } = require('./knowledge-database-templates');
const {
    archiveSelectedExternalWikiPages,
    listActiveExternalWikiPages,
    upsertExternalWikiMarkdownPage
} = require('./knowledge-wiki-markdown');
const { enqueueKnowledgeSourceLifecycleEvent } = require('./knowledge-source-lifecycle');
const { verifyUploadedMagic } = require('../upload');
const { hashSourceStream, openLocalSource, stageSourceFile, knowledgeSourceStageRoot, pruneExpiredSourceStageFiles } = require('./knowledge-upload-storage');

const SUPPORTED_EXTENSIONS = new Set([
    '.txt', '.md', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.json', '.html', '.htm'
]);

function normalizeId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function normalizeBool(value, fallback = false) {
    if (value === undefined || value === null || value === '') return fallback;
    if (value === true || value === 1) return true;
    return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function parseJson(value, fallback = {}) {
    if (value && typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(String(value || ''));
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (_) {
        return fallback;
    }
}

function normalizeExtensions(value) {
    const items = Array.isArray(value) ? value : String(value || '').split(/[;,\s]+/);
    const normalized = items
        .map(item => String(item || '').trim().toLowerCase())
        .map(item => item ? (item.startsWith('.') ? item : `.${item}`) : '')
        .filter(item => SUPPORTED_EXTENSIONS.has(item));
    return normalized.length ? [...new Set(normalized)] : [...SUPPORTED_EXTENSIONS];
}

function getKnowledgeSourceRoots(env = process.env) {
    const configured = readTypedEnv('KNOWLEDGE_LOCAL_SOURCE_ROOTS', env);
    return configured
        .map(item => path.resolve(String(item || '').trim()))
        .filter(Boolean)
        .filter((item, index, all) => all.indexOf(item) === index);
}

function isPathWithinRoot(candidate, root) {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function resolveRealOrLexicalPath(targetPath) {
    const resolved = path.resolve(String(targetPath || '').trim());
    if (!resolved) return '';
    try {
        return fs.realpathSync(resolved);
    } catch (_error) {
        // 目标路径尚未创建时回退解析最近存在的父目录，仍防止父目录符号链接穿越。
        let cursor = resolved;
        const suffix = [];
        while (cursor !== path.dirname(cursor)) {
            suffix.unshift(path.basename(cursor));
            cursor = path.dirname(cursor);
            try {
                return path.join(fs.realpathSync(cursor), ...suffix);
            } catch (__error) {
                // 继续向上查找已存在的祖先目录
            }
        }
        return resolved;
    }
}

function assertKnowledgeSourcePathAllowed(rootPath, { env = process.env } = {}) {
    const resolved = path.resolve(String(rootPath || '').trim());
    const realTarget = resolveRealOrLexicalPath(resolved);
    const roots = getKnowledgeSourceRoots(env);
    if (!realTarget || !roots.some(root => isPathWithinRoot(resolved, root)
        && isPathWithinRoot(realTarget, resolveRealOrLexicalPath(root)))) {
        const error = new Error('本地知识来源目录未被管理员列入 KNOWLEDGE_LOCAL_SOURCE_ROOTS 白名单。');
        error.code = 'KNOWLEDGE_SOURCE_ROOT_DENIED';
        error.status = 403;
        throw error;
    }
    return resolved;
}

function normalizeLocalDirectoryConfig(config = {}, options = {}) {
    const rootPath = assertKnowledgeSourcePathAllowed(config.rootPath || config.root_path, options);
    const maxFiles = Math.max(1, Math.min(Number.parseInt(config.maxFiles, 10) || readTypedEnv('KNOWLEDGE_SOURCE_MAX_FILES', options.env || process.env), 100000));
    return {
        rootPath,
        recursive: normalizeBool(config.recursive, true),
        extensions: normalizeExtensions(config.extensions),
        maxFiles,
        syncDeletes: normalizeBool(config.syncDeletes ?? config.sync_deletes, false)
    };
}

function normalizeSourceConfig(kind, config = {}, options = {}) {
    if (kind === 'webdav') return require('./knowledge-webdav').normalizeWebdavConfig(config);
    if (kind === 'local_dir' || kind === 'wiki_markdown') return normalizeLocalDirectoryConfig({
        ...config,
        // 外部 Wiki 仅接受 Markdown，避免把目录内其他资料误标为派生综合页。
        ...(kind === 'wiki_markdown' ? { extensions: ['.md'] } : {})
    }, options);
    if (kind === 'lan_http' || kind === 'internal_api') {
        const rawUrl = String(config.url || '').trim();
        let parsedUrl;
        try {
            parsedUrl = new URL(rawUrl);
        } catch (_error) {
            const error = new Error('局域网 HTTP/API 数据源必须配置有效的 http 或 https URL。');
            error.status = 400;
            throw error;
        }
        if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
            const error = new Error('局域网 HTTP/API 数据源必须配置不含内嵌凭据的 http 或 https URL。');
            error.status = 400;
            throw error;
        }
        const url = parsedUrl.toString();
        const manifestPath = String(config.manifestPath || config.manifest_path || '').trim().slice(0, 240);
        resolveManifestUrl({ url, manifestPath });
        const credentialRef = String(config.credentialRef || config.credential_ref || '').trim().slice(0, 64);
        const rawHeader = String(config.credentialHeader || config.credential_header || 'Authorization').trim().slice(0, 80);
        const credentialHeader = /^[A-Za-z0-9-]+$/.test(rawHeader) ? rawHeader : 'Authorization';
        const credentialPrefix = String(config.credentialPrefix ?? config.credential_prefix ?? 'Bearer').trim().slice(0, 80);
        return {
            url,
            ...(config.crawl ? { crawl: require('./knowledge-web-crawler').normalizeCrawlConfig({ ...config.crawl, url, credentialRef, credentialHeader, credentialPrefix }) } : {}),
            manifestPath,
            credentialRef,
            credentialHeader,
            credentialPrefix,
            syncDeletes: normalizeBool(config.syncDeletes ?? config.sync_deletes, false)
        };
    }
    if (kind === 'database') {
        const connectionId = String(config.connectionId || config.connection_id || '').trim().slice(0, 128);
        const queryTemplateId = normalizeId(config.queryTemplateId || config.query_template_id);
        if (!connectionId || !queryTemplateId) {
            const error = new Error('数据库知识来源必须选择只读连接和已批准的查询模板。');
            error.status = 400;
            throw error;
        }
        return { connectionId, queryTemplateId, syncDeletes: normalizeBool(config.syncDeletes ?? config.sync_deletes, false) };
    }
    return config && typeof config === 'object' ? config : {};
}

async function walkDirectory(rootPath, config, { fsPromises = fs.promises } = {}) {
    const files = [];
    let complete = true;
    const scanSourceDirectory = async directory => {
        if (files.length >= config.maxFiles) { complete = false; return; }
        const entries = await fsPromises.readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
            if (files.length >= config.maxFiles) { complete = false; break; }
            const fullPath = path.join(directory, entry.name);
            // 不跟随符号链接，防止后续扫描越出白名单根目录。
            if (entry.isSymbolicLink()) { complete = false; continue; }
            if (entry.isDirectory()) {
                if (config.recursive) await scanSourceDirectory(fullPath);
                continue;
            }
            if (!entry.isFile()) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (!config.extensions.includes(ext)) continue;
            const stat = await fsPromises.stat(fullPath);
            if (stat.size > getKnowledgeLimits().uploadMaxBytes) { complete = false; continue; }
            files.push({
                absolutePath: fullPath,
                canonicalUri: fullPath.replace(/\\/g, '/'),
                name: entry.name,
                size: stat.size,
                mtimeMs: stat.mtimeMs
            });
        }
    };
    await scanSourceDirectory(rootPath);
    Object.defineProperty(files, 'scanComplete', { value: complete, enumerable: false });
    return files;
}

async function stageSourceText({ name, content }, { fsPromises = fs.promises } = {}) {
    const stageRoot = knowledgeSourceStageRoot;
    await fsPromises.mkdir(stageRoot, { recursive: true });
    const safeName = String(name || 'knowledge-source.md').replace(/[\\/:*?"<>|]/g, '_').slice(0, 180) || 'knowledge-source.md';
    const target = path.join(stageRoot, `${crypto.randomUUID()}.md`);
    await fsPromises.writeFile(target, String(content || ''), 'utf8');
    const stat = await fsPromises.stat(target);
    return { path: target, originalname: safeName.endsWith('.md') ? safeName : `${safeName}.md`, mimetype: 'text/markdown', size: stat.size };
}

async function listSourceDocuments(sourceId) {
    return await query(`
        SELECT kd.*, kd.updated_at::text AS stable_updated_at, kv.source_hash AS current_source_hash, COALESCE(version_count.count, 0) AS version_count,
            latest.id AS latest_doc_id, latest.source_item_revision, latest.status AS latest_status,
            latest.source_hash AS latest_source_hash
        FROM knowledge_documents kd
        LEFT JOIN knowledge_document_versions kv ON kv.id = kd.current_version_id
        LEFT JOIN LATERAL (SELECT COUNT(*) AS count FROM knowledge_document_versions v WHERE v.document_id = kd.id) version_count ON TRUE
        LEFT JOIN LATERAL (
            SELECT id, source_item_revision, status, source_hash FROM knowledge_docs
            WHERE product_document_id = kd.id AND source_id = kd.source_id AND deleted_at IS NULL AND lifecycle_status IS DISTINCT FROM 'archived'
            ORDER BY id DESC LIMIT 1
        ) latest ON TRUE
        WHERE kd.source_id = ? AND kd.deleted_at IS NULL
    `, [sourceId]);
}

async function findSourceForUser(sourceId, user) {
    const source = await queryOne('SELECT * FROM knowledge_sources WHERE id = ? AND deleted_at IS NULL', [normalizeId(sourceId)]);
    if (!source) return null;
    return isSuperAdmin(user) || Number(source.user_id) === Number(user?.id) ? source : null;
}

async function listKnowledgeSourceSyncRuns(sourceId, user, { limit = 50 } = {}) {
    const source = await findSourceForUser(sourceId, user);
    if (!source) return null;
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 200));
    const rows = await query(`
        SELECT * FROM knowledge_source_sync_runs
        WHERE source_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
    `, [source.id, safeLimit]);
    return rows.map(row => ({
        id: Number(row.id), sourceId: Number(row.source_id), triggerType: row.trigger_type,
        status: row.status, summary: parseJson(row.summary_json, {}), errorMessage: row.error_message || '',
        startedAt: row.started_at, completedAt: row.completed_at, createdAt: row.created_at
    }));
}

async function prepareSourceImport(trx, { source, canonicalUri, sourceHash, docId, collectionId, title, lease }) {
    await assertSyncLease(trx, lease);
    const existing = await trx.queryOne(`SELECT id FROM knowledge_documents
        WHERE source_id = ? AND canonical_uri = ? AND deleted_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE`, [source.id, canonicalUri]);
    const product = existing || await trx.queryOne(`
        INSERT INTO knowledge_documents (legacy_doc_id, source_id, collection_id, owner_user_id, title, canonical_uri,
            visibility_status, lifecycle_status, content_owner_user_id, verified_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'personal', 'draft', ?, 'unverified', NOW(), NOW()) RETURNING id
    `, [docId, source.id, collectionId, source.user_id, title, canonicalUri, source.user_id]);
    if (!existing) await trx.execute(`INSERT INTO knowledge_permissions
        (resource_type, resource_id, principal_type, principal_id, permission, inherited, created_by, created_at, updated_at)
        VALUES ('document', ?, 'user', ?, 'owner', 0, ?, NOW(), NOW())`, [product.id, String(source.user_id), source.user_id]);
    await trx.execute(`UPDATE knowledge_docs SET product_document_id = ?, source_id = ?, source_item_revision = ?,
        status = 'processing', updated_at = NOW() WHERE id = ?`, [product.id, source.id, sourceHash, docId]);
    return product;
}

function currentSourceItem(existing, hash) {
    return existing?.lifecycle_status !== 'archived' && existing?.latest_doc_id && hash
        && String(existing.source_item_revision || existing.latest_source_hash || '') === hash;
}

async function importSourceItem({ source, actor, canonicalUri, sourceHash, staged, existing = null, deps = {} }) {
    deps.signal?.throwIfAborted();
    const createDocument = deps.createKnowledgeDocumentFromUpload || require('./rag-documents').createKnowledgeDocumentFromUpload;
    const schedule = deps.scheduleKnowledgeDocumentIndexing || require('./rag-documents').scheduleKnowledgeDocumentIndexing;
    const current = currentSourceItem(existing, sourceHash);
    const markdown = source.kind === 'wiki_markdown' ? await (deps.fsPromises || fs.promises).readFile(staged.path, 'utf8') : null;
    const imported = current ? { docId: existing.latest_doc_id, product: existing } : await createDocument({
        userId: source.user_id, file: staged, collectionId: existing ? existing.collection_id : source.collection_id, tags: [],
        prepareSourceImport: (trx, upload) => prepareSourceImport(trx, {
            source, canonicalUri, sourceHash, docId: upload.docId, collectionId: upload.collectionId,
            title: staged.originalname, lease: deps.syncLease
        })
    });
    const product = imported.product;
    if (markdown !== null) {
        await (deps.upsertExternalWikiMarkdownPage || upsertExternalWikiMarkdownPage)({
            sourceId: source.id, documentId: product?.id, canonicalUri, markdown
        }, { ...deps, assertCurrent: trx => assertSyncLease(trx, deps.syncLease) });
    }
    const needsIndex = !current || ['processing', 'error'].includes(existing.latest_status);
    const enqueueResult = needsIndex ? await schedule({ docId: imported.docId, userId: source.user_id, user: actor, priority: 10 }) : null;
    return { action: current ? 'skipped' : existing ? 'changed' : 'created', queued: Boolean(enqueueResult?.started), product, imported };
}

async function archiveMissingSourceDocuments(source, seenUris, { enabled = false, expectedDocuments = null, lease = null } = {}) {
    if (!enabled) return 0;
    const existing = expectedDocuments || await listSourceDocuments(source.id);
    let archived = 0;
    const timestamp = getBeijingTimestamp();
    for (const document of existing) {
        if (seenUris.has(String(document.canonical_uri || '')) || hasUnmappedSourceIdentity(document)) continue;
        // 删除同步必须同时撤下 legacy 检索投影；仅标记 product 文档会让
        // knowledge_docs 继续参与 RAG，形成“已删除资料仍能回答”的泄露。
        const changedRows = await transaction(async trx => {
            await assertSyncLease(trx, lease);
            const changed = await trx.execute(`
                UPDATE knowledge_documents SET lifecycle_status = 'archived', updated_at = ?
                WHERE id = ? AND source_id = ? AND deleted_at IS NULL AND lifecycle_status != 'archived'
                  AND updated_at IS NOT DISTINCT FROM ? AND current_version_id IS NOT DISTINCT FROM ?
                  AND (SELECT COUNT(*) FROM knowledge_document_versions v WHERE v.document_id = knowledge_documents.id) = ?
            `, [timestamp, document.id, source.id, document.stable_updated_at, document.current_version_id || null, Number(document.version_count || 0)]);
            if (Number(changed || 0) <= 0) return 0;
            await trx.execute(`
                UPDATE knowledge_document_versions
                SET status = 'archived', updated_at = ?
                WHERE document_id = ? AND status = 'published'
            `, [timestamp, document.id]);
            await trx.execute(`
                UPDATE knowledge_docs
                SET is_enabled = 0, lifecycle_status = 'archived', updated_at = ?
                WHERE product_document_id = ? AND deleted_at IS NULL
            `, [timestamp, document.id]);
            await enqueueKnowledgeSourceLifecycleEvent({
                userId: document.owner_user_id, documentId: document.id, legacyDocId: document.legacy_doc_id,
                eventType: 'source_deleted', payload: { reason: 'source_sync_deleted' }
            }, { trx });
            return Number(changed || 0);
        });
        if (Number(changedRows || 0) > 0) {
            archived += 1;
        }
    }
    return archived;
}

function hasUnmappedSourceIdentity(document) {
    return /^uploads\/knowledge_docs\//u.test(String(document.canonical_uri || ''));
}

async function recoverLocalSourceIdentity({ source, file, hash, existing, duplicateNames, lease }) {
    if (duplicateNames.has(file.name)) return null;
    const matching = existing.filter(document => hasUnmappedSourceIdentity(document) && document.title === file.name
        && document.lifecycle_status === 'published' && document.current_source_hash === hash);
    if (matching.length !== 1) return null;
    const document = matching[0];
    const recovered = await transaction(async trx => {
        await assertSyncLease(trx, lease);
        return trx.queryOne(`UPDATE knowledge_documents target SET canonical_uri = ?, updated_at = NOW()
            WHERE target.id = ? AND target.source_id = ? AND target.canonical_uri = ? AND target.deleted_at IS NULL
              AND target.current_version_id IS NOT DISTINCT FROM ? AND target.updated_at IS NOT DISTINCT FROM ?
              AND NOT EXISTS (SELECT 1 FROM knowledge_documents other WHERE other.source_id = target.source_id
                  AND other.canonical_uri = ? AND other.deleted_at IS NULL)
            RETURNING updated_at::text AS stable_updated_at`, [file.canonicalUri, document.id, source.id, document.canonical_uri,
            document.current_version_id, document.stable_updated_at, file.canonicalUri]);
    });
    if (!recovered) return null;
    Object.assign(document, recovered, { canonical_uri: file.canonicalUri });
    return document;
}

function canArchiveMissing(existing, seen, complete, enabled) {
    if (!enabled || !complete) return false;
    const total = existing.length;
    const missing = existing.filter(document => !seen.has(String(document.canonical_uri || ''))).length;
    return missing < 5 || missing / Math.max(total, 1) <= 0.2;
}

function buildDeletionPreview(source, existing, seen, externalPages = []) {
    const missing = existing.filter(item => item.lifecycle_status !== 'archived' && !seen.has(String(item.canonical_uri || '')))
        .sort((a, b) => Number(a.id) - Number(b.id));
    const missingPages = externalPages.filter(item => !seen.has(String(item.canonical_uri || ''))).sort((a, b) => Number(a.id) - Number(b.id));
    const snapshot = missing.map(item => ({ id: Number(item.id), uri: String(item.canonical_uri || ''), updatedAt: item.stable_updated_at ?? item.updated_at, versionId: item.current_version_id || null, versionCount: Number(item.version_count || 0) }));
    const pageSnapshot = missingPages.map(item => ({ id: Number(item.id), uri: String(item.canonical_uri || ''), updatedAt: item.stable_updated_at ?? item.updated_at, hash: item.content_hash }));
    const items = [...missing.map(item => ({ id: Number(item.id), title: String(item.title || '未命名').slice(0, 255), type: 'document' })), ...missingPages.map(item => ({ id: Number(item.id), title: String(item.title || '未命名').slice(0, 255), type: 'wiki' }))];
    return {
        snapshotHash: crypto.createHash('sha256').update(JSON.stringify({ sourceId: Number(source.id), config: source.config_json, missing: snapshot, pages: pageSnapshot })).digest('hex'),
        count: items.length, documentCount: missing.length, wikiPageCount: missingPages.length,
        documents: items.slice(0, 50), truncated: items.length > 50
    };
}

async function resolveDeletionProtection({ source, existing, seen, scanComplete, enabled, approvalId, actor, approvalActor = null, externalPages = [] }) {
    const unresolvedIdentityCount = existing.filter(hasUnmappedSourceIdentity).length;
    if (enabled && unresolvedIdentityCount) return { allowed: false, preview: null, approvalRejected: Boolean(approvalId), unresolvedIdentityCount };
    const active = existing.filter(item => item.lifecycle_status !== 'archived');
    const allowed = canArchiveMissing(active, seen, scanComplete, enabled) && canArchiveMissing(externalPages, seen, scanComplete, enabled);
    if (!enabled || !scanComplete) return { allowed: false, preview: null, approvalRejected: Boolean(approvalId) };
    if (allowed && !approvalId) return { allowed: true, preview: null };
    const preview = buildDeletionPreview(source, active, seen, externalPages);
    const approver = approvalActor || actor;
    if (approvalId && isSuperAdmin(approver)) {
        const consumed = await deletionApprovals.claim({ id: normalizeId(approvalId), sourceId: source.id, snapshotHash: preview.snapshotHash, userId: approver.id });
        if (consumed) return { allowed: true, preview, approved: true };
    }
    return { allowed: false, preview, approvalRejected: Boolean(approvalId) };
}

async function approveKnowledgeSourceDeletion({ sourceId, runId, user }) {
    if (!isSuperAdmin(user)) { const error = new Error('仅系统管理员可审批数据源删除。'); error.status = 403; throw error; }
    const source = await findSourceForUser(sourceId, user);
    if (!source) return null;
    const run = await queryOne('SELECT * FROM knowledge_source_sync_runs WHERE id = ? AND source_id = ?', [normalizeId(runId), source.id]);
    const result = parseJson(run?.summary_json, {});
    const preview = result.deletionPreview;
    if (run?.status !== 'partial' || result.scanComplete !== true || !result.deletionBlocked || !preview || preview.truncated || !preview.count || !/^[a-f0-9]{64}$/.test(String(preview.snapshotHash || ''))) {
        const error = new Error('删除预览不完整、已失效或超过可审批范围，请重新同步并核对。'); error.status = 409; throw error;
    }
    const approval = await deletionApprovals.approve({ sourceId: source.id, runId: run.id, snapshotHash: preview.snapshotHash, userId: user.id });
    if (!approval) { const error = new Error('该同步记录已有审批，请重新同步并生成新预览。'); error.status = 409; throw error; }
    return { id: Number(approval.id), expiresAt: approval.expires_at, count: preview.count };
}

async function syncLocalDirectorySource(source, actor, deps = {}, approvalId = null) {
    if (!isAdmin(actor)) {
        throw Object.assign(new Error('本地目录与外部 Wiki 数据源仅管理员可执行同步。'), { status: 403 });
    }
    const env = deps.env || process.env;
    const config = normalizeLocalDirectoryConfig(parseJson(source.config_json), { env });
    const fsPromises = deps.fsPromises || fs.promises;
    const realRoot = await fsPromises.realpath(config.rootPath);
    assertKnowledgeSourcePathAllowed(config.rootPath, { env });
    const files = await walkDirectory(config.rootPath, config, { fsPromises });
    const existing = await listSourceDocuments(source.id);
    const byUri = new Map(existing.map(document => [String(document.canonical_uri || ''), document]));
    const names = new Set();
    const duplicateNames = new Set();
    for (const file of files) {
        if (names.has(file.name)) duplicateNames.add(file.name);
        names.add(file.name);
    }
    const seen = new Set();
    let created = 0;
    let changed = 0;
    let skipped = 0;
    let queued = 0;
    let identitiesRecovered = 0;
    const failures = [];

    for (const file of files) {
        deps.signal?.throwIfAborted();
        seen.add(file.canonicalUri);
        let current = byUri.get(file.canonicalUri);
        let staged = null;
        let handle = null;
        try {
            handle = await openLocalSource(file, realRoot, fsPromises);
            const { size } = await handle.stat();
            if (size === 0) throw new Error('源文件没有正文，请补充后重新同步。');
            const read = () => handle.createReadStream({ autoClose: false, start: 0, end: size - 1, signal: deps.signal });
            const digest = await hashSourceStream(read());
            if (!current && files.scanComplete) {
                current = await recoverLocalSourceIdentity({ source, file, hash: digest, existing, duplicateNames, lease: deps.syncLease });
                if (current) identitiesRecovered += 1;
            }
            if (currentSourceItem(current, digest) && source.kind !== 'wiki_markdown' && !['error', 'processing'].includes(current.latest_status)) {
                skipped += 1;
                continue;
            }
            staged = await stageSourceFile({ ...file, size }, read(), { fsPromises, signal: deps.signal });
            if (!await verifyUploadedMagic(staged)) throw new Error('本地来源文件格式与内容不匹配。');
            const stagedDigest = await hashSourceStream(fs.createReadStream(staged.path, { signal: deps.signal }));
            if (digest !== stagedDigest) throw new Error('扫描期间文件内容已变化，请重新同步。');
            const result = await importSourceItem({
                source,
                actor,
                canonicalUri: file.canonicalUri,
                sourceHash: stagedDigest,
                staged,
                existing: current,
                deps
            });
            if (result.queued) queued += 1;
            if (result.action === 'changed') changed += 1;
            if (result.action === 'created') created += 1;
            if (result.action === 'skipped') skipped += 1;
        } catch (error) {
            failures.push({ path: file.canonicalUri, error: String(error.message || error).slice(0, 500) });
        } finally {
            if (handle) await handle.close().catch(() => {});
            if (staged?.path) await fsPromises.rm(staged.path, { force: true }).catch(() => {});
        }
    }

    const scanComplete = files.scanComplete && failures.length === 0;
    const externalPages = source.kind === 'wiki_markdown' ? await (deps.listActiveExternalWikiPages || listActiveExternalWikiPages)(source.id) : [];
    const decision = await resolveDeletionProtection({ source, existing, seen, scanComplete, enabled: config.syncDeletes, approvalId, actor, approvalActor: deps.approvalActor, externalPages });
    const deletionAllowed = decision.allowed;
    const archived = await archiveMissingSourceDocuments(source, seen, { enabled: deletionAllowed, expectedDocuments: existing, lease: deps.syncLease });
    const missingPages = externalPages.filter(page => !seen.has(String(page.canonical_uri || '')));
    const archivedWikiPages = source.kind === 'wiki_markdown' && deletionAllowed
        ? await (deps.archiveSelectedExternalWikiPages || archiveSelectedExternalWikiPages)(source.id, missingPages, { ...deps, assertCurrent: trx => assertSyncLease(trx, deps.syncLease) })
        : 0;
    return { kind: source.kind, scanned: files.length, scanComplete, deletionBlocked: config.syncDeletes && (!deletionAllowed || (decision.approved && (archived !== decision.preview.documentCount || archivedWikiPages !== decision.preview.wikiPageCount))), deletionPreview: decision.preview, unresolvedIdentityCount: decision.unresolvedIdentityCount || 0, identitiesRecovered, approvalRejected: decision.approvalRejected, created, changed, skipped, queued, archived, archivedWikiPages, failures: failures.slice(0, 50), cursor: JSON.stringify({ scannedAt: getBeijingTimestamp(), files: files.length }) };
}

function resolveManifestUrl(config) {
    const base = new URL(config.url);
    try {
        const manifest = config.manifestPath ? new URL(config.manifestPath, base) : base;
        if (manifest.origin === base.origin && !manifest.username && !manifest.password) return manifest.toString();
    } catch (_) { /* 下方统一返回配置错误。 */ }
    throw Object.assign(new Error('清单地址必须与数据源同源，且不能包含内嵌凭据。'), { status: 400 });
}

function normalizeRemoteManifestItems(payload, sourceUrl) {
    const rawItems = Array.isArray(payload) ? payload : (Array.isArray(payload?.items) ? payload.items : []);
    return rawItems.slice(0, readTypedEnv('KNOWLEDGE_SOURCE_MAX_FILES')).map((item, index) => {
        const content = String(item?.content ?? item?.text ?? '').trim();
        const title = String(item?.title ?? item?.name ?? `内网资料 ${index + 1}`).trim().slice(0, 255);
        const id = String(item?.id ?? item?.uri ?? index + 1).trim().slice(0, 300);
        const canonicalUri = String(item?.uri || `${sourceUrl}#${encodeURIComponent(id)}`).trim().slice(0, 2000);
        const downloadUrl = String(item?.url || item?.downloadUrl || item?.download_url || '').trim();
        return { title, content, downloadUrl, canonicalUri, hash: content ? crypto.createHash('sha256').update(content).digest('hex') : '' };
    }).filter(item => item.title && (item.content || item.downloadUrl) && item.canonicalUri);
}

async function stageRemoteFile(item, actor, deps = {}) {
    if (item.content) {
        const staged = await stageSourceText({ name: item.title, content: item.content });
        return { staged, hash: item.hash };
    }
    let parsedDownloadUrl;
    try {
        parsedDownloadUrl = new URL(item.downloadUrl);
    } catch (_error) {
        throw new Error('内网文件下载地址格式无效。');
    }
    if (!['http:', 'https:'].includes(parsedDownloadUrl.protocol) || parsedDownloadUrl.username || parsedDownloadUrl.password) {
        throw new Error('内网文件下载地址必须是不含凭据的 HTTP/HTTPS 链接。');
    }
    if (deps.expectedOrigin && parsedDownloadUrl.origin !== deps.expectedOrigin) {
        throw new Error('清单文件下载地址与数据源不同源，已拒绝跨源抓取。');
    }
    const get = deps.safeJsonGet || safeJsonGet;
    await assertSafeMcpOutboundUrl(parsedDownloadUrl.toString(), actor);
    const response = await get(parsedDownloadUrl.toString(), {
        user: actor,
        assertUrl: assertSafeMcpOutboundUrl,
        headers: item.headers || {},
        createAgents: targetUser => createSafeHttpAgentsForUser(targetUser, {
            allowPrivateEnv: 'ALLOW_PRIVATE_MCP_URLS',
            allowExplicitLoopbackForAdmin: deps.allowExplicitLoopback === true
        }),
        responseType: 'arraybuffer',
        timeout: 30000,
        signal: deps.signal,
        maxContentLength: getKnowledgeLimits().uploadMaxBytes,
        maxBodyLength: getKnowledgeLimits().uploadMaxBytes,
        validateStatus: status => status >= 200 && status < 300
    });
    const bytes = Buffer.from(response.data || []);
    if (!bytes.length || bytes.length > getKnowledgeLimits().uploadMaxBytes) throw new Error('内网文件下载为空或超过知识库文件大小上限。');
    const ext = path.extname(parsedDownloadUrl.pathname).toLowerCase();
    const safeExt = SUPPORTED_EXTENSIONS.has(ext) ? ext : '.bin';
    if (!SUPPORTED_EXTENSIONS.has(safeExt)) throw new Error('内网下载文件格式不受支持。');
    const stageRoot = knowledgeSourceStageRoot;
    await fs.promises.mkdir(stageRoot, { recursive: true });
    const target = path.join(stageRoot, `${crypto.randomUUID()}${safeExt}`);
    await fs.promises.writeFile(target, bytes);
    return {
        staged: {
            path: target,
            originalname: item.title.endsWith(safeExt) ? item.title : `${item.title}${safeExt}`,
            mimetype: 'application/octet-stream',
            size: bytes.length
        },
        hash: crypto.createHash('sha256').update(bytes).digest('hex')
    };
}

async function syncWebdavSource(source, actor, deps = {}, approvalId = null) {
    if (!isAdmin(actor)) throw Object.assign(new Error('WebDAV 数据源仅管理员可执行同步。'), { status: 403 });
    const config = normalizeSourceConfig('webdav', parseJson(source.config_json));
    const previousCursor = parseJson(source.sync_cursor, {});
    const scopeHash = require('./knowledge-webdav').webdavScopeFingerprint(config);
    const sameScope = previousCursor.webdavScopeHash === scopeHash;
    const list = deps.listWebdavFiles || require('./knowledge-webdav').listWebdavFiles;
    const result = await list(config, actor, deps);
    const existing = new Map((await listSourceDocuments(source.id)).map(document => [String(document.canonical_uri || ''), document]));
    const stats = { kind: 'webdav', scanned: result.items.length, scanComplete: result.complete, created: 0, changed: 0, skipped: 0, queued: 0, archived: 0, failures: [] };
    const seen = new Set(result.items.map(item => item.canonicalUri));
    const isWithinScope = require('./knowledge-webdav').isWithinWebdavScope;
    const scopedExisting = [...existing.values()].filter(item => isWithinScope(item.canonical_uri, config));
    const processed = new Set();
    for (const item of result.items) {
        deps.signal?.throwIfAborted();
        if (processed.has(item.canonicalUri)) { stats.failures.push({ error: '来源清单存在重复标识。' }); continue; }
        processed.add(item.canonicalUri);
        let staged = null;
        try {
            const remote = await stageRemoteFile(item, actor, deps);
            staged = remote.staged;
            if (!await verifyUploadedMagic(staged)) throw new Error('WebDAV 文件格式与内容不匹配。');
            const imported = await importSourceItem({ source, actor, canonicalUri: item.canonicalUri, sourceHash: remote.hash, staged, existing: existing.get(item.canonicalUri), deps });
            if (imported.action === 'created') stats.created++;
            if (imported.action === 'changed') stats.changed++;
            if (imported.action === 'skipped') stats.skipped++;
            if (imported.queued) stats.queued++;
        } catch (error) {
            stats.failures.push({ path: item.canonicalUri, error: String(error.message || error).slice(0, 500) });
        } finally {
            if (staged?.path) await fs.promises.rm(staged.path, { force: true }).catch(() => {});
        }
    }
    stats.scanComplete = stats.scanComplete && stats.failures.length === 0;
    const decision = await resolveDeletionProtection({ source, existing: scopedExisting, seen, scanComplete: stats.scanComplete && sameScope, enabled: config.syncDeletes, approvalId, actor, approvalActor: deps.approvalActor });
    stats.deletionPreview = decision.preview;
    stats.unresolvedIdentityCount = decision.unresolvedIdentityCount || 0;
    stats.approvalRejected = decision.approvalRejected;
    stats.deletionBlocked = config.syncDeletes && !decision.allowed;
    stats.archived = await archiveMissingSourceDocuments(source, seen, { enabled: decision.allowed, expectedDocuments: scopedExisting, lease: deps.syncLease });
    if (decision.approved && stats.archived !== decision.preview.documentCount) stats.deletionBlocked = true;
    stats.scopeChanged = !sameScope;
    stats.outsideScope = existing.size - scopedExisting.length;
    stats.cursor = JSON.stringify({ syncedAt: getBeijingTimestamp(), files: result.items.length,
        webdavScopeHash: stats.scanComplete ? scopeHash : previousCursor.webdavScopeHash || '' });
    return stats;
}

async function syncHttpManifestSource(source, actor, deps = {}, approvalId = null) {
    if (!isAdmin(actor)) {
        throw Object.assign(new Error('局域网 HTTP 与内部 API 数据源仅管理员可执行同步。'), { status: 403 });
    }
    const config = normalizeSourceConfig(source.kind, parseJson(source.config_json));
    await assertSafeMcpOutboundUrl(config.url, actor);
    const cursor = parseJson(source.sync_cursor, {});
    const headers = cursor.etag && !approvalId ? { 'If-None-Match': String(cursor.etag).slice(0, 500) } : {};
    const authHeaders = {};
    if (!config.crawl && config.credentialRef) {
        const credential = await resolveCredentialSecret(config.credentialRef, actor);
        if (!credential) {
            const error = new Error('指定的数据源凭据引用不存在或无权使用。');
            error.status = 403;
            throw error;
        }
        const headerName = config.credentialHeader || 'Authorization';
        const headerVal = `${config.credentialPrefix ? `${config.credentialPrefix} ` : ''}${credential.value}`.trim();
        headers[headerName] = headerVal;
        authHeaders[headerName] = headerVal;
    }
    const url = resolveManifestUrl(config);
    const sourceOrigin = new URL(url).origin;
    const get = deps.safeJsonGet || safeJsonGet;
    const crawlPages = deps.crawlKnowledgePages || require('./knowledge-web-crawler').crawlKnowledgePages;
    const response = config.crawl ? { status: 200, headers: {}, data: await crawlPages(config.crawl, actor, { signal: deps.signal }) } : await get(url, {
        user: actor,
        assertUrl: assertSafeMcpOutboundUrl,
        createAgents: targetUser => createSafeHttpAgentsForUser(targetUser, { allowPrivateEnv: 'ALLOW_PRIVATE_MCP_URLS', allowExplicitLoopbackForAdmin: true }),
        headers,
        timeout: 30000,
        signal: deps.signal,
        maxContentLength: 16 * 1024 * 1024,
        validateStatus: status => (status >= 200 && status < 300) || status === 304
    });
    if (response.status === 304) {
        return { kind: source.kind, scanned: 0, created: 0, changed: 0, skipped: 0, queued: 0, archived: 0, approvalRejected: Boolean(approvalId), deletionBlocked: Boolean(approvalId), failures: [], cursor: JSON.stringify({ ...cursor, syncedAt: getBeijingTimestamp(), notModified: true }) };
    }
    const items = normalizeRemoteManifestItems(response.data, url);
    const rawItems = Array.isArray(response.data) ? response.data : response.data?.items;
    const manifestComplete = response.data?.complete === true && Array.isArray(rawItems) && rawItems.length === items.length
        && rawItems.length <= readTypedEnv('KNOWLEDGE_SOURCE_MAX_FILES')
        && !response.data?.next && !response.data?.nextPage && !response.data?.nextCursor
        && response.data?.truncated !== true && response.data?.complete !== false;
    const existing = new Map((await listSourceDocuments(source.id)).map(document => [String(document.canonical_uri || ''), document]));
    const seen = new Set();
    const stats = { kind: source.kind, scanned: items.length, created: 0, changed: 0, skipped: 0, queued: 0, archived: 0, skippedPages: Number(response.data?.skippedPages || 0), failures: [] };
    for (const item of items) {
        deps.signal?.throwIfAborted();
        if (seen.has(item.canonicalUri)) { stats.failures.push({ error: '来源清单存在重复标识。' }); continue; }
        seen.add(item.canonicalUri);
        let staged = null;
        try {
            const downloadItem = (!item.content && item.downloadUrl && Object.keys(authHeaders).length)
                ? { ...item, headers: { ...authHeaders, ...(item.headers || {}) } }
                : item;
            const remote = await stageRemoteFile(downloadItem, actor, {
                ...deps,
                expectedOrigin: sourceOrigin,
                allowExplicitLoopback: isAdmin(actor)
            });
            staged = remote.staged;
            if (!item.content && !await verifyUploadedMagic(staged)) throw new Error('内网下载文件格式与内容不匹配。');
            const result = await importSourceItem({ source, actor, canonicalUri: item.canonicalUri, sourceHash: remote.hash, staged, existing: existing.get(item.canonicalUri), deps });
            if (result.action === 'created') stats.created += 1;
            if (result.action === 'changed') stats.changed += 1;
            if (result.action === 'skipped') stats.skipped += 1;
            if (result.queued) stats.queued += 1;
        } catch (error) {
            stats.failures.push({ path: item.canonicalUri, error: String(error.message || error).slice(0, 500) });
        } finally {
            if (staged?.path) await fs.promises.rm(staged.path, { force: true }).catch(() => {});
        }
    }
    // 抓取可走完发现范围，删除仍只接受权威完整清单。
    stats.scanComplete = manifestComplete && stats.failures.length === 0;
    stats.deletionSupported = !config.crawl;
    const decision = await resolveDeletionProtection({ source, existing: [...existing.values()], seen, scanComplete: stats.scanComplete, enabled: !config.crawl && normalizeBool(config.syncDeletes, false), approvalId, actor, approvalActor: deps.approvalActor });
    const deletionAllowed = decision.allowed;
    stats.deletionPreview = decision.preview;
    stats.unresolvedIdentityCount = decision.unresolvedIdentityCount || 0;
    stats.approvalRejected = decision.approvalRejected;
    stats.deletionBlocked = !config.crawl && normalizeBool(config.syncDeletes, false) && !deletionAllowed;
    stats.archived = await archiveMissingSourceDocuments(source, seen, { enabled: deletionAllowed, expectedDocuments: [...existing.values()], lease: deps.syncLease });
    if (decision.approved && stats.archived !== decision.preview.count) stats.deletionBlocked = true;
    stats.cursor = JSON.stringify({ syncedAt: getBeijingTimestamp(), items: items.length, etag: stats.failures.length === 0 ? String(response.headers?.etag || '').slice(0, 500) : '', target: sourceOrigin });
    return stats;
}

async function syncDatabaseSource(source, actor, deps = {}, approvalId = null) {
    if (!isAdmin(actor)) {
        const error = new Error('数据库知识来源仅管理员可执行同步。');
        error.status = 403;
        throw error;
    }
    const config = normalizeSourceConfig('database', parseJson(source.config_json));
    const connectionId = config.connectionId;
    const queryTemplate = await getApprovedKnowledgeDatabaseQueryTemplate(config.queryTemplateId, connectionId);
    if (!queryTemplate) {
        const error = new Error('数据库知识来源引用的查询模板不存在、未批准或已停用。');
        error.status = 409;
        error.code = 'KNOWLEDGE_DATABASE_TEMPLATE_UNAVAILABLE';
        throw error;
    }
    const server = await queryOne("SELECT id, user_id FROM mcp_servers WHERE id = ? AND status != 'deleted'", [connectionId]);
    if (!server || (!isSuperAdmin(actor) && Number(server.user_id) !== Number(actor.id))) {
        const error = new Error('数据库连接不存在或无权作为知识来源。');
        error.status = 404;
        throw error;
    }
    const connection = await getDatabaseConnectionForServerAsync(connectionId, { includeSecret: true });
    if (!connection) throw new Error('数据库连接配置不存在。');
    const executeTool = deps.executeDatabaseConnectionTool || executeDatabaseConnectionTool;
    const result = await executeTool(connection, 'db.run_readonly_query', { sql: queryTemplate.sql, limit: 1000 });
    const rows = Array.isArray(result?.rows) ? result.rows : [];
    const items = rows.map((row, index) => {
        const title = String(row?.[queryTemplate.titleField] || `数据库资料 ${index + 1}`).trim().slice(0, 255);
        const content = String(row?.[queryTemplate.contentField] ?? '').trim();
        const watermark = String(row?.[queryTemplate.watermarkField] ?? '');
        const canonicalUri = `db://${encodeURIComponent(connectionId)}/${encodeURIComponent(String(row?.id ?? index + 1))}`;
        return { title, content, canonicalUri, hash: crypto.createHash('sha256').update(`${watermark}\n${content}`).digest('hex') };
    }).filter(item => item.title && item.content);
    const existing = new Map((await listSourceDocuments(source.id)).map(document => [String(document.canonical_uri || ''), document]));
    const seen = new Set();
    const stats = { kind: 'database', scanned: items.length, created: 0, changed: 0, skipped: 0, queued: 0, archived: 0, failures: [] };
    for (const item of items) {
        deps.signal?.throwIfAborted();
        if (seen.has(item.canonicalUri)) { stats.failures.push({ error: '来源清单存在重复标识。' }); continue; }
        seen.add(item.canonicalUri);
        let staged = null;
        try {
            staged = await stageSourceText({ name: item.title, content: item.content });
            const imported = await importSourceItem({ source, actor, canonicalUri: item.canonicalUri, sourceHash: item.hash, staged, existing: existing.get(item.canonicalUri), deps });
            if (imported.action === 'created') stats.created += 1;
            if (imported.action === 'changed') stats.changed += 1;
            if (imported.action === 'skipped') stats.skipped += 1;
            if (imported.queued) stats.queued += 1;
        } catch (error) {
            stats.failures.push({ path: item.canonicalUri, error: String(error.message || error).slice(0, 500) });
        } finally {
            if (staged?.path) await fs.promises.rm(staged.path, { force: true }).catch(() => {});
        }
    }
    const queryComplete = result?.complete === true || result?.truncated === false;
    stats.scanComplete = queryComplete && rows.length < 1000 && result?.truncated !== true && stats.failures.length === 0
        && rows.every(row => row?.id != null) && items.length === rows.length && new Set(items.map(item => item.canonicalUri)).size === items.length;
    const decision = await resolveDeletionProtection({ source, existing: [...existing.values()], seen, scanComplete: stats.scanComplete, enabled: normalizeBool(config.syncDeletes, false), approvalId, actor, approvalActor: deps.approvalActor });
    const deletionAllowed = decision.allowed;
    stats.deletionPreview = decision.preview;
    stats.unresolvedIdentityCount = decision.unresolvedIdentityCount || 0;
    stats.approvalRejected = decision.approvalRejected;
    stats.deletionBlocked = normalizeBool(config.syncDeletes, false) && !deletionAllowed;
    stats.archived = await archiveMissingSourceDocuments(source, seen, { enabled: deletionAllowed, expectedDocuments: [...existing.values()], lease: deps.syncLease });
    if (decision.approved && stats.archived !== decision.preview.count) stats.deletionBlocked = true;
    stats.cursor = JSON.stringify({ syncedAt: getBeijingTimestamp(), rows: items.length, queryTemplateId: queryTemplate.id });
    return stats;
}

async function enqueueKnowledgeSourceSync({ sourceId, user, triggerType = 'manual', approvalId = null }) {
    const source = await findSourceForUser(sourceId, user);
    if (!source) return null;
    if (approvalId && !isSuperAdmin(user)) throw Object.assign(new Error('仅系统管理员可使用删除审批。'), { status: 403 });
    if (!['local_dir', 'wiki_markdown', 'lan_http', 'internal_api', 'database', 'webdav'].includes(source.kind)) {
        throw Object.assign(new Error('此类型的数据源不支持主动同步。'), { status: 409 });
    }
    const row = await enqueueSyncRun({ sourceId: source.id, userId: user.id, triggerType, approvalId: normalizeId(approvalId) });
    return { id: Number(row.id), runId: Number(row.id), sourceId: Number(source.id), status: row.status, kind: source.kind };
}

async function runKnowledgeSourceSync({ runId = null, deps = {} } = {}) {
    const run = await claimSyncRun(runId);
    if (!run) return null;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60 * 1000), ...(deps.signal ? [deps.signal] : [])]);
    let renewing = false;
    const heartbeat = setInterval(() => {
        if (renewing) return;
        renewing = true;
        void refreshSyncLease(run).then(changed => {
            if (!changed) controller.abort(new Error('同步执行权已失效。'));
        }).catch(error => controller.abort(error)).finally(() => { renewing = false; });
    }, 20_000);
    heartbeat.unref?.();
    try {
        const initiator = await queryOne("SELECT id, username, role, unit FROM users WHERE id = ? AND deleted_at IS NULL AND status = 'active'", [run.initiated_by_user]);
        const source = initiator && await findSourceForUser(run.source_id, initiator);
        if (!source || source.status !== 'active') throw new Error('数据源已暂停，或发起者已失去访问权限。');
        if (run.approval_id && !isSuperAdmin(initiator)) throw new Error('发起者已失去删除审批权限。');
        // 凭据解析与数据库连接校验必须以数据源所有者身份执行，防止超级管理员代跑时越权带入自身凭据或连接（Confused Deputy）。
        const sourceOwner = Number(source.user_id) === Number(initiator.id)
            ? initiator
            : await queryOne("SELECT id, username, role, unit FROM users WHERE id = ? AND deleted_at IS NULL AND status = 'active'", [source.user_id]);
        if (!sourceOwner) throw new Error('数据源所属账号不可用，无法执行同步。');
        const options = { ...deps, syncLease: run, signal, approvalActor: initiator };
        const approvalId = run.approval_id;
        let result;
        if (source.kind === 'local_dir' || source.kind === 'wiki_markdown') result = await syncLocalDirectorySource(source, sourceOwner, options, approvalId);
        else if (source.kind === 'lan_http' || source.kind === 'internal_api') result = await syncHttpManifestSource(source, sourceOwner, options, approvalId);
        else if (source.kind === 'database') result = await syncDatabaseSource(source, sourceOwner, options, approvalId);
        else if (source.kind === 'webdav') result = await syncWebdavSource(source, sourceOwner, options, approvalId);
        else throw new Error('此类型的数据源不支持主动同步。');
        signal.throwIfAborted();
        const partial = Boolean(result.failures?.length || result.scanComplete === false || result.deletionBlocked);
        const status = partial ? 'partial' : 'completed';
        await transaction(async trx => {
            await assertSyncLease(trx, run);
            await trx.execute(`UPDATE knowledge_sources SET sync_cursor = ?, last_sync_at = NOW(), last_error = ?, updated_at = NOW() WHERE id = ?`, [
                result.cursor || '', partial ? '同步有未完成项目，请查看同步记录。' : '', source.id
            ]);
            await trx.execute(`UPDATE knowledge_source_sync_runs SET status = ?, summary_json = ?, completed_at = NOW(),
                updated_at = NOW(), lease_id = NULL, lease_until = NULL WHERE id = ?`, [status, JSON.stringify(result), run.id]);
        });
        return { sourceId: Number(source.id), runId: Number(run.id), status, ...result };
    } catch (error) {
        const message = signal.aborted ? '同步已停止，请重新发起并查看资料状态。' : '同步执行失败，请检查来源配置和服务状态后重试。';
        await transaction(async trx => {
            await trx.queryOne('SELECT id FROM knowledge_sources WHERE id = ? FOR UPDATE', [run.source_id]);
            if (!await lockSyncLease(trx, run)) return;
            await trx.execute('UPDATE knowledge_sources SET last_error = ?, last_sync_at = NOW(), updated_at = NOW() WHERE id = ?', [message, run.source_id]);
            await trx.execute(`UPDATE knowledge_source_sync_runs SET status = 'failed', error_message = ?, completed_at = NOW(),
                updated_at = NOW(), lease_id = NULL, lease_until = NULL WHERE id = ?`, [message, run.id]);
        });
        throw error;
    } finally {
        clearInterval(heartbeat);
    }
}

async function syncKnowledgeSource(options) {
    const queued = await enqueueKnowledgeSourceSync(options);
    return queued && runKnowledgeSourceSync({ runId: queued.runId, deps: options.deps });
}

async function syncScheduledKnowledgeSources({ limit = 20 } = {}) {
    await pruneExpiredSourceStageFiles().catch(error => require('../logger').logger.warn({ code: error.code }, '知识库同步暂存清理失败'));
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 20, 100));
    const rows = await query(`
        SELECT source.id, owner.id AS user_id, owner.username, owner.role, owner.unit
        FROM knowledge_sources source
        JOIN users owner ON owner.id = source.user_id AND owner.deleted_at IS NULL AND owner.status = 'active'
        WHERE source.deleted_at IS NULL AND source.status = 'active'
          AND source.sync_mode IN ('scheduled', 'watch')
          AND source.kind IN ('local_dir', 'wiki_markdown', 'lan_http', 'internal_api', 'database', 'webdav')
        ORDER BY COALESCE(source.last_sync_at, source.created_at) ASC, source.id ASC
        LIMIT ?
    `, [safeLimit]);
    let started = 0;
    let skipped = 0;
    const failures = [];
    for (const row of rows) {
        try {
            await enqueueKnowledgeSourceSync({
                sourceId: row.id,
                user: { id: row.user_id, username: row.username, role: row.role, unit: row.unit },
                triggerType: 'scheduled'
            });
            started += 1;
        } catch (error) {
            if (error?.code === 'KNOWLEDGE_SOURCE_SYNC_RUNNING') skipped += 1;
            else failures.push({ sourceId: Number(row.id), error: String(error.message || error).slice(0, 500) });
        }
    }
    return { scanned: rows.length, started, skipped, failures };
}

function createKnowledgeSourceSyncScheduler({
    intervalMs = readTypedEnv('KNOWLEDGE_SOURCE_SCHEDULE_INTERVAL_MS'),
    sync = syncScheduledKnowledgeSources,
    run = null,
    logger = require('../logger').logger,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval
} = {}) {
    let timer = null;
    let workerTimer = null;
    let stopped = false;
    let inFlight = null;
    let controller = null;
    const worker = createDatabasePoll(async () => {
        if (stopped || !run) return;
        controller = new AbortController();
        try { await run({ deps: { signal: controller.signal } }); }
        finally { controller = null; }
    }, (error, info) => logger.warn({ code: error.code, ...info }, '知识库同步任务执行失败'));
    const tick = () => {
        if (stopped || inFlight) return inFlight;
        inFlight = Promise.resolve().then(sync).then(result => {
            if (Number(result.started || 0) > 0 || Number(result.failures?.length || 0) > 0) {
                logger.info({ ...result, failures: result.failures?.length || 0 }, '知识库局域网来源同步轮询完成');
            }
        }).catch(error => logger.warn({ err: error.message }, '知识库局域网来源同步轮询失败'))
            .finally(() => { inFlight = null; });
        return inFlight;
    };
    return {
        async start() {
            if (timer) return;
            stopped = false;
            if (run) {
                workerTimer = setIntervalFn(worker.tick, 1000);
                workerTimer?.unref?.();
                void worker.tick();
            }
            await tick();
            if (stopped) return;
            timer = setIntervalFn(() => { void tick(); }, Math.max(10000, Number(intervalMs) || 300000));
            timer?.unref?.();
        },
        async stop() {
            stopped = true;
            if (timer) clearIntervalFn(timer);
            if (workerTimer) clearIntervalFn(workerTimer);
            timer = null;
            workerTimer = null;
            controller?.abort(new Error('服务正在停止。'));
            if (inFlight) await inFlight;
            await worker.pending();
        },
        tick
    };
}

module.exports = {
    assertKnowledgeSourcePathAllowed,
    listKnowledgeSourceSyncRuns,
    normalizeLocalDirectoryConfig,
    normalizeSourceConfig,
    syncKnowledgeSource,
    enqueueKnowledgeSourceSync,
    runKnowledgeSourceSync,
    createKnowledgeSourceSyncScheduler,
    archiveMissingSourceDocuments,
    canArchiveMissing,
    buildDeletionPreview,
    resolveDeletionProtection,
    approveKnowledgeSourceDeletion,
    walkDirectory
};
