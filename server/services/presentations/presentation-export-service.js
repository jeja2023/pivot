'use strict';

/** 演示文稿受控导出与交付渲染服务。 */
const crypto = require('crypto');
const { query, queryOne, transaction } = require('../../db/client');
const { assertTenantContext } = require('../agent-tenant-context');
const { getAgentArtifactForUser, createOrUpdateRunArtifact } = require('../agent-artifacts');
const { buildCasRef, incrementRefCount, putBuffer } = require('../agent-artifact-cas');
const { recordDeliveryEvent } = require('../agent-artifact-delivery');
const { canonicalJson } = require('../canonical-json');
const { verifyCjkFont } = require('../document-rendering/cjk-fonts');
const { computePresentationDigest, normalizePresentation } = require('./presentation-schema');
const { runPresentationValidation } = require('./presentation-validation');
const { PRESENTATION_RENDERER_VERSION, renderPresentation } = require('./presentation-renderer');
const { readable: readableTextColor } = require('../../../client/chat/presentation-colors');

const EXPORT_FORMATS = new Set(['pptx', 'pdf', 'html', 'png', 'svg']);
const SENSITIVE_ISSUE_CODES = new Set(['SENSITIVE_CONTENT', 'SENSITIVE_NOTES']);

function publicError(message, status = 400, code = 'PRESENTATION_INVALID') {
    const error = new Error(message);
    error.status = status;
    error.statusCode = status;
    error.code = code;
    error.expose = true;
    return error;
}

function serializeJson(value) {
    return JSON.stringify(value);
}

function normalizeExportOptions(options = {}) {
    return {
        slideIndex: Number.isInteger(Number(options.slideIndex)) ? Number(options.slideIndex) : 0,
        aspectRatio: ['16:9', '4:3'].includes(String(options.aspectRatio || '')) ? String(options.aspectRatio) : '',
        includeNotes: options.includeNotes !== false,
        includePageNumbers: options.includePageNumbers !== false,
        showSourceRefs: options.showSourceRefs !== false,
        allowSensitiveExport: options.allowSensitiveExport === true,
        imageQuality: ['standard', 'high'].includes(String(options.imageQuality || '')) ? String(options.imageQuality) : 'standard',
        fontStrategy: ['embed', 'fallback'].includes(String(options.fontStrategy || '')) ? String(options.fontStrategy) : 'embed'
    };
}

function assertSensitiveExportAllowed(validation, options = {}) {
    const sensitiveIssues = (validation?.issues || []).filter(issue => SENSITIVE_ISSUE_CODES.has(String(issue.code || '')));
    if (sensitiveIssues.length && options.allowSensitiveExport !== true) {
        throw publicError('文稿包含可能的敏感内容。请在导出选项中确认已人工核对，或先移除相关内容。', 409, 'PRESENTATION_SENSITIVE_EXPORT_CONFIRMATION_REQUIRED');
    }
    return sensitiveIssues;
}

function exportRendererVersion(format, options = {}) {
    const font = format === 'pdf' && verifyCjkFont();
    const renderOptions = format === 'pptx'
        ? { includeNotes: options.includeNotes !== false, approved: Boolean(options.approved) }
        : format === 'png' || format === 'svg'
            ? { imageQuality: options.imageQuality || 'standard', slideIndex: Number(options.slideIndex || 0) }
            : format === 'html' ? { viewer: 2 } : font ? { font: font.sha256, face: font.faceName, subset: 2, approved: Boolean(options.approved) } : { approved: Boolean(options.approved) };
    const optionDigest = crypto.createHash('sha256').update(canonicalJson(renderOptions)).digest('hex').slice(0, 8);
    return `${PRESENTATION_RENDERER_VERSION}.${optionDigest}`;
}

