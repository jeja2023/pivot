'use strict';

/** 演示文稿、模板、素材、版本和受控导出的业务服务。 */
const crypto = require('crypto');
const path = require('path');
const { Worker } = require('worker_threads');
const { query, queryOne, execute, transaction } = require('../../db/client');
const { getBeijingTimestamp } = require('../../time');
const { canonicalJson } = require('../canonical-json');
const { assertTenantContext } = require('../agent-tenant-context');
const { createStandaloneArtifact, getAgentArtifactForUser } = require('../agent-artifacts');
const { buildCasRef, incrementRefCount, parseCasRef, putBuffer, readBuffer, statObject } = require('../agent-artifact-cas');
const { isAdmin } = require('../../permissions');
const { getBuiltInTemplate, listBuiltInTemplates } = require('./presentation-templates');
const {
    blankCanvasPresentation,
    collectPresentationAssetRefs,
    computePresentationDigest,
    defaultPresentation,
    normalizePresentation,
} = require('./presentation-schema');
const { runPresentationValidation } = require('./presentation-validation');
const { publishPresentationRealtime } = require('./presentation-realtime');
const { createCollabService } = require('./presentation-collab-service');
const { createRemoteService } = require('./presentation-remote-service');
const { createExportService } = require('./presentation-export-service');
const { createPresentationTemplateService } = require('./presentation-template-service');
const { createPresentationAssetService } = require('./presentation-asset-service');
const { MAX_SOURCE_EXCERPT_CHARS, sha256 } = require('./presentation-evidence');

const MAX_TITLE_LENGTH = 160;

function publicError(message, status = 400, code = 'PRESENTATION_INVALID') {
    const error = new Error(message);
    error.status = status;
    error.statusCode = status;
    error.code = code;
    error.expose = true;
    return error;
}

function normalizeClientId(value) {
    const id = String(value || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id)) throw publicError('演示文稿标识无效。', 400, 'PRESENTATION_ID_INVALID');
    return id;
}

function newClientId() {
    return `ppt_${crypto.randomUUID().replace(/-/g, '')}`;
}

function normalizeTitle(value) {
    const title = String(value || '').trim().replace(/\s+/g, ' ');
    return (title || '未命名演示文稿').slice(0, MAX_TITLE_LENGTH);
}

function normalizeTags(value) {
    const raw = Array.isArray(value) ? value : String(value || '').split(/[，,]/);
    return [...new Set(raw.map(item => String(item || '').trim().replace(/\s+/g, ' ').slice(0, 32)).filter(Boolean))].slice(0, 12);
}

function attachApprovedOutline(content, planApproval, user) {
    if (!planApproval?.outline || typeof planApproval.outline !== 'object') return content;
    const outline = planApproval.outline;
    const approval = {
        status: 'approved',
        approvalMethod: 'interactive_outline_review',
        approvedAt: new Date().toISOString(),
        approvedBy: String(user.id),
        outlineDigest: crypto.createHash('sha256').update(canonicalJson(outline)).digest('hex'),
        outline
    };
    return normalizePresentation({ ...content, metadata: { ...(content.metadata || {}), planApproval: approval } });
}

function withoutPlanApproval(content) {
    return {
        ...(content || {}),
        metadata: { ...((content && content.metadata) || {}), planApproval: null }
    };
}

function preserveSlideReviews(previousContent, submittedContent, { allowReviewMutation = false } = {}) {
    const previous = new Map((previousContent?.slides || []).map(slide => [slide.id, slide.review || { status: 'draft', approvedAt: '', approvedBy: '' }]));
    return {
        ...(submittedContent || {}),
        slides: (submittedContent?.slides || []).map(slide => ({
            ...slide,
            review: allowReviewMutation ? slide.review : (previous.get(slide.id) || { status: 'draft', approvedAt: '', approvedBy: '' })
        }))
    };
}

function normalizeDepartmentName(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 120);
}

function normalizeAssetScope(value) {
    return ['private', 'organization', 'department'].includes(String(value || '')) ? String(value) : 'private';
}

function assetAccessClause(user) {
    return { sql: "(owner_user_id = ? OR scope = 'organization' OR (scope = 'department' AND department_name = ?))", params: [user.id, normalizeDepartmentName(user.unit)] };
}


function parseJson(value, fallback = null) {
    try { return JSON.parse(String(value || '')); } catch (_) { return fallback; }
}

function serializeJson(value) {
    return JSON.stringify(value);
}

function toPublicPresentation(row, { includeContent = false } = {}) {
    if (!row) return null;
    const output = {
        id: String(row.client_id),
        title: String(row.title || '未命名演示文稿'),
        status: String(row.status || 'draft'),
        aspectRatio: String(row.aspect_ratio || '16:9'),
        template: {
            id: String(row.template_id || 'executive-clean'),
            version: Number(row.template_version || 1),
            snapshotDigest: String(row.template_digest || '')
        },
        artifactId: row.artifact_id ? Number(row.artifact_id) : null,
        version: Number(row.current_version || 1),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        deletedAt: row.deleted_at || null,
        coverAssetRef: String(row.cover_asset_ref || ''),
        tags: parseJson(row.tags_json, []),
        ownerName: String(row.owner_nickname || row.owner_username || ''),
        favorite: row.favorite === true || row.favorite === 'true' || Number(row.favorite || 0) === 1,
        isOwner: row.is_owner === undefined ? true : (row.is_owner === true || row.is_owner === 'true' || Number(row.is_owner || 0) === 1),
        collaboratorRole: row.collaborator_role || null
    };
    const generation = row.generation_json;
    if (generation) {
        const pending = generation.roster.filter(({ id }) => !Object.hasOwn(generation.pages, id));
        output.generation = { total: generation.roster.length, pending, completed: generation.roster.length - pending.length,
            ...(generation.native ? { native: { planId: generation.native.planId, revision: 1, digest: generation.native.digest,
                issues: generation.native.issues, failures: generation.native.failures, pages: generation.pages, completedAt: generation.native.completedAt,
                ...(includeContent && generation.native.undo?.version === output.version && generation.native.undo.digest === computePresentationDigest(parseJson(row.content_json, {}))
                    ? { undoSlide: generation.native.undo.slide.id } : {}) } } : {}),
            ...(generation.draftReview ? { draftReview: generation.draftReview } : {}) };
    }
    if (includeContent) {
        output.content = parseJson(row.content_json, null);
        if (output.content) output.contentDigest = computePresentationDigest(output.content);
        output.validation = parseJson(row.validation_json, { status: 'unknown', issues: [] });
    }
    return output;
}

