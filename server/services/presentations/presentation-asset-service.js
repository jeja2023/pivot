'use strict';

/** 演示素材的 CAS、访问范围和文稿引用校验。 */
const sharp = require('sharp');
const { readTypedEnv } = require('../../config/env-registry');
const { isAdmin } = require('../../permissions');
const { isVbaFilename, scanVbaSource } = require('./presentation-vba');

const MAX_ASSET_BYTES = readTypedEnv('PIVOT_PRESENTATION_ASSET_MAX_BYTES');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const unzipper = require('unzipper');
const { transaction } = require('../../db/client');
const { matchesUploadedMagic } = require('../../upload');

const MIME_BY_TYPE = {
    image: { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' },
    font: { '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' },
    audio: { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.aac': 'audio/aac', '.m4a': 'audio/mp4' },
    video: { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' },
    attachment: {
        '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pdf': 'application/pdf',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.bas': 'text/plain', '.vba': 'text/plain'
    }
};
const assetSizeLimits = Object.freeze({
    image: MAX_ASSET_BYTES, attachment: MAX_ASSET_BYTES,
    font: 25 * 1024 * 1024, audio: 30 * 1024 * 1024, video: 100 * 1024 * 1024
});
const imageMime = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const officeRoots = { '.pptx': 'ppt/presentation.xml', '.docx': 'word/document.xml', '.xlsx': 'xl/workbook.xml' };

function identifyAsset(file) {
    const extension = path.extname(String(file?.originalname || '')).toLowerCase();
    if (!Buffer.isBuffer(file?.buffer) || !file.buffer.length) return null;
    for (const [type, extensions] of Object.entries(MIME_BY_TYPE)) {
        if (extensions[extension] && matchesUploadedMagic(file.buffer, extension)) return { type, extension, mimeType: extensions[extension] };
    }
    return null;
}

function createPresentationAssetService(deps) {
    const {
        publicError, normalizeDepartmentName, normalizeAssetScope, assetAccessClause, parseJson,
        assertTenantContext, query, queryOne, readBuffer, statObject, putBuffer, incrementRefCount,
        buildCasRef, parseCasRef, getPresentationRow, collectPresentationAssetRefs
    } = deps;

    function inferPresentationAssetType(file) {
        return identifyAsset(file)?.type || '';
    }

    async function inspectAssetContent(file, identity) {
        try {
            if (identity.type === 'image') {
                const metadata = await sharp(file.buffer, { animated: false, limitInputPixels: 48_000_000 }).metadata();
                if (imageMime[metadata.format] !== identity.mimeType || !metadata.width || !metadata.height) throw new Error();
                return { pixelWidth: metadata.width, pixelHeight: metadata.height };
            }
            if (officeRoots[identity.extension]) {
                const archive = await unzipper.Open.buffer(file.buffer);
                const files = archive.files.map(item => item.path.toLowerCase());
                if (!files.includes('[content_types].xml') || !files.includes(officeRoots[identity.extension])
                    || files.some(name => /vba(?:project|data)/iu.test(name) || name.includes('/activex/'))) throw new Error('包含不支持的 Office 对象。');
            }
            if (identity.mimeType.startsWith('text/') || identity.extension === '.json') {
                const text = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
                if (text.includes(String.fromCharCode(0))) throw new Error();
                if (identity.extension === '.json') JSON.parse(text);
            }
            return { pixelWidth: 0, pixelHeight: 0 };
        } catch {
            throw publicError('素材实际内容与文件格式不符，或包含不支持的对象。', 400, 'PRESENTATION_ASSET_CONTENT_INVALID');
        }
    }

    async function uploadPresentationAsset(user, file, options = {}) {
        if (!file?.buffer || !Buffer.isBuffer(file.buffer)) throw publicError('请选择图片素材。', 400, 'PRESENTATION_ASSET_REQUIRED');
        const identity = identifyAsset(file);
        const mimeType = identity?.mimeType;
        const requestedType = String(options.assetType || options.asset_type || '').toLowerCase();
        const inferredType = identity?.type;
        const assetType = requestedType || inferredType;
        if (!assetType || assetType !== inferredType) throw publicError('素材类型或 MIME 不受支持。', 400, 'PRESENTATION_ASSET_TYPE_INVALID');
        if (isVbaFilename(file.originalname)) { const scan = scanVbaSource(file.buffer, file.originalname); if (!scan.allowed) throw publicError('宏/VBA 静态扫描未通过：' + scan.warnings.join('；'), 400, scan.code || 'VBA_RISK_DETECTED'); }
        const maxBytes = assetSizeLimits[assetType];
        if (file.buffer.length > maxBytes) throw publicError('素材超过该类型允许的大小上限。', 413, 'PRESENTATION_ASSET_TOO_LARGE');
        const scope = normalizeAssetScope(options.scope);
        const departmentName = scope === 'department' ? normalizeDepartmentName(options.departmentName || options.department_name || user.unit) : '';
        if (scope !== 'private' && !isAdmin(user)) throw publicError('只有管理员可以上传组织或部门品牌素材。', 403, 'PRESENTATION_ASSET_SCOPE_FORBIDDEN');
        if (scope === 'department' && !departmentName) throw publicError('部门品牌素材必须指定部门。', 400, 'PRESENTATION_ASSET_DEPARTMENT_REQUIRED');
        const tenant = await assertTenantContext(user);
        const dimensions = await inspectAssetContent(file, identity);
        const stored = await putBuffer({ buffer: file.buffer, mimeType, tenantId: tenant.tenantId, ownerUserId: user.id, kind: 'presentation_asset', retentionDays: 365, staged: true });
        const row = await transaction(async trx => {
            const byObject = [tenant.tenantId, user.id, stored.objectId];
            const filename = path.basename(String(file.originalname || '素材').replace(/\\/g, '/')).slice(0, 240);
            const inserted = await trx.queryOne(`
                INSERT INTO presentation_assets (tenant_id,owner_user_id,object_id,filename,mime_type,byte_size,content_digest,asset_type,scope,department_name,pixel_width,pixel_height,created_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NOW()) ON CONFLICT (tenant_id,owner_user_id,object_id) DO NOTHING RETURNING *
            `, [...byObject, filename, mimeType, stored.byteSize, stored.contentDigest, assetType, scope, departmentName, dimensions.pixelWidth, dimensions.pixelHeight]);
            if (inserted) {
                await incrementRefCount(stored.objectId, 1, { executor: trx });
                return inserted;
            }
            return trx.queryOne(`UPDATE presentation_assets SET filename=?,mime_type=?,asset_type=?,scope=?,department_name=?,pixel_width=?,pixel_height=?
                WHERE tenant_id=? AND owner_user_id=? AND object_id=? RETURNING *`,
            [filename, mimeType, assetType, scope, departmentName, dimensions.pixelWidth, dimensions.pixelHeight, ...byObject]);
        });
        return { id: Number(row.id), ref: buildCasRef(stored.objectId), filename: row.filename, mimeType: row.mime_type, byteSize: Number(row.byte_size), contentDigest: row.content_digest, assetType: row.asset_type || 'image', scope: row.scope, departmentName: row.department_name || '', pixelWidth: Number(row.pixel_width || 0), pixelHeight: Number(row.pixel_height || 0), createdAt: row.created_at };
    }

    async function findPresentationAssetForUser(user, objectId) {
        const tenant = await assertTenantContext(user); const access = assetAccessClause(user);
        const row = await queryOne(`SELECT * FROM presentation_assets WHERE object_id = ? AND tenant_id = ? AND deleted_at IS NULL AND ${access.sql} LIMIT 1`, [objectId, tenant.tenantId, ...access.params]);
        return { tenant, row };
    }

    async function publishPresentationAsset(user, ref, options = {}) {
        if (!isAdmin(user)) throw publicError('只有管理员可以发布品牌素材。', 403, 'PRESENTATION_ASSET_SCOPE_FORBIDDEN');
        const objectId = parseCasRef(ref); if (!objectId) throw publicError('品牌素材引用无效。', 400, 'PRESENTATION_ASSET_REF_INVALID');
        const scope = normalizeAssetScope(options.scope); if (scope === 'private') throw publicError('发布品牌素材时必须指定组织或部门范围。', 400, 'PRESENTATION_ASSET_SCOPE_REQUIRED');
        const departmentName = scope === 'department' ? normalizeDepartmentName(options.departmentName || options.department_name || user.unit) : '';
        if (scope === 'department' && !departmentName) throw publicError('部门品牌素材必须指定部门。', 400, 'PRESENTATION_ASSET_DEPARTMENT_REQUIRED');
        const tenant = await assertTenantContext(user);
        const row = await queryOne('UPDATE presentation_assets SET scope = ?, department_name = ? WHERE tenant_id = ? AND owner_user_id = ? AND object_id = ? AND deleted_at IS NULL RETURNING *', [scope, departmentName, tenant.tenantId, user.id, objectId]);
        if (!row) throw publicError('品牌素材不存在或无权发布。', 404, 'PRESENTATION_ASSET_NOT_FOUND');
        return { id: Number(row.id), ref: buildCasRef(row.object_id), filename: row.filename, mimeType: row.mime_type, byteSize: Number(row.byte_size), assetType: row.asset_type || 'image', scope: row.scope, departmentName: row.department_name || '' };
    }

    async function findPresentationAssetForPresentation(user, objectId, presentationId = '') {
        const direct = await findPresentationAssetForUser(user, objectId); if (direct.row || !presentationId) return direct;
        const presentation = await getPresentationRow(user, presentationId, { includeContent: true });
        const trustedRefs = new Set(collectPresentationAssetRefs(parseJson(presentation?.content_json, {})));
        if (!presentation || !trustedRefs.has(buildCasRef(objectId))) return direct;
        const row = await queryOne('SELECT * FROM presentation_assets WHERE object_id = ? AND tenant_id = ? AND deleted_at IS NULL', [objectId, direct.tenant.tenantId]);
        return { ...direct, row };
    }

    function publicAsset(row) {
        return { id: Number(row.id), ref: buildCasRef(row.object_id), filename: row.filename, mimeType: row.mime_type, byteSize: Number(row.byte_size), assetType: row.asset_type || 'image', scope: row.scope, departmentName: row.department_name || '', pixelWidth: Number(row.pixel_width || 0), pixelHeight: Number(row.pixel_height || 0), createdAt: row.created_at };
    }

    async function listPresentationAssets(user, options = {}) {
        const tenant = await assertTenantContext(user); const access = assetAccessClause(user);
        const type = ['image', 'font', 'audio', 'video', 'attachment'].includes(String(options.type || options.assetType || '')) ? String(options.type || options.assetType) : '';
        const search = String(options.search || '').trim().slice(0, 120); const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 80, 200));
        const conditions = ['tenant_id = ?', 'deleted_at IS NULL', access.sql]; const params = [tenant.tenantId, ...access.params];
        if (type) { conditions.push('asset_type = ?'); params.push(type); }
        if (search) { const escaped = search.replace(/[\\%_]/g, char => '\\' + char); conditions.push("filename ILIKE ? ESCAPE '\\'"); params.push('%' + escaped + '%'); }
        return (await query('SELECT * FROM presentation_assets WHERE ' + conditions.join(' AND ') + ' ORDER BY created_at DESC, id DESC LIMIT ?', [...params, limit])).map(publicAsset);
    }

    async function getPresentationAsset(user, assetId, options = {}) {
        const id = Number(assetId);
        if (!Number.isSafeInteger(id) || id < 1) return null;
        const tenant = await assertTenantContext(user); const access = assetAccessClause(user);
        const row = await queryOne(`SELECT * FROM presentation_assets WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL AND ${access.sql} LIMIT 1`, [id, tenant.tenantId, ...access.params]);
        if (!row) return null;
        if (options.metadataOnly === true) return { asset: publicAsset(row) };
        const loaded = await readBuffer({ objectId: row.object_id, tenantId: tenant.tenantId, tenantScoped: true });
        return { asset: publicAsset(row), buffer: loaded.buffer };
    }
    async function accessiblePresentationAssets(user, ids) {
        if (!ids.length) return new Map();
        const tenant = await assertTenantContext(user), access = assetAccessClause(user);
        const rows = await query(`SELECT * FROM presentation_assets WHERE id=ANY(?::bigint[]) AND tenant_id=? AND deleted_at IS NULL AND ${access.sql}`,
            [ids, tenant.tenantId, ...access.params]);
        return new Map(rows.map(row => [String(row.id), publicAsset(row)]));
    }

    async function getPresentationAssetByRef(user, ref, options = {}) {
        const objectId = parseCasRef(ref); if (!objectId) return null;
        const { tenant, row } = await findPresentationAssetForPresentation(user, objectId, options.presentationId || options.presentation_id);
        if (!row) return null; const loaded = await readBuffer({ objectId: row.object_id, tenantId: tenant.tenantId, tenantScoped: true });
        return { asset: publicAsset(row), buffer: loaded.buffer };
    }

    async function resolvePresentationAssets(user, content, options = {}) {
        const tenant = await assertTenantContext(user); const assets = new Map();
        for (const ref of collectPresentationAssetRefs(content)) {
            const objectId = parseCasRef(ref); const { row: asset } = objectId ? await findPresentationAssetForPresentation(user, objectId, options.presentationId || options.presentation_id) : { row: null };
            const object = asset ? await statObject({ objectId: asset.object_id, tenantId: tenant.tenantId }) : null;
            if (!object) throw publicError('演示文稿引用的素材不存在或无权访问。', 403, 'PRESENTATION_ASSET_FORBIDDEN');
            const loaded = await readBuffer({ objectId: asset.object_id, tenantId: tenant.tenantId, tenantScoped: true }); assets.set(ref, { buffer: loaded.buffer, mimeType: loaded.object.mime_type });
        }
        return assets;
    }

    function expectedAssetTypes(content) {
        const expected = new Map(); const add = (ref, type) => { if (ref) expected.set(ref, type); };
        (content.slides || []).forEach(slide => {
            add(slide.background?.imageAssetRef, 'image');
            (slide.elements || []).forEach(element => { if (element.type === 'image') add(element.assetRef, 'image'); if (element.type === 'media') { add(element.assetRef, element.mediaType); add(element.posterAssetRef, 'image'); } if (element.type === 'attachment') add(element.assetRef, 'attachment'); });
            add(content.theme?.fontAssets?.heading, 'font'); add(content.theme?.fontAssets?.body, 'font'); add(content.metadata?.coverAssetRef, 'image');
        });
        return expected;
    }

    async function assertPresentationAssetOwnership(user, content, options = {}) {
        const tenant = await assertTenantContext(user); const trustedRefs = new Set(options.trustedRefs || []);
        for (const [ref, expectedType] of expectedAssetTypes(content)) {
            const objectId = parseCasRef(ref); const access = assetAccessClause(user);
            const asset = objectId ? (trustedRefs.has(ref) ? await queryOne('SELECT asset_type FROM presentation_assets WHERE tenant_id = ? AND object_id = ? AND deleted_at IS NULL', [tenant.tenantId, objectId]) : await queryOne(`SELECT asset_type FROM presentation_assets WHERE tenant_id = ? AND object_id = ? AND deleted_at IS NULL AND ${access.sql}`, [tenant.tenantId, objectId, ...access.params])) : null;
            if (!asset) throw publicError('演示文稿引用了不存在或无权访问的素材。', 403, 'PRESENTATION_ASSET_FORBIDDEN');
            if (String(asset.asset_type || 'image') !== expectedType) throw publicError('素材类型与页面元素不匹配。', 400, 'PRESENTATION_ASSET_TYPE_MISMATCH');
        }
    }

    return { inferPresentationAssetType, uploadPresentationAsset, findPresentationAssetForUser, publishPresentationAsset, findPresentationAssetForPresentation, listPresentationAssets, getPresentationAsset, getPresentationAssetByRef, resolvePresentationAssets, assertPresentationAssetOwnership, accessiblePresentationAssets };
}

module.exports = { createPresentationAssetService, assetSizeLimits };