function preparePresentationForExport(content, options = {}) {
    const source = normalizePresentation(content);
    const next = JSON.parse(JSON.stringify(source));
    const targetRatio = options.aspectRatio || source.aspectRatio;
    const targetSize = targetRatio === '4:3' ? { width: 960, height: 720 } : { width: 1280, height: 720 };
    if (targetRatio !== source.aspectRatio) {
        const scaleX = targetSize.width / source.width; const scaleY = targetSize.height / source.height;
        const uniformScale = Math.min(scaleX, scaleY);
        next.aspectRatio = targetRatio;
        next.slides.forEach(slide => slide.elements.forEach(element => {
            element.x = Math.max(0, Math.min(targetSize.width, Math.round(element.x * scaleX)));
            element.y = Math.max(0, Math.min(targetSize.height, Math.round(element.y * scaleY)));
            element.width = Math.max(1, Math.min(targetSize.width - element.x, Math.round(element.width * scaleX)));
            element.height = Math.max(1, Math.min(targetSize.height - element.y, Math.round(element.height * scaleY)));
            if (element.style) {
                if (typeof element.style.fontSize === 'number') {
                    element.style.fontSize = Math.max(6, Math.round(element.style.fontSize * uniformScale * 100) / 100);
                }
                if (typeof element.style.padding === 'number') {
                    element.style.padding = Math.max(0, Math.round(element.style.padding * uniformScale * 100) / 100);
                }
                if (typeof element.style.strokeWidth === 'number' && element.style.strokeWidth > 0) {
                    element.style.strokeWidth = Math.max(0.5, Math.round(element.style.strokeWidth * uniformScale * 100) / 100);
                }
                if (typeof element.style.radius === 'number' && element.style.radius > 0) {
                    element.style.radius = Math.max(0, Math.round(element.style.radius * uniformScale * 100) / 100);
                }
            }
        }));
    }
    next.slides.forEach((slide, index) => {
        const existing = slide.elements.find(element => element.id === 'pivotBrand_page');
        if (!options.includePageNumbers) {
            slide.elements = slide.elements.filter(element => element.id !== 'pivotBrand_page');
            return;
        }
        const text = (index + 1) + ' / ' + next.slides.length;
        if (existing) {
            existing.content = { ...existing.content, text };
            existing.width = Math.max(existing.width, 76);
            existing.x = Math.min(existing.x, targetSize.width - existing.width - 12);
            return;
        }
        const color = readableTextColor(slide.background?.fill || next.theme?.colors?.background || '#FFFFFF', '#475569');
        slide.elements.push({ id: 'pivotBrand_page', type: 'text', x: targetSize.width - 104, y: targetSize.height - 32,
            width: 80, height: 24, rotation: 0, zIndex: 999, locked: true, visible: true, sourceRefs: [], content: { text },
            style: { fontFamily: next.theme.fonts.body, fontSize: 12, fontWeight: 400, color, align: 'right', verticalAlign: 'middle', lineHeight: 1, padding: 0 } });
    });
    if (options.fontStrategy === 'fallback') {
        next.theme.fonts = { heading: 'Microsoft YaHei', body: 'Microsoft YaHei' }; next.theme.fontAssets = { heading: '', body: '' };
        next.slides.forEach(slide => slide.elements.forEach(element => { if (element.type === 'text') element.style.fontFamily = 'Microsoft YaHei'; }));
    }
    if (options.showSourceRefs) {
        const sourceTitle = new Map(next.sources.map(source => [source.id, source.title]));
        next.slides.forEach(slide => {
            const refs = [...new Set([...slide.sourceRefs, ...slide.elements.filter(element => element.visible).flatMap(element => element.sourceRefs || [])])].filter(ref => sourceTitle.has(ref));
            if (!refs.length || slide.elements.some(element => element.id === 'pivotExport_sources')) return;
            const width = targetSize.width; const height = targetSize.height;
            const slideBg = slide.background?.fill || next.theme?.colors?.background || '#FFFFFF';
            const footerColor = readableTextColor(slideBg, '#475569');
            slide.elements.push({ id: 'pivotExport_sources', type: 'text', x: 48, y: height - 32, width: width - (options.includePageNumbers ? 176 : 96), height: 24, rotation: 0, zIndex: 999, locked: true, visible: true, sourceRefs: refs, content: { text: '来源：' + refs.map(ref => sourceTitle.get(ref)).join('；') }, style: { fontFamily: 'Microsoft YaHei', fontSize: 12, fontWeight: 400, color: footerColor, align: 'left', verticalAlign: 'middle', lineHeight: 1.15, italic: false, underline: false, bullet: false, padding: 0 } });
        });
    }
    return normalizePresentation(next);
}