const templateService = createPresentationTemplateService({
    crypto,
    path,
    Worker,
    query,
    queryOne,
    execute,
    getBeijingTimestamp,
    assertTenantContext,
    buildCasRef,
    incrementRefCount,
    parseCasRef,
    putBuffer,
    readBuffer,
    isAdmin,
    getBuiltInTemplate,
    listBuiltInTemplates,
    collectPresentationAssetRefs,
    defaultPresentation,
    normalizePresentation,
    publicError,
    normalizeClientId,
    normalizeTitle,
    normalizeTags,
    normalizeDepartmentName,
    normalizeAssetScope,
    assetAccessClause,
    parseJson,
    serializeJson,
    findPresentationAssetForUser: (...args) => assetService.findPresentationAssetForUser(...args),
    uploadPresentationAsset: (...args) => assetService.uploadPresentationAsset(...args)
});
const {
    applyTemplateBrandControls,
    applyTemplateLayoutLayers,
    createPresentationTemplate,
    updatePresentationTemplate,
    submitPresentationTemplateForReview,
    reviewPresentationTemplate,
    exportPresentationTemplate,
    getPresentationTemplateStatistics,
    getPresentationTemplateSource,
    reparsePresentationTemplateSource,
    importPresentationTemplateFile,
    createPresentationTemplateImportJob,
    getPresentationTemplateImportJob,
    runPresentationTemplateImportJob,
    cancelPresentationTemplateImportJob,
    previewPresentationTemplateFile,
    parsePptxTemplateInWorker,
    normalizeTemplatePackage,
    normalizeTemplateDefinition,
    resolveTemplateForUser,
    resolveTemplateVersionForUser,
    listPresentationTemplates
} = templateService;
async function listPresentations(user, options = {}) {
    const tenant = await assertTenantContext(user);
    const limit = Math.max(1, Math.min(Number.parseInt(options.limit, 10) || 50, 100));
    const search = String(options.search || '').trim().slice(0, 160);
    const templateId = String(options.templateId || options.template_id || '').trim().slice(0, 96);
    const status = ['draft', 'needs_attention', 'ready', 'archived'].includes(String(options.status)) ? String(options.status) : '';
    const tag = String(options.tag || '').trim().slice(0, 32);
    const createdBy = String(options.createdBy || options.created_by || '').trim().slice(0, 120);
    const updatedFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(options.updatedFrom || options.updated_from || '')) ? String(options.updatedFrom || options.updated_from) : '';
    const updatedTo = /^\d{4}-\d{2}-\d{2}$/.test(String(options.updatedTo || options.updated_to || '')) ? String(options.updatedTo || options.updated_to) : '';
    const favoriteOnly = options.favorite === true || String(options.favorite || '') === 'true';
    const conditions = ['d.tenant_id = ?', ...(status === 'archived' ? ['d.owner_user_id = ?']
        : ['d.deleted_at IS NULL', "d.status <> 'archived'", '(d.owner_user_id = ? OR pc.user_id IS NOT NULL)'])];
    const params = [tenant.tenantId, user.id];
    if (search) { const escaped = search.replace(/[\\%_]/g, char => '\\' + char); const like = '%' + escaped + '%'; conditions.push('(d.title ILIKE ? OR pv.content_json ILIKE ?)'); params.push(like, like); }
    if (templateId) { conditions.push('d.template_id = ?'); params.push(templateId); }
    if (status) { conditions.push('d.status = ?'); params.push(status); }
    // PostgreSQL 默认使用反斜杠转义 LIKE 通配符；tags_json 为 TEXT，安全解析防坏 JSON。
    if (tag) {
        conditions.push("CASE WHEN d.tags_json ~ '^\\s*\\[' THEN d.tags_json::jsonb ELSE '[]'::jsonb END @> ?::jsonb");
        params.push(JSON.stringify([tag]));
    }
    if (createdBy) { const escaped = createdBy.replace(/[\\%_]/g, char => '\\' + char); conditions.push("(owner.username ILIKE ? OR COALESCE(owner.nickname, '') ILIKE ?)"); params.push('%' + escaped + '%', '%' + escaped + '%'); }
    if (updatedFrom) { conditions.push('d.updated_at >= ?::date'); params.push(updatedFrom); }
    if (updatedTo) { conditions.push("d.updated_at < (?::date + INTERVAL '1 day')"); params.push(updatedTo); }
    if (favoriteOnly) conditions.push('pf.presentation_id IS NOT NULL');
    const source = `
        FROM presentation_documents d
        LEFT JOIN users owner ON owner.id = d.owner_user_id
        LEFT JOIN presentation_versions pv ON pv.presentation_id = d.id AND pv.version = d.current_version
        LEFT JOIN presentation_collaborators pc ON pc.presentation_id = d.id AND pc.user_id = ?
        LEFT JOIN presentation_document_favorites pf ON pf.presentation_id = d.id AND pf.tenant_id = d.tenant_id AND pf.user_id = ?
        WHERE ${conditions.join(' AND ')}`;
    const sourceParams = [user.id, user.id, ...params];
    const filters = { search, templateId, status, tag, createdBy, updatedFrom, updatedTo, favorite: favoriteOnly, limit };
    if (options.page !== undefined) {
        const native = require('./native/documents');
        const includeRelated = options.includeMasterDrafts === true;
        const drafts = includeRelated ? await require('./legacy/draft-list').listDrafts(user, { ...filters, all: true }) : [];
        const draftsById = new Map(drafts.map(draft => [draft.id, draft]));
        const nativeSource = includeRelated && native.includesNativeLibrary(filters)
            ? require('../../repositories/presentation-native').nativeLibrarySource(user, tenant.tenantId, filters) : null;
        const page = Number(options.page);
        const rows = await require('../../repositories/presentation-library').readPage(
            { sql: source, params: sourceParams, userId: user.id }, nativeSource, drafts,
            Number.isSafeInteger(page) && page > 0 ? page : 1, limit
        );
        return { page: rows[0].page, total: rows[0].total, limit, presentations: rows.flatMap(row => {
            if (row.kind === 'standard') return [toPublicPresentation(row.row)];
            if (row.kind === 'native') return [native.publicLibraryDocument(row.row)];
            return row.kind === 'master' ? [draftsById.get(row.id)] : [];
        }) };
    }
    const rows = await query(`
        SELECT d.*, owner.username AS owner_username, owner.nickname AS owner_nickname, pc.role AS collaborator_role, (d.owner_user_id = ?) AS is_owner,
               (pf.presentation_id IS NOT NULL) AS favorite
        ${source}
        ORDER BY favorite DESC, d.updated_at DESC, d.id DESC LIMIT ?
    `, [user.id, ...sourceParams, limit]);
    const presentations = rows.map(row => toPublicPresentation(row));
    if (options.includeMasterDrafts !== true) return presentations;
    const [drafts, sharedNative] = await Promise.all([
        require('./legacy/draft-list').listDrafts(user, filters),
        require('./native/documents').listSharedForLibrary(user, filters)
    ]);
    return [...presentations, ...drafts, ...sharedNative].sort((a, b) => Number(b.favorite || false) - Number(a.favorite || false)
        || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, limit);
}