function createExportService(deps) {
    const { getPresentationRow, assertPresentationOwnerOrAdmin, toPublicPresentation, resolvePresentationAssets } = deps;

    async function createPresentationExport(user, clientId, format, options = {}, taskContext = {}) {
        taskContext.signal?.throwIfAborted();
        const normalizedFormat = String(format || '').toLowerCase();
        if (!EXPORT_FORMATS.has(normalizedFormat)) throw publicError('仅支持导出 PPTX、PDF、HTML、PNG 或单页 SVG。', 400, 'PRESENTATION_EXPORT_FORMAT_INVALID');
        const currentRow = await getPresentationRow(user, clientId, { includeContent: true });
        if (!currentRow) throw publicError('演示文稿不存在或无权访问。', 404, 'PRESENTATION_NOT_FOUND');
        assertPresentationOwnerOrAdmin(user, currentRow);
        const current = toPublicPresentation(currentRow, { includeContent: true });
        if (current.generation?.native && (current.content.template.snapshotDigest !== current.template.snapshotDigest
            || current.content.title !== current.title)) throw publicError('文稿属性与确认稿不一致，请重新核对后导出。', 409, 'PRESENTATION_APPROVAL_MISMATCH');
        if (current.generation?.pending.length && ['pptx', 'pdf', 'html'].includes(normalizedFormat)) {
            throw publicError('此草稿仍有大纲页面待生成，请先补齐缺页再导出整份文稿。', 409, 'PRESENTATION_GENERATION_INCOMPLETE');
        }
        if (options.allowSensitiveExport === true && (options.baseVersion !== Number(current.version) || options.baseDigest !== current.contentDigest)) {
            throw publicError('请在当前文稿版本重新确认敏感内容后导出。', 409, 'PRESENTATION_SENSITIVE_EXPORT_VERSION_CHANGED');
        }
        if ((options.baseVersion !== undefined && options.baseVersion !== Number(current.version))
            || (options.baseDigest !== undefined && options.baseDigest !== current.contentDigest)) {
            throw publicError('文稿已有更新，请同步最新内容后重新导出。', 409, 'PRESENTATION_EXPORT_VERSION_CHANGED');
        }
        const tenant = await assertTenantContext(user);
        let artifact = await getAgentArtifactForUser(current.artifactId, user);
        if (!artifact) throw publicError('演示文稿产物不存在或无权导出。', 404, 'PRESENTATION_ARTIFACT_NOT_FOUND');
        const normalizedOptions = normalizeExportOptions(options);
        const approval = await require('./presentation-approved-delivery').verifyApprovedDelivery(user, currentRow.generation_json, current.content, normalizedFormat, normalizedOptions);
        const approved = Boolean(approval);
        if (['png', 'svg'].includes(normalizedFormat)) {
            const index = options.slideId !== undefined
                ? current.content.slides.findIndex(slide => slide.id === options.slideId)
                : Number(options.slideIndex ?? 0);
            if (!Number.isInteger(index) || index < 0 || index >= current.content.slides.length) {
                const target = options.slideId === undefined ? '页码' : '页面';
                throw publicError(`要导出的 PPT ${target}不存在，请重新选择。`, 400, 'PRESENTATION_SLIDE_NOT_FOUND');
            }
            normalizedOptions.slideIndex = index;
        }
        const exportContent = preparePresentationForExport(current.content, normalizedOptions);
        const exportValidation = runPresentationValidation(exportContent);
        const sensitiveIssues = assertSensitiveExportAllowed(exportValidation, normalizedOptions);
        const irDigest = computePresentationDigest(exportContent);
        if (taskContext.runId) artifact = await createOrUpdateRunArtifact({ runId: taskContext.runId, user, type: `presentation_${crypto.createHash('sha256').update(current.id).digest('hex').slice(0, 16)}`,
            title: current.title, content: serializeJson(exportContent), note: '演示文稿任务导出' });
        // PPTX 备注、PNG 页码与清晰度不会改变文稿 IR，需通过确定性渲染配置区分缓存。
        const rendererVersion = exportRendererVersion(normalizedFormat, normalizedOptions);
        const registrationVersion = rendererVersion.slice(0, 16) + '.' + crypto.createHash('sha256').update(rendererVersion + irDigest).digest('hex').slice(0, 15);
        const recordApprovedExport = async () => {
            if (approved && !taskContext.guard) await require('./presentation-production-trials').delivery(user, tenant.tenantId,
                { planId: approval.plan.id, templateId: current.template.id }, 'readback', 'complete',
                { completedAt: current.generation.native.completedAt, files: [{ status: 'ready', format: normalizedFormat, checkedAt: new Date().toISOString() }] });
        };
        const existing = await queryOne(`
            SELECT * FROM agent_artifact_renditions
            WHERE tenant_id = ? AND artifact_id = ? AND ir_digest = ? AND format = ? AND renderer_version = ? AND status = 'ready'
        `, [tenant.tenantId, artifact.id, irDigest, normalizedFormat, rendererVersion]);
        const register = async (executor, rendition, checks) => {
            taskContext.signal?.throwIfAborted();
            await taskContext.guard?.(executor);
            const unchanged = await executor.queryOne(`SELECT id FROM presentation_documents WHERE id=? AND tenant_id=?
                AND owner_user_id=? AND deleted_at IS NULL AND current_version=? AND template_digest=?
                AND content_json::jsonb IS NOT DISTINCT FROM ?::jsonb FOR UPDATE`,
            [currentRow.id, tenant.tenantId, currentRow.owner_user_id, current.version, current.template.snapshotDigest,
                currentRow.content_from_version ? null : serializeJson(current.content)]);
            if (!unchanged) throw publicError('导出期间文稿已更新，请同步后重试。', 409, 'PRESENTATION_EXPORT_VERSION_CHANGED');
            return executor.queryOne(`
            INSERT INTO presentation_exports (presentation_id, version, rendition_id, format, renderer_version, status, created_by, checks_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'ready', ?, ?::jsonb, NOW(), NOW())
            ON CONFLICT (presentation_id, version, format, renderer_version) DO UPDATE SET rendition_id = EXCLUDED.rendition_id, status = 'ready', checks_json=EXCLUDED.checks_json, updated_at = NOW()
            RETURNING *
        `, [currentRow.id, current.version, rendition.id, normalizedFormat, registrationVersion, user.id, checks && serializeJson(checks)]);
        };
        if (existing) {
            const previous = await queryOne('SELECT checks_json FROM presentation_exports WHERE rendition_id=? AND presentation_id=? LIMIT 1', [existing.id, currentRow.id]);
            if (approved && previous?.checks_json?.approved !== true && ['pptx', 'pdf', 'html'].includes(normalizedFormat)) {
                throw publicError('缺少此版本的成稿核验记录，请重新生成。', 409, 'PRESENTATION_APPROVAL_MISMATCH');
            }
            await transaction(executor => register(executor, existing, previous?.checks_json));
            await recordApprovedExport();
            if (sensitiveIssues.length) await recordDeliveryEvent({ tenantId: tenant.tenantId, renditionId: existing.id, runId: existing.run_id,
                toolCallId: existing.tool_call_id, actorType: 'user', actorId: String(user.id), eventType: 'presentation_render',
                pathHint: `${current.title}.${normalizedFormat}`, contentDigest: existing.content_digest, decisionReason: `用户已确认 ${sensitiveIssues.length} 项可能的敏感内容后复用导出。` });
            return { rendition: existing, reused: true, validation: exportValidation, exportChecks: previous?.checks_json };
        }
        const contentBuffer = Buffer.from(serializeJson(exportContent), 'utf8');
        const irObject = await putBuffer({ buffer: contentBuffer, mimeType: 'application/json; charset=utf-8', tenantId: tenant.tenantId, ownerUserId: user.id, kind: 'presentation_ir', staged: true });
        const assets = await resolvePresentationAssets(user, exportContent, { presentationId: current.id });
        const rendering = { ...normalizedOptions, approved, signal: taskContext.signal, assetResolver: async ref => assets.get(ref) || null };
        if (approved && ['pptx', 'pdf', 'html'].includes(normalizedFormat)) {
            await taskContext.phase?.('validation');
            await require('./presentation-approved-delivery').checkReadability(exportContent, rendering);
        }
        await taskContext.phase?.('export');
        const rendered = await renderPresentation(exportContent, normalizedFormat, rendering);
        await taskContext.phase?.('readback');
        const exportChecks = normalizedFormat === 'pptx' && approved
            ? await require('./outline/outline-package-review').verifyOutlinePackage(rendered.buffer, approval.plan, { ...approval, exported: exportContent, options: rendering })
            : normalizedFormat === 'pptx' ? await require('./presentation-export-verification').verifyPptxExport(rendered.buffer, exportContent, rendering)
            : normalizedFormat === 'pdf' ? await require('./presentation-pdf-review').verifyPdfExport(rendered.buffer, exportContent, rendering)
            : normalizedFormat === 'html' ? require('./presentation-html').verifyHtml(rendered.buffer, exportContent) : null;
        if (exportChecks) {
            exportChecks.approved = approved;
            if (approved && approval?.plan) {
                exportChecks.planId = approval.plan.id;
                exportChecks.planDigest = approval.plan.digest;
            }
        }
        if (exportChecks?.status === 'blocked') {
            const firstIssue = (exportChecks.issues || []).find(item => item?.message)?.message;
            const detail = firstIssue ? `（${firstIssue}）` : '';
            throw publicError(`${normalizedFormat.toUpperCase()} 导出内容未通过完整性核验${detail}，请查看源稿后重试。`, 422, 'PRESENTATION_EXPORT_CONTENT_INVALID');
        }
        taskContext.signal?.throwIfAborted();
        const output = await putBuffer({ buffer: rendered.buffer, mimeType: rendered.mimeType, tenantId: tenant.tenantId, ownerUserId: user.id, kind: `presentation_${normalizedFormat}`, staged: true });
        const runId = taskContext.runId || `standalone-artifact:${artifact.id}`;
        const toolCallId = taskContext.toolCallId || `presentation:${artifact.id}:v${current.version}:${normalizedFormat}`;
        const { rendition, reused } = await transaction(async executor => {
            taskContext.signal?.throwIfAborted();
            const inserted = await executor.queryOne(`
            INSERT INTO agent_artifact_renditions
                (tenant_id, artifact_id, run_id, tool_call_id, created_by, ir_ref, ir_digest, format, renderer_version, content_digest, mime_type, byte_size, storage_ref, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', NOW())
            ON CONFLICT (tenant_id, artifact_id, ir_digest, format, renderer_version) DO NOTHING
            RETURNING *
        `, [tenant.tenantId, artifact.id, runId, toolCallId, user.id, buildCasRef(irObject.objectId), irDigest, normalizedFormat, rendererVersion, output.contentDigest, output.mimeType, output.byteSize, buildCasRef(output.objectId)]);
            const ready = inserted || await executor.queryOne(`SELECT * FROM agent_artifact_renditions
                WHERE tenant_id=? AND artifact_id=? AND ir_digest=? AND format=? AND renderer_version=? AND status='ready'`,
            [tenant.tenantId, artifact.id, irDigest, normalizedFormat, rendererVersion]);
            if (!ready) throw publicError('导出登记状态已变化，请重试。', 409, 'PRESENTATION_EXPORT_BUSY');
            if (inserted) {
                await incrementRefCount(irObject.objectId, 1, { executor });
                await incrementRefCount(output.objectId, 1, { executor });
            }
            await register(executor, ready, exportChecks);
            return { rendition: ready, reused: !inserted };
        });
        await recordApprovedExport();
        const validationDecision = sensitiveIssues.length
            ? `用户已确认 ${sensitiveIssues.length} 项可能的敏感内容后导出。`
            : exportValidation.status === 'blocked'
            ? `用户在 ${Number(exportValidation.summary?.blocking || 0)} 个阻断级版式问题仍存在时发起导出。`
            : exportValidation.status === 'warning'
                ? `用户在 ${Number(exportValidation.summary?.warnings || 0)} 个建议修复项仍存在时发起导出。`
                : '';
        await recordDeliveryEvent({
            tenantId: tenant.tenantId, renditionId: rendition.id, runId, toolCallId, actorType: 'user', actorId: String(user.id),
            eventType: 'presentation_render', pathHint: `${current.title}.${normalizedFormat}`, contentDigest: rendition.content_digest,
            decisionReason: validationDecision
        });
        return { rendition, reused, validation: exportValidation, exportChecks, durationMs: rendered.durationMs };
    }

    async function listPresentationExports(user, clientId) {
        const current = await getPresentationRow(user, clientId, { includeContent: true });
        if (!current) return null;
        assertPresentationOwnerOrAdmin(user, current);
        const rows = await query(`
            SELECT e.*, r.content_digest, r.mime_type, r.byte_size
            FROM presentation_exports e LEFT JOIN agent_artifact_renditions r ON r.id = e.rendition_id
            WHERE e.presentation_id = ? ORDER BY e.updated_at DESC
        `, [current.id]);
        return rows.map(row => ({ id: Number(row.id), renditionId: Number(row.rendition_id), version: Number(row.version), format: row.format, status: row.status, checks: row.checks_json, rendererVersion: row.renderer_version, contentDigest: row.content_digest || '', mimeType: row.mime_type || '', byteSize: Number(row.byte_size || 0), createdAt: row.created_at, updatedAt: row.updated_at }));
    }

    return {
        createPresentationExport,
        listPresentationExports
    };
}

module.exports = {
    createExportService,
    assertSensitiveExportAllowed,
    exportRendererVersion,
    normalizeExportOptions,
    preparePresentationForExport
};