async function setPresentationFavorite(user, clientId, favorite = true) {
    const current = await getPresentationRow(user, clientId, { includeContent: false });
    if (!current) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
    const tenant = await assertTenantContext(user);
    if (favorite) {
        await execute(`
            INSERT INTO presentation_document_favorites (tenant_id, presentation_id, user_id, created_at)
            VALUES (?, ?, ?, NOW())
            ON CONFLICT (tenant_id, presentation_id, user_id) DO NOTHING
        `, [tenant.tenantId, current.id, user.id]);
    } else {
        await execute('DELETE FROM presentation_document_favorites WHERE tenant_id = ? AND presentation_id = ? AND user_id = ?', [tenant.tenantId, current.id, user.id]);
    }
    return { presentationId: current.client_id, favorite: Boolean(favorite) };
}

async function getPresentationRow(user, clientId, { includeContent = false } = {}) {
    const tenant = await assertTenantContext(user);
    const idStr = String(clientId || '').trim();
    const isArtifactId = /^\d+$/.test(idStr);
    const row = await queryOne(`
        SELECT d.*,
               COALESCE(d.content_json, v.content_json) AS content_json,d.content_json IS NULL AS content_from_version,
               COALESCE(d.validation_json, v.validation_json) AS validation_json,
               (d.owner_user_id = ?) AS is_owner,
               COALESCE((SELECT pc.role FROM presentation_collaborators pc WHERE pc.presentation_id = d.id AND pc.user_id = ? LIMIT 1), '') AS collaborator_role
        FROM presentation_documents d
        LEFT JOIN presentation_versions v ON v.presentation_id = d.id AND v.version = d.current_version
        WHERE d.tenant_id = ?
          AND (d.client_id = ? OR (d.artifact_id = ? AND ? = true))
          AND (d.owner_user_id = ? OR EXISTS (
              SELECT 1 FROM presentation_collaborators pc WHERE pc.presentation_id = d.id AND pc.user_id = ?
          ))
          AND d.deleted_at IS NULL
        ORDER BY (d.owner_user_id=?) DESC,d.id DESC LIMIT 1
    `, [user.id, user.id, tenant.tenantId, idStr, isArtifactId && Number.isSafeInteger(Number(idStr)) ? Number(idStr) : -1, isArtifactId, user.id, user.id, user.id]);
    if (row && includeContent) {
        await require('./presentation-analysis-sources').assertAnalysisSources(parseJson(row.content_json, {}), user, { ownerId: row.owner_user_id });
        if (row.generation_json?.native) {
            const template = await resolveTemplateVersionForUser(user, row.template_id, row.template_version, { forCreation: true });
            if (!template || template.snapshotDigest !== row.template_digest) throw publicError('当前模板已不可用，请联系模板所有者。', 403, 'PRESENTATION_TEMPLATE_FORBIDDEN');
        }
    }
    return includeContent ? row : row && { ...row, content_json: undefined, validation_json: undefined };
}

function assertPresentationEditor(user, current) {
    if (!current) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
    if (isAdmin(user) || Number(current.owner_user_id) === Number(user.id) || String(current.collaborator_role) === 'editor') return;
    throw publicError('当前协作角色仅允许查看或评论，不能修改演示文稿。', 403, 'PRESENTATION_EDIT_FORBIDDEN');
}

function assertPresentationOwnerOrAdmin(user, current) {
    if (!current) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
    if (isAdmin(user) || Number(current.owner_user_id) === Number(user.id)) return;
    throw publicError('只有文稿所有者或管理员可以导出共享演示文稿。', 403, 'PRESENTATION_EXPORT_FORBIDDEN');
}

function assertPresentationCommenter(user, current) {
    if (!current) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
    if (isAdmin(user) || Number(current.owner_user_id) === Number(user.id) || ['editor', 'commenter'].includes(String(current.collaborator_role))) return;
    throw publicError('当前协作角色仅允许查看，不能发表评论。', 403, 'PRESENTATION_COMMENT_FORBIDDEN');
}

async function getPresentation(user, clientId) {
    const row = await getPresentationRow(user, clientId, { includeContent: true });
    if (!row) return null;
    const presentation = toPublicPresentation(row, { includeContent: true });
    const template = await resolveTemplateVersionForUser(user, presentation.template.id, presentation.template.version, { historical: true });
    if (template?.definition) {
        const toned = require('./presentation-editorial-templates').adaptEditorialTemplateForTone(template, presentation.content?.metadata?.productionProfile?.colorTone);
        presentation.templateDefinition = toned?.definition || template.definition;
        presentation.templateSourceFormat = template.sourceFormat || template.definition?.importMetadata?.sourceFormat || 'pivot';
        presentation.templateImportReport = template.importReport || [];
    }
    return presentation;
}

function plainTextFromArtifact(content) {
    return String(content || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60000);
}

function presentationFromArtifactText({ title, template, text, artifactId }) {
    const chunks = text.split(/(?=\s*(?:#{1,3}\s+|[一二三四五六七八九十]+[、.]))/).map(item => item.trim()).filter(Boolean);
    const pages = (chunks.length ? chunks : [text]).slice(0, 20).map((chunk, index) => ({
        id: 'slide_artifact_' + (index + 1), index, type: index === 0 ? 'cover' : 'content', layoutId: index === 0 ? 'cover' : 'title-content', sectionId: '',
        background: { fill: template.definition.theme.colors.background || '#FFFFFF', imageAssetRef: '', opacity: 1 },
        elements: index === 0 ? [
            { id: 'title', type: 'text', x: 100, y: 190, width: 1080, height: 110, rotation: 0, zIndex: 10, locked: false, visible: true, sourceRefs: ['artifact_source'], content: { text: title }, style: { fontFamily: template.definition.theme.fonts.heading, fontSize: 40, fontWeight: 700, color: template.definition.theme.colors.text, align: 'center', verticalAlign: 'middle', lineHeight: 1.2, italic: false, underline: false, bullet: false, padding: 0 } },
            { id: 'subtitle', type: 'text', x: 160, y: 350, width: 960, height: 150, rotation: 0, zIndex: 9, locked: false, visible: true, sourceRefs: ['artifact_source'], content: { text: chunk.slice(0, 240) }, style: { fontFamily: template.definition.theme.fonts.body, fontSize: 18, fontWeight: 400, color: template.definition.theme.colors.text, align: 'center', verticalAlign: 'middle', lineHeight: 1.35, italic: false, underline: false, bullet: false, padding: 0 } }
        ] : [
            { id: 'title', type: 'text', x: 80, y: 58, width: 1120, height: 72, rotation: 0, zIndex: 10, locked: false, visible: true, sourceRefs: ['artifact_source'], content: { text: chunk.slice(0, 40) }, style: { fontFamily: template.definition.theme.fonts.heading, fontSize: 30, fontWeight: 700, color: template.definition.theme.colors.text, align: 'left', verticalAlign: 'middle', lineHeight: 1.2, italic: false, underline: false, bullet: false, padding: 0 } },
            { id: 'body', type: 'text', x: 100, y: 165, width: 1040, height: 430, rotation: 0, zIndex: 9, locked: false, visible: true, sourceRefs: ['artifact_source'], content: { text: chunk.slice(0, 2400) }, style: { fontFamily: template.definition.theme.fonts.body, fontSize: 20, fontWeight: 400, color: template.definition.theme.colors.text, align: 'left', verticalAlign: 'top', lineHeight: 1.35, italic: false, underline: false, bullet: false, padding: 0 } }
        ], speakerNotes: '', sourceRefs: ['artifact_source']
    }));
    return { title, aspectRatio: template.aspectRatio, template: { id: template.id, version: template.version, snapshotDigest: template.snapshotDigest }, theme: template.definition.theme, slides: pages, sources: [{ id: 'artifact_source', title: '智能体产物 ' + artifactId, type: 'agent_artifact', locator: String(artifactId), digest: sha256(text), excerpt: text.slice(0, MAX_SOURCE_EXCERPT_CHARS), excerptTruncated: text.length > MAX_SOURCE_EXCERPT_CHARS }], metadata: { aiGenerated: false, language: 'zh-CN' } };
}

async function createPresentationFromArtifact(user, artifactId, body = {}) {
    const artifact = await getAgentArtifactForUser(Number.parseInt(artifactId, 10), user);
    if (!artifact) throw publicError('智能体产物不存在或无权访问。', 404, 'PRESENTATION_ARTIFACT_NOT_FOUND');
    const requestedVersion = body.templateVersion || body.template_version;
    const template = requestedVersion ? await resolveTemplateVersionForUser(user, body.templateId || 'executive-clean', requestedVersion) : await resolveTemplateForUser(user, body.templateId || 'executive-clean');
    if (!template) throw publicError('所选模板不存在或无权使用。', 404, 'PRESENTATION_TEMPLATE_NOT_FOUND');
    const title = normalizeTitle(body.title || artifact.title || '智能体产物演示文稿'); const text = plainTextFromArtifact(artifact.content);
    if (!text) throw publicError('智能体产物没有可转换的文本内容。', 422, 'PRESENTATION_ARTIFACT_EMPTY');
    const content = presentationFromArtifactText({ title, template, text, artifactId: artifact.id });
    return await createPresentation(user, { title, templateId: template.id, templateVersion: template.version, content, tags: normalizeTags(body.tags || ['Agent产物']) });
}

async function preparePresentationDraft(user, body = {}) {
    const tenant = await assertTenantContext(user);
    const clientId = body.id ? normalizeClientId(body.id) : newClientId();
    const title = normalizeTitle(body.title);
    const creationMode = body.creationMode === undefined ? '' : String(body.creationMode || '').trim();
    if (!['', 'blank_canvas'].includes(creationMode)) throw publicError('创建方式无效。', 400, 'PRESENTATION_CREATION_MODE_INVALID');
    const requestedTemplateId = body.templateId || body.template?.id || 'executive-clean';
    const requestedTemplateVersion = body.templateVersion || body.template_version || body.template?.version;
    const template = requestedTemplateVersion ? await resolveTemplateVersionForUser(user, requestedTemplateId, requestedTemplateVersion) : await resolveTemplateForUser(user, requestedTemplateId);
    if (!template) throw publicError('所选模板不存在或无权使用。', 404, 'PRESENTATION_TEMPLATE_NOT_FOUND');
    const blankCanvas = creationMode === 'blank_canvas' && !body.content;
    let content = body.content ? normalizePresentation({ ...withoutPlanApproval(body.content), presentationId: clientId, title, template: { id: template.id, version: template.version, snapshotDigest: template.snapshotDigest }, theme: body.content.theme || template.definition.theme }, { strictChartCategories: true })
        : blankCanvas ? blankCanvasPresentation({ presentationId: clientId, title, template, aspectRatio: body.aspectRatio || template.aspectRatio })
            : defaultPresentation({ presentationId: clientId, title, template, aspectRatio: body.aspectRatio || template.aspectRatio });
    if (!blankCanvas) {
        const tonedTemplate = require('./presentation-editorial-templates').adaptEditorialTemplateForTone(template, content.metadata?.productionProfile?.colorTone);
        const alreadyCompiled = ['2.0.0', '3.0.0'].includes(content.metadata?.designSkillVersion) && Boolean(body.content);
        content = applyTemplateLayoutLayers(content, tonedTemplate, { reflow: !alreadyCompiled });
        content = applyTemplateBrandControls(content, tonedTemplate);
        content = await require('./presentation-text-metrics').fitDesignPresentation(content);
    }
    content = attachApprovedOutline(content, body.planApproval || body.plan_approval, user);
    await require('./presentation-analysis-sources').assertAnalysisSources(content, user);
    await assertPresentationAssetOwnership(user, content);
    const validation = runPresentationValidation(content);
    return { tenant, clientId, title, template, content, validation };
}

async function createPresentation(user, body = {}, { generation = null, signal, guard } = {}) {
    const { tenant, clientId, title, template, content, validation } = await preparePresentationDraft(user, body);
    await transaction(async trx => {
        signal?.throwIfAborted();
        await guard?.(trx);
        if (generation) {
            await trx.queryOne('SELECT pg_advisory_xact_lock(hashtext(?))', ['presentation-generation:' + tenant.tenantId + ':' + clientId]);
            const existing = await trx.queryOne('SELECT id FROM presentation_documents WHERE tenant_id=? AND client_id=?', [tenant.tenantId, clientId]);
            if (existing) throw publicError('该生成草稿已存在，请重新打开。', 409, 'PRESENTATION_GENERATION_DRAFT_EXISTS');
        }
        const artifact = await createStandaloneArtifact(user, {
            type: 'presentation',
            title,
            content: serializeJson(content),
            preserveWhitespace: true,
            note: '创建演示文稿源稿'
        }, { executor: trx });
        const row = await trx.queryOne(`
            INSERT INTO presentation_documents
                (tenant_id, owner_user_id, client_id, artifact_id, title, status, aspect_ratio, template_id, template_version, template_digest, tags_json, cover_asset_ref, content_json, validation_json, current_version, generation_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?::jsonb, NOW(), NOW())
            ON CONFLICT (tenant_id,owner_user_id,client_id) DO NOTHING
            RETURNING *
        `, [tenant.tenantId, user.id, clientId, artifact?.id || null, title, content.aspectRatio, template.id, template.version, template.snapshotDigest, serializeJson(normalizeTags(body.tags)), String(content.metadata?.coverAssetRef || ''), serializeJson(content), serializeJson(validation), generation && serializeJson(generation)]);
        if (!row) throw publicError('演示文稿标识已存在，请打开已有文稿。', 409, 'PRESENTATION_DOCUMENT_EXISTS');
        await trx.execute(`
            INSERT INTO presentation_versions (presentation_id, version, artifact_version_id, content_json, content_digest, validation_json, note, created_by, created_at)
            VALUES (?, 1, ?, ?, ?, ?, ?, ?, NOW())
        `, [row.id, artifact?.current_version_id || null, serializeJson(content), computePresentationDigest(content), serializeJson(validation), '创建演示文稿', user.id]);
    });
    return await getPresentation(user, clientId);
}

async function savePresentationContent(user, clientId, body = {}, options = {}) {
    const current = await getPresentationRow(user, clientId, { includeContent: true });
    if (!current) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
    assertPresentationEditor(user, current);
    const baseVersion = Number.parseInt(body.baseVersion, 10);
    if (!Number.isSafeInteger(baseVersion) || baseVersion !== Number(current.current_version)) {
        throw publicError('文稿已被新版本更新，请刷新后合并修改。', 409, 'PRESENTATION_VERSION_CONFLICT');
    }
    if (options.requireBaseDigest && (typeof body.baseDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(body.baseDigest))) {
        throw publicError('保存需要当前文稿的内容摘要，请先保留本地修改，再重新打开工作台。', 428, 'PRESENTATION_SAVE_DIGEST_REQUIRED');
    }
    const title = body.title === undefined ? current.title : normalizeTitle(body.title);
    let templateId = current.template_id;
    let templateVersion = current.template_version;
    let templateDigest = current.template_digest;
    if (body.templateId !== undefined && (String(body.templateId).trim() !== String(current.template_id) || Number(body.templateVersion || body.template_version || body.content?.template?.version || current.template_version) !== Number(current.template_version))) {
        const requestedVersion = body.templateVersion || body.template_version || body.content?.template?.version;
        const template = requestedVersion ? await resolveTemplateVersionForUser(user, body.templateId, requestedVersion) : await resolveTemplateForUser(user, body.templateId);
        if (!template) throw publicError('所选模板不存在或无权使用。', 404, 'PRESENTATION_TEMPLATE_NOT_FOUND');
        templateId = template.id;
        templateVersion = template.version;
        templateDigest = template.snapshotDigest;
    }
    if (body.templateId === undefined && body.templateVersion !== undefined && Number(body.templateVersion) !== Number(current.template_version)) {
        const template = await resolveTemplateVersionForUser(user, templateId, body.templateVersion);
        if (!template) throw publicError('所选模板版本不存在或无权使用。', 404, 'PRESENTATION_TEMPLATE_VERSION_NOT_FOUND');
        templateVersion = template.version;
        templateDigest = template.snapshotDigest;
    }
    const activeTemplate = await resolveTemplateVersionForUser(user, templateId, templateVersion, { historical: true }) || await resolveTemplateForUser(user, templateId);
    if (!activeTemplate) throw publicError('所选模板不存在或无权使用。', 404, 'PRESENTATION_TEMPLATE_NOT_FOUND');
    const previousContent = parseJson(current.content_json, {});
    const expectedContent = current.content_from_version ? null : serializeJson(previousContent);
    if (options.expectedContentDigest && computePresentationDigest(previousContent) !== options.expectedContentDigest) throw publicError('文稿或制作目标已变化，请重新生成方案。', 409, 'PRESENTATION_STORY_STALE');
    if (body.baseDigest !== undefined && body.baseDigest !== computePresentationDigest(previousContent)) {
        throw publicError('服务器上的文稿已有修改，请保留本地内容并同步后合并。', 409, 'PRESENTATION_VERSION_CONFLICT');
    }
    const submittedMetadata = { ...((body.content && body.content.metadata) || {}), planApproval: previousContent.metadata?.planApproval || null };
    const reviewSafeContent = preserveSlideReviews(previousContent, body.content || {}, { allowReviewMutation: options.allowReviewMutation === true });
    const sourceSafeContent = require('./presentation-analysis-sources').preserveAnalysisSources(previousContent, reviewSafeContent);
    let content = normalizePresentation({ ...sourceSafeContent, metadata: submittedMetadata, presentationId: current.client_id, title, template: { id: templateId, version: templateVersion, snapshotDigest: templateDigest } }, { strictChartCategories: true });
    await require('./presentation-analysis-sources').assertAnalysisSources(content, user, { ownerId: current.owner_user_id });
    const templateApplyMode = body.templateApplyMode || body.template_apply_mode || '';
    const templateChanged = templateId !== current.template_id || Number(templateVersion) !== Number(current.template_version);
    const preserveBlankCanvas = previousContent.metadata?.creationMode === 'blank_canvas'
        && !options.generation && !templateChanged && !['theme', 'reflow'].includes(templateApplyMode);
    if (!preserveBlankCanvas && content.metadata?.creationMode === 'blank_canvas') {
        const metadata = { ...content.metadata };
        delete metadata.creationMode;
        content = normalizePresentation({ ...content, metadata });
    }
    if (!preserveBlankCanvas) {
        const tonedActive = require('./presentation-editorial-templates').adaptEditorialTemplateForTone(activeTemplate, content.metadata?.productionProfile?.colorTone);
        content = applyTemplateLayoutLayers(content, tonedActive, { reflow: Boolean(options.generation && !options.generation.native) || templateApplyMode === 'reflow',
            recolor: templateApplyMode === 'theme' || templateChanged, templateChanged });
        content = applyTemplateBrandControls(content, tonedActive);
        if (options.generation || templateApplyMode === 'reflow') content = await require('./presentation-text-metrics').fitDesignPresentation(content);
    }
    if (options.generation) {
        const existing = new Map(previousContent.slides.map(slide => [slide.id, slide]));
        content = normalizePresentation({ ...content, slides: content.slides.map((slide, index) => {
            const previous = existing.get(slide.id);
            if (!previous) return slide;
            if (!options.generation.native || previous.index === index) return { ...previous, index };
            // 补入缺页时只更新与页序绑定的装饰和页码，正文和手工排版仍取保存版。
            const fixed = element => /^pivot(?:Template|Brand)_/.test(element.id);
            return { ...previous, index, elements: [...slide.elements.filter(fixed), ...previous.elements.filter(element => !fixed(element))] };
        }) });
    }
    const slidesById = new Map(content.slides.map(slide => [slide.id, slide]));
    for (const previous of previousContent.slides || []) {
        if (previous.review?.status !== 'approved') continue;
        const next = slidesById.get(previous.id);
        const comparable = slide => require('../canonical-json').canonicalJson({ ...slide, index: 0, review: null });
        if (!next || comparable(previous) !== comparable(next)) {
            throw publicError('文稿包含已批准的页面，请先解除批准后再修改或删除。', 409, 'PRESENTATION_SLIDE_APPROVED');
        }
    }
    const trustedAssetRefs = collectPresentationAssetRefs(parseJson(current.content_json, {}));
    await assertPresentationAssetOwnership(user, content, { trustedRefs: trustedAssetRefs });
    const validation = runPresentationValidation(content);
    const contentJson = serializeJson(content);
    const trackEdits = async trx => {
        if (!current.generation_json?.native || options.generation || options.candidate || options.allowReviewMutation) return;
        const changed = content.slides.filter((slide, index) => JSON.stringify(slide) !== JSON.stringify(previousContent.slides[index])).map(slide => slide.id);
        if (changed.length) await trx.execute(`UPDATE presentation_production_trials SET edited_pages=(
            SELECT jsonb_agg(DISTINCT value) FROM jsonb_array_elements(edited_pages || ?::jsonb))
            WHERE tenant_id=? AND user_id=? AND trial_id=? AND path='native'`,
        [serializeJson(changed), current.tenant_id, current.owner_user_id, current.generation_json.native.planId]);
    };
    const existingJson = String(current.content_json || '');
    function withViewerAccess(row) {
        const output = toPublicPresentation({ ...row, is_owner: current.is_owner, collaborator_role: current.collaborator_role }, { includeContent: true });
        if (activeTemplate?.definition) {
            const toned = require('./presentation-editorial-templates').adaptEditorialTemplateForTone(activeTemplate, output.content?.metadata?.productionProfile?.colorTone);
            output.templateDefinition = toned?.definition || activeTemplate.definition;
            output.templateSourceFormat = activeTemplate.sourceFormat || activeTemplate.definition?.importMetadata?.sourceFormat || 'pivot';
            output.templateImportReport = activeTemplate.importReport || [];
        }
        return output;
    }
    if (!options.generation && existingJson === contentJson && title === current.title) return withViewerAccess(current);
    // 判断是否为自动保存草稿（只更新草稿，不自增版本号，不生成冗余历史版本快照）
    const isAutoSave = Boolean(body.autoSave ?? body.isAutoSave ?? (body.note === '自动保存' && !body.isMilestone && !options.isMilestone));
    if (isAutoSave) {
        const updated = await transaction(async trx => {
            await trackEdits(trx);
            const document = await trx.queryOne(`
                UPDATE presentation_documents
                SET title = ?, content_json = ?, validation_json = ?, cover_asset_ref = ?, status = ?,
                    template_id = ?, template_version = ?, template_digest = ?, aspect_ratio = ?, updated_at = NOW()
                WHERE id = ? AND current_version = ? AND deleted_at IS NULL AND content_json::jsonb IS NOT DISTINCT FROM ?::jsonb
                RETURNING *
            `, [title, contentJson, serializeJson(validation), String(content.metadata?.coverAssetRef || ''), validation.status === 'blocked' ? 'needs_attention' : 'draft', templateId, templateVersion, templateDigest, content.aspectRatio, current.id, baseVersion, expectedContent]);
            if (!document) throw publicError('文稿已被新版本更新，请刷新后合并修改。', 409, 'PRESENTATION_VERSION_CONFLICT');
            if (current.artifact_id) {
                await trx.execute('UPDATE agent_artifacts SET content = ?, updated_at = NOW() WHERE id = ?', [contentJson, current.artifact_id]);
            }
            return document;
        });
        const output = { ...withViewerAccess(updated), autoSave: true };
        publishPresentationRealtime(current.id, 'presentation.updated', { presentationId: current.client_id, version: output.version, autoSave: true, changedBy: user.id }).catch(() => {});
        return output;
    }

    // 里程碑版本：用户主动保存、AI改写、恢复历史、页面审批等重要业务节点才落库新版本。
    // Artifact 物理归属始终保持文稿所有者；授权编辑者的实际操作者仍由
    // presentation_versions.created_by 与路由审计记录。这样既允许协作者保存，
    // 又不会把 Artifact 所有权或下载边界意外转移给协作者。
    const artifactOwner = Number(current.owner_user_id) === Number(user.id) ? user : { id: Number(current.owner_user_id) };
    const nextVersion = baseVersion + 1;
    let generation = options.generation;
    if (options.candidate && current.generation_json?.native) {
        const undo = options.candidate.undo ? null : { slide: options.candidate.original, digest: computePresentationDigest(content), version: nextVersion };
        generation = { ...current.generation_json, native: { ...current.generation_json.native, undo } };
    }
    const updated = await transaction(async trx => {
        options.signal?.throwIfAborted();
        await options.guard?.(trx);
        await trackEdits(trx);
        const document = await trx.queryOne(`
            UPDATE presentation_documents
            SET title = ?, content_json = ?, validation_json = ?, cover_asset_ref = ?, current_version = ?, status = ?, template_id = ?, template_version = ?, template_digest = ?, aspect_ratio = ?, generation_json=COALESCE(?::jsonb,generation_json), updated_at = NOW()
            WHERE id = ? AND current_version = ? AND deleted_at IS NULL AND content_json::jsonb IS NOT DISTINCT FROM ?::jsonb
            RETURNING *
        `, [title, contentJson, serializeJson(validation), String(content.metadata?.coverAssetRef || ''), nextVersion, validation.status === 'blocked' ? 'needs_attention' : 'draft', templateId, templateVersion, templateDigest, content.aspectRatio, generation ? serializeJson(generation) : null, current.id, baseVersion, expectedContent]);
        if (!document) throw publicError('文稿已被新版本更新，请刷新后合并修改。', 409, 'PRESENTATION_VERSION_CONFLICT');
        let artifact = current.artifact_id ? await createStandaloneArtifact(artifactOwner, {
            artifactId: current.artifact_id,
            type: 'presentation',
            title,
            content: contentJson,
            preserveWhitespace: true,
            note: String(body.note || '保存演示文稿').trim().slice(0, 500)
        }, { executor: trx }) : null;
        if (!artifact) {
            artifact = await createStandaloneArtifact(artifactOwner, {
                type: 'presentation',
                title,
                content: contentJson,
                preserveWhitespace: true,
                note: String(body.note || '保存演示文稿').trim().slice(0, 500)
            }, { executor: trx });
        }
        if (artifact && Number(artifact.id) !== Number(document.artifact_id)) {
            await trx.execute('UPDATE presentation_documents SET artifact_id=? WHERE id=?', [artifact.id, current.id]); document.artifact_id = artifact.id;
        }
        await trx.execute(`
            INSERT INTO presentation_versions (presentation_id, version, artifact_version_id, content_json, content_digest, validation_json, note, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())
        `, [current.id, nextVersion, artifact?.current_version_id || null, contentJson, computePresentationDigest(content), serializeJson(validation), String(body.note || '保存演示文稿').trim().slice(0, 500), user.id]);
        return document;
    });
    const output = withViewerAccess(updated);
    publishPresentationRealtime(current.id, 'presentation.updated', { presentationId: current.client_id, version: output.version, changedBy: user.id }).catch(() => {});
    return output;
}

async function updatePresentationMetadata(user, clientId, body = {}) {
    const current = await getPresentationRow(user, clientId, { includeContent: true });
    if (!current) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
    assertPresentationEditor(user, current);
    const expectedVersion = body.expectedVersion ?? body.baseVersion;
    if (expectedVersion !== undefined && Number(expectedVersion) !== Number(current.current_version)) {
        throw publicError('文稿已被新版本更新，请刷新后再修改资料。', 409, 'PRESENTATION_VERSION_CONFLICT');
    }
    const title = body.title === undefined ? current.title : normalizeTitle(body.title);
    const tags = body.tags === undefined ? normalizeTags(parseJson(current.tags_json, [])) : normalizeTags(body.tags);
    if (current.generation_json?.native && (body.status === 'ready' || body.templateId && body.templateId !== current.template_id)) {
        throw publicError('请在工作台调整模板并核验交付，不能直接将确认稿标为可交付。', 409, 'PRESENTATION_APPROVAL_REQUIRED');
    }
    const status = body.status === undefined ? current.status : (['draft', 'needs_attention', 'ready', 'archived'].includes(String(body.status)) ? String(body.status) : current.status);
    let templateId = current.template_id;
    let templateVersion = current.template_version;
    let templateDigest = current.template_digest;
    let aspectRatio = current.aspect_ratio;
    if (body.templateId !== undefined) {
        const requestedVersion = body.templateVersion || body.template_version;
        const template = requestedVersion ? await resolveTemplateVersionForUser(user, body.templateId, requestedVersion) : await resolveTemplateForUser(user, body.templateId);
        if (!template) throw publicError('所选模板不存在或无权使用。', 404, 'PRESENTATION_TEMPLATE_NOT_FOUND');
        templateId = template.id;
        templateVersion = template.version;
        templateDigest = template.snapshotDigest;
        aspectRatio = template.aspectRatio;
    }
    let nextContentJson = current.content_json;
    const currentContent = parseJson(current.content_json, null);
    if (currentContent && (title !== current.title || templateId !== current.template_id || Number(templateVersion) !== Number(current.template_version))) {
        nextContentJson = serializeJson({
            ...currentContent,
            title,
            template: { id: templateId, version: templateVersion, snapshotDigest: templateDigest }
        });
    }
    const row = await queryOne(`
        UPDATE presentation_documents
        SET title = ?, tags_json = ?, status = ?, template_id = ?, template_version = ?, template_digest = ?, aspect_ratio = ?, content_json = COALESCE(?, content_json), updated_at = NOW()
        WHERE id = ? AND current_version = ? AND deleted_at IS NULL
        RETURNING *
    `, [title, serializeJson(tags), status, templateId, templateVersion, templateDigest, aspectRatio, nextContentJson, current.id, Number(current.current_version)]);
    if (!row) throw publicError('文稿已被更新或删除，请刷新列表。', 409, 'PRESENTATION_VERSION_CONFLICT');
    const output = toPublicPresentation({ ...row, is_owner: current.is_owner, collaborator_role: current.collaborator_role });
    publishPresentationRealtime(current.id, 'presentation.updated', { presentationId: current.client_id, version: output.version, changedBy: user.id, metadataOnly: true }).catch(() => {});
    return output;
}

async function deletePresentation(user, clientId, options = {}) {
    const tenant = await assertTenantContext(user);
    const doc = await require('../../repositories/presentation-document-lifecycle').remove(
        tenant.tenantId, user.id, normalizeClientId(clientId), options);
    if (doc) require('./presentation-presence').resetAllPresence(doc.id);
    return Boolean(doc);
}

async function purgePresentation(user, clientId, options = {}) {
    const tenant = await assertTenantContext(user);
    const doc = await require('../../repositories/presentation-document-lifecycle').purge(
        tenant.tenantId, user.id, normalizeClientId(clientId), options);
    if (doc) require('./presentation-presence').resetAllPresence(doc.id);
    return Boolean(doc);
}

async function restoreArchivedPresentation(user, clientId) {
    const tenant = await assertTenantContext(user);
    const doc = await require('../../repositories/presentation-document-lifecycle').restore(tenant.tenantId, user.id, normalizeClientId(clientId));
    if (!doc) throw publicError('未找到可恢复的归档文稿，请刷新列表。', 404, 'PRESENTATION_NOT_FOUND');
    return true;
}

async function duplicatePresentation(user, clientId, options = {}) {
    const row = await getPresentationRow(user, clientId, { includeContent: true });
    if (!row) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
    assertPresentationOwnerOrAdmin(user, row);
    const current = toPublicPresentation(row, { includeContent: true });
    return await createPresentation(user, {
        title: normalizeTitle(options.title || `${current.title}（副本）`),
        templateId: current.template.id,
        templateVersion: current.template.version,
        aspectRatio: current.aspectRatio,
        content: { ...current.content, slides: current.content.slides.map(slide => ({ ...slide, id: `slide_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`, review: { status: 'draft', approvedAt: '', approvedBy: '' } })) }
    });
}

async function listPresentationVersions(user, clientId) {
    const current = await getPresentationRow(user, clientId, { includeContent: false });
    if (!current) return null;
    const rows = await query(`
        SELECT version, content_digest, validation_json, note, created_by, created_at
        FROM presentation_versions WHERE presentation_id = ? ORDER BY version DESC
    `, [current.id]);
    return rows.map(row => ({ version: Number(row.version), contentDigest: row.content_digest, validation: parseJson(row.validation_json, {}), note: row.note || '', createdBy: Number(row.created_by), createdAt: row.created_at }));
}

async function getPresentationVersion(user, clientId, version) {
    const current = await getPresentationRow(user, clientId, { includeContent: false });
    if (!current) return null;
    const row = await queryOne('SELECT * FROM presentation_versions WHERE presentation_id = ? AND version = ?', [current.id, Number.parseInt(version, 10)]);
    if (!row) return null;
    const content = parseJson(row.content_json, null);
    if (content) await require('./presentation-analysis-sources').assertAnalysisSources(content, user, { ownerId: current.owner_user_id });
    return { version: Number(row.version), content, validation: parseJson(row.validation_json, {}), note: row.note || '', createdAt: row.created_at };
}

async function rollbackPresentation(user, clientId, version, note = '', base = {}) {
    const target = await getPresentationVersion(user, clientId, version);
    if (!target?.content) throw publicError('目标版本不存在。', 404, 'PRESENTATION_VERSION_NOT_FOUND');
    const current = await getPresentation(user, clientId);
    const targetTemplate = target.content.template || current.template;
    return await savePresentationContent(user, clientId, {
        baseVersion: base.baseVersion ?? base.expectedVersion ?? current.version,
        baseDigest: base.baseDigest ?? current.contentDigest,
        title: current.title,
        templateId: targetTemplate?.id,
        templateVersion: targetTemplate?.version,
        content: target.content,
        note: String(note || `恢复版本 ${target.version}`).slice(0, 500)
    });
}

async function reviewPresentationSlide(user, clientId, slideId, approved = true, base = {}) {
    const current = await getPresentation(user, clientId);
    if (!current?.content) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
    const editable = await getPresentationRow(user, clientId, { includeContent: false });
    assertPresentationEditor(user, editable);
    const content = JSON.parse(JSON.stringify(current.content));
    const slide = content.slides.find(item => String(item.id) === String(slideId));
    if (!slide) throw publicError('页面不存在。', 404, 'PRESENTATION_SLIDE_NOT_FOUND');
    slide.review = approved
        ? { status: 'approved', approvedAt: new Date().toISOString(), approvedBy: String(user.id) }
        : { status: 'draft', approvedAt: '', approvedBy: '' };
    return await savePresentationContent(user, clientId, {
        baseVersion: base.baseVersion ?? base.expectedVersion ?? current.version,
        baseDigest: base.baseDigest ?? current.contentDigest,
        title: current.title,
        content,
        note: approved ? `批准页面 ${slide.index + 1}` : `解除页面 ${slide.index + 1} 的批准`
    }, { allowReviewMutation: true });
}

const assetService = createPresentationAssetService({
    publicError,
    normalizeDepartmentName,
    normalizeAssetScope,
    assetAccessClause,
    parseJson,
    assertTenantContext,
    query,
    queryOne,
    readBuffer,
    statObject,
    putBuffer,
    incrementRefCount,
    buildCasRef,
    parseCasRef,
    getPresentationRow,
    collectPresentationAssetRefs
});
const {
    inferPresentationAssetType,
    uploadPresentationAsset,
    publishPresentationAsset,
    listPresentationAssets,
    getPresentationAsset,
    getPresentationAssetByRef,
    resolvePresentationAssets,
    assertPresentationAssetOwnership
} = assetService;
const collabService = createCollabService({
    getPresentationRow,
    assertPresentationCommenter,
    assertPresentationEditor
});

const remoteService = createRemoteService({
    getPresentationRow,
    assertPresentationOwnerOrAdmin
});

const exportService = createExportService({
    getPresentationRow,
    assertPresentationOwnerOrAdmin,
    toPublicPresentation,
    resolvePresentationAssets
});

const {
    listPresentationComments,
    createPresentationComment,
    resolvePresentationComment,
    deletePresentationComment,
    listPresentationCollaborators,
    listCollaboratorCandidates,
    addPresentationCollaborator,
    removePresentationCollaborator
} = collabService;

const {
    createPresentationRemoteSession,
    setPresentationRemoteSlide,
    closePresentationRemoteSession,
    getPresentationRemoteState,
    getPresentationRemoteAsset
} = remoteService;

const {
    createPresentationExport,
    listPresentationExports
} = exportService;

module.exports = {
    assertPresentationEditor,
    assertPresentationOwnerOrAdmin,
    accessiblePresentationAssets: assetService.accessiblePresentationAssets,
    addPresentationCollaborator,
    applyTemplateBrandControls,
    createPresentation,
    preparePresentationDraft,
    createPresentationFromArtifact,
    presentationFromArtifactText,
    createPresentationRemoteSession,
    setPresentationRemoteSlide,
    closePresentationRemoteSession,
    getPresentationRemoteState,
    getPresentationRemoteAsset,
    setPresentationFavorite,
    createPresentationComment,
    createPresentationExport,
    createPresentationTemplate,
    submitPresentationTemplateForReview,
    reviewPresentationTemplate,
    deletePresentation,
    purgePresentation,
    restoreArchivedPresentation,
    deletePresentationComment,
    duplicatePresentation,
    exportPresentationTemplate,
    getPresentation,
    getPresentationRow,
    toPublicPresentation,
    getPresentationTemplateStatistics,
    getPresentationTemplateSource,
    reparsePresentationTemplateSource,
    getPresentationAsset,
    listPresentationAssets,
    publishPresentationAsset,
    inferPresentationAssetType,
    getPresentationAssetByRef,
    resolvePresentationAssets,
    assertPresentationAssetOwnership,
    getPresentationVersion,
    listPresentationCollaborators,
    listCollaboratorCandidates,
    listPresentationComments,
    listPresentationExports,
    listPresentationTemplates,
    listPresentationVersions,
    listPresentations,
    importPresentationTemplateFile,
    createPresentationTemplateImportJob,
    getPresentationTemplateImportJob,
    runPresentationTemplateImportJob,
    cancelPresentationTemplateImportJob,
    previewPresentationTemplateFile,
    parsePptxTemplateInWorker,
    normalizeTemplatePackage,
    normalizeTemplateDefinition,
    removePresentationCollaborator,
    applyTemplateLayoutLayers,
    resolveTemplateForUser,
    resolveTemplateVersionForUser,
    resolvePresentationComment,
    reviewPresentationSlide,
    rollbackPresentation,
    savePresentationContent,
    updatePresentationMetadata,
    updatePresentationTemplate,
    uploadPresentationAsset
};
