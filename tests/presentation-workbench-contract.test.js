const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const { createPresentationsRouter } = require('../server/routes/apps/presentations');

function source(relativePath) {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('PPT 应用在应用中心、按需脚本和受控模块 API 之间完整接线', () => {
    const registry = source('client/chat/apps-workbench-core.js');
    const workspace = source('client/chat/partials/workspaces/apps.html');
    const editor = source('client/chat/apps-workbench-presentations.js');
    const generation = source('client/chat/apps-workbench-presentations-generation.js');
    const creation = source('client/chat/apps-workbench-presentation-creation.js');
    const catalog = source('client/chat/apps-workbench-presentation-catalog.js');
    const legacyViewer = source('client/chat/apps-workbench-presentation-legacy-viewer.js');
    const generationDrafts = source('server/services/presentations/presentation-generation-drafts.js');
    const presenter = source('client/chat/apps-workbench-presentations-presenter.js');
    assert.match(registry, /id:\s*'presentations'/);
    assert.match(registry, /showPresentationsAppFromRegistry/);
    assert.match(registry, /apps-workbench-presentations\.js/);
    assert.match(workspace, /id="presentations-view"/);
    const totalDivOpens = (workspace.match(/<div\b[^>]*>/gi) || []).length;
    const totalDivCloses = (workspace.match(/<\/div>/gi) || []).length;
    assert.equal(totalDivOpens, totalDivCloses, 'apps.html 中 <div> 与 </div> 必须成对闭合，避免子应用视图脱离工作台主体');
    const beforePresentations = workspace.slice(
        workspace.indexOf('<section id="apps-workbench-modal"'),
        workspace.indexOf('<div id="presentations-view"')
    );
    const presentationsDepth = (beforePresentations.match(/<div\b[^>]*>/gi) || []).length
        - (beforePresentations.match(/<\/div>/gi) || []).length;
    assert.equal(presentationsDepth, 2, '#presentations-view 必须位于 .apps-workspace-modal > .apps-workspace-body 内，否则打开 PPT 会显示空白');
    assert.match(workspace, /id="presentation-export-pptx-btn"/);
    assert.match(workspace, /id="presentation-template-package-input"/);
    assert.match(workspace, /.pptx/);
    assert.match(workspace, /id="presentation-submit-template-review-btn"/);
    assert.match(workspace, /id="presentation-review-template-btn"/);
    assert.match(editor, /const reapplying = String\(templateId\) === String\(currentTemplateId \|\| ''\)/);
    assert.match(editor, /重新套用当前模板/);
    assert.match(workspace, /id="presentation-ai-continue-btn"/);
    assert.match(workspace, /id="presentation-ai-layout-variants-btn"/);
    assert.match(workspace, /id="presentation-layout-variants"/);
    assert.match(workspace, /id="presentation-ai-validate-btn"/);
    assert.match(workspace, /id="presentation-ai-stop-btn"/);
    assert.match(workspace, /id="presentation-create-stop-btn"/);
    assert.match(workspace, /id="presentation-create-submit-btn"[^>]+>生成大纲/);
    assert.match(workspace, /id="presentation-outline-review"/);
    assert.match(workspace, /id="presentation-outline-confirm-btn"[^>]+>确认大纲并生成页面/);
    assert.match(workspace, /id="presentation-create-ai-btn"[^>]+>智能制作</);
    assert.match(workspace, /id="presentation-create-communication-mode"/);
    assert.doesNotMatch(workspace, /id="presentation-create-master-mode-btn"/);
    assert.doesNotMatch(workspace, /id="presentation-create-standard-mode-btn"/);
    assert.doesNotMatch(workspace, /id="presentation-outline-fallback-btn"/);
    assert.match(workspace, /id="presentation-blank-create-modal"/);
    assert.doesNotMatch(workspace, /高保真/);
    assert.doesNotMatch(legacyViewer, /高保真/);
    assert.match(workspace, /id="presentation-speaker-notes"/);
    assert.match(workspace, /id="presentation-delivery-guide-btn"/);
    assert.match(workspace, /id="presentation-chart-insert-narrative"/);
    assert.match(workspace, /id="presentation-chart-create-backup"/);
    assert.match(workspace, /id="presentation-evidence-panel"/);
    assert.match(workspace, /id="presentation-evidence-list"/);
    assert.match(workspace, /id="presentation-presenter-modal"/);
    assert.match(workspace, /id="presentation-presenter-btn"/);
    assert.match(workspace, /id="presentation-assets-panel"/);
    assert.match(workspace, /id="presentation-rich-asset-input"/);
    assert.match(workspace, /id="presentation-transition-select"/);
    assert.match(workspace, /id="presentation-remote-start-btn"/);
    assert.match(workspace, /id="presentation-create-from-artifact-btn"/);
    assert.match(workspace, /id="presentation-set-cover-btn"/);
    assert.match(workspace, /id="presentation-element-animation"/);
    assert.match(workspace, /id="presentation-sync-btn"/);
    assert.match(workspace, /id="presentation-toggle-slide-review-btn"/);
    assert.match(workspace, /id="presentation-create-version-btn"/);
    assert.match(editor, /function createMilestoneVersion/);
    assert.doesNotMatch(workspace, /id="presentation-outline-modal"/);
    assert.doesNotMatch(presenter, /function outlineMarkdown/);
    assert.doesNotMatch(presenter, /createElement\('ul'\)/);
    assert.doesNotMatch(presenter, /presentation-outline-page-number/);
    assert.match(presenter, /function renderEvidence/);
    assert.match(generation, /materials: content\.sources \|\| \[\]/);
    assert.match(editor, /apps-workbench-presentations-generation/);
    assert.match(workspace, /id="presentation-fill-missing-btn"/);
    assert.match(generation, /pending\.draftId/);
    assert.match(generationDrafts, /planApproval: \{ outline: generation\.input\.outline \}/);
    assert.match(editor, /apps-workbench-presentation-creation/);
    assert.match(creation, /确认大纲并开始制作/);
    assert.match(creation, /await helpers\.generation\.generateSlides\(review\.outline/);
    assert.doesNotMatch(catalog, /按大纲制作/);
    assert.match(catalog, /使用此制作模板/);
    const nativeScript = fs.readFileSync(path.join(__dirname, '../client/chat/apps-workbench-presentation-native.js'), 'utf8');
    assert.doesNotMatch(workspace, /<strong>导入本地 PPTX<\/strong>/);
    assert.doesNotMatch(workspace, /data-presentation-open-current-native/);
    assert.doesNotMatch(nativeScript, /继续编辑 PPTX|presentation-native-documents|presentation-native-current-btn|presentation-native-entry-grid|presentation-native-picker-modal/);
    assert.match(nativeScript, /function pickLocalPptx/);
    assert.match(nativeScript, /data-presentation-open-current-native/);
    const libraryScript = fs.readFileSync(path.join(__dirname, '../client/chat/apps-workbench-presentations-library.js'), 'utf8');
    assert.match(libraryScript, /function chooseDuplicateSource/);
    assert.match(libraryScript, /\['删除', 'purge', 'btn-danger'\]/);
    assert.match(libraryScript, /\['删除', 'purge', 'btn-danger-outline'\]/);
    assert.match(libraryScript, /\?permanent=true/);
    assert.doesNotMatch(libraryScript, /commands\.push\(\['复制原交付稿'/);
    assert.match(editor, /exposeModule\?\.\('apps\.presentations'/);
    assert.doesNotMatch(editor, /window\.Pivot\.legacy\.showPresentationsApp\s*=/);
});

test('PPT API 提供文稿、版本、素材、模板包、AI、检查与导出端点', () => {
    const passthrough = (_req, _res, next) => next?.();
    const upload = { single: () => passthrough };
    const router = createPresentationsRouter({ authMiddleware: passthrough, logAction: () => {}, uploadLimiter: passthrough, upload });
    const routes = router.stack.filter(layer => layer.route).map(layer => `${Object.keys(layer.route.methods).join(',')}:${layer.route.path}`);
    [
        'get:/apps/presentations',
        'post:/apps/presentations',
        'post:/apps/presentations/templates/import',
        'post:/apps/presentations/templates/import/preview',
        'get:/apps/presentations/templates/import/:taskId',
        'delete:/apps/presentations/templates/import/:taskId',
        'post:/apps/presentations/templates/:id/submit-review',
        'post:/apps/presentations/templates/:id/review',
        'get:/apps/presentations/templates/statistics',
        'get:/apps/presentations/templates/:id/package',
        'get:/apps/presentations/templates/:id/import-report',
        'get:/apps/presentations/templates/:id/source',
        'post:/apps/presentations/templates/:id/reparse',
        'post:/apps/presentations/assets/publish',
        'post:/apps/presentations/ai/outline',
        'post:/apps/presentations/ai/slides',
        'post:/apps/presentations/:id/ai/fill-missing',
        'get:/apps/presentations/:id/contact-sheet',
        'post:/apps/presentations/:id/contact-sheet/patches',
        'post:/apps/presentations/ai/continue',
        'post:/apps/presentations/layout-variants',
        'post:/apps/presentations/ai/rewrite',
        'post:/apps/presentations/ai/validate',
        'put:/apps/presentations/:id/slides/:slideId/review',
        'post:/apps/presentations/data-chart',
        'put:/apps/presentations/:id/content',
        'post:/apps/presentations/:id/rollback',
        'post:/apps/presentations/:id/export',
        'get:/apps/presentations/:id/delivery-guide',
        'get:/apps/presentations/:id/render-quality',
        'put:/apps/presentations/:id/favorite',
        'get:/apps/presentations/metrics',
        'get:/apps/presentations/remote/:token/state',
        'get:/apps/presentations/remote/:token/assets',
        'post:/apps/presentations/:id/remote-sessions',
        'put:/apps/presentations/remote-sessions/:sessionId/slide',
        'delete:/apps/presentations/remote-sessions/:sessionId',
        'get:/apps/presentations/assets',
        'post:/apps/presentations/from-artifact/:artifactId'
    ].forEach(expected => assert.ok(routes.includes(expected), `missing ${expected}`));
});

test('PPT 迁移建立版本、模板、素材和导出审计业务表', () => {
    const migration = source('server/db/migrations/presentation-workbench.js');
    ['presentation_documents', 'presentation_versions', 'presentation_templates', 'presentation_assets', 'presentation_exports']
        .forEach(table => assert.match(migration, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`)));
    assert.match(migration, /tenant_id BIGINT NOT NULL/);
    assert.match(migration, /owner_user_id BIGINT NOT NULL/);
    assert.match(migration, /202609220001_presentation_workbench_foundation/);
    const library = source('server/db/migrations/presentation-library-features.js');
    assert.match(library, /presentation_document_favorites/);
    assert.match(library, /tags_json/);
    const governance = source('server/db/migrations/presentation-product-governance.js');
    assert.match(governance, /202609230002_presentation_product_governance/);
    assert.match(governance, /presentation_ai_requests/);
    assert.match(governance, /pending_review/);
    const organizationControls = source('server/db/migrations/presentation-organization-controls.js');
    const brandAssets = source('server/db/migrations/presentation-brand-assets.js');
    assert.match(organizationControls, /department_name/);
    assert.match(organizationControls, /department/);
    assert.match(brandAssets, /presentation_asset_scope_check/);
    assert.match(brandAssets, /organization/);
    const draftMigration = source('server/db/migrations/presentation-draft-content.js');
    assert.match(draftMigration, /202610230001_presentation_draft_content/);
    assert.match(draftMigration, /content_json/);
    assert.match(draftMigration, /validation_json/);
    const presentationRoutes = source('server/routes/apps/presentations.js');
    const editor = source('client/chat/apps-workbench-presentations.js');
    assert.match(presentationRoutes, /Idempotency-Key/);
    assert.match(presentationRoutes, /AbortController/);
    assert.match(presentationRoutes, /PRESENTATION_AI_CANCELLED/);
    assert.match(presentationRoutes, /retryMalformedJson:\s*true/);
    assert.match(presentationRoutes, /PRESENTATION_AI_JSON_REPAIR_FAILED/);
    assert.match(presentationRoutes, /generateRosterPages/);
    assert.match(presentationRoutes, /_missing_pages/);
    assert.match(presentationRoutes, /filterOutlineSourceRefs/);
    const service = source('server/services/presentations/presentation-service.js');
    const templateService = source('server/services/presentations/presentation-template-service.js');
    const assetService = source('server/services/presentations/presentation-asset-service.js');
    assert.match(service, /owner_user_id = ?/);
    assert.match(templateService, /status IN \('draft', 'pending_review', 'unpublished'\)/);
    assert.match(presentationRoutes, /ON CONFLICT \(tenant_id, user_id, idempotency_key\) DO NOTHING/);
    assert.match(presentationRoutes, /PRESENTATION_AI_REQUEST_IN_PROGRESS/);
    assert.match(editor, /beginAiRequest/);
    assert.match(editor, /continuePresentation/);
    assert.match(editor, /runAiContentValidation/);
    assert.match(editor, /openPresenterMode/);
    assert.match(editor, /renderPresenterMode/);
    assert.match(editor, /movePresenterSlide/);
    assert.match(editor, /startPresentationSync/);
    assert.match(editor, /syncRemotePresentation/);
    assert.match(editor, /createRefresh/);
    assert.match(source('client/chat/apps-workbench-presentations-realtime.js'), /远端有更新/);
    const pptxImporter = source('server/services/presentations/presentation-pptx-template-import.js');
    assert.match(pptxImporter, /MAX_PPTX_TEMPLATE_UNCOMPRESSED_BYTES/);
    assert.match(pptxImporter, /复杂或无法映射的动画/);
    assert.match(pptxImporter, /MAX_PPTX_TEMPLATE_COMPRESSION_RATIO/);
    assert.match(pptxImporter, /relationshipId/);
    const templateVersionMigration = source('server/db/migrations/presentation-template-versions.js');
    assert.match(templateVersionMigration, /presentation_template_versions/);
    assert.match(templateVersionMigration, /source_object_id/);
    assert.match(presentationRoutes, /createPresentationTemplateImportJob/);
    assert.match(presentationRoutes, /runPresentationTemplateImportJob/);
    const templateImportJobMigration = source('server/db/migrations/presentation-template-import-jobs.js');
    assert.match(templateImportJobMigration, /presentation_template_import_jobs/);
    assert.match(templateImportJobMigration, /source_object_id/);
    assert.match(presentationRoutes, /setPresentationFavorite/);
    assert.match(editor, /presentation-library-search/);
    const libraryClient = source('client/chat/apps-workbench-presentations-library.js');
    assert.match(editor, /\.runAction\(docAction/u);
    assert.match(libraryClient, /action === 'favorite'/u);
    assert.match(editor, /startPresentationSync/);
    const presentationService = source('server/services/presentations/presentation-service.js');
    const presentationPresenter = source('client/chat/apps-workbench-presentations-presenter.js');
    assert.match(presentationService, /PRESENTATION_EDIT_FORBIDDEN/);
    assert.match(presentationService, /PRESENTATION_COMMENT_FORBIDDEN/);
    assert.match(presentationService, /assertPresentationEditor\(user, (?:current|currentRow)\)/);
    assert.match(presentationService, /const artifactOwner = Number\(current\.owner_user_id\)/);
    assert.match(presentationService, /presentation_versions.created_by/);
    assert.match(presentationService, /presentation_document_favorites/);
    assert.match(presentationService, /createPresentationRemoteSession/);
    assert.match(assetService, /PRESENTATION_ASSET_TYPE_MISMATCH/);
    assert.match(editor, /startRemotePresentation/);
    assert.match(editor, /loadPresentationMetrics/);
    const richMedia = source('server/db/migrations/presentation-rich-media.js');
    const remotePresenting = source('server/db/migrations/presentation-remote-presenting.js');
    assert.match(richMedia, /asset_type/);
    assert.match(remotePresenting, /presentation_remote_sessions/);
    assert.match(source('server/services/presentations/presentation-vba.js'), /VBA_RISK_DETECTED/);
    assert.match(presentationService, /createPresentationFromArtifact/);
    assert.match(presentationService, /attachApprovedOutline/);
    assert.match(presentationService, /withoutPlanApproval/);
    assert.match(presentationService, /reviewPresentationSlide/);
    assert.match(presentationRoutes, /PRESENTATION_SLIDE_APPROVED/);
    assert.match(presentationRoutes, /buildPresentationDataNarrative/);
    assert.match(presentationRoutes, /buildPresentationDeliveryGuide/);
    assert.match(presentationRoutes, /runRenderedPresentationQuality/);
    assert.match(presentationRoutes, /registerPresentationLayoutRoutes\(router/);
    assert.match(source('server/routes/apps/presentation-layout.js'), /buildSlideLayoutVariants\(slide/);
    assert.match(editor, /presentation-toggle-slide-review-btn/);
    assert.match(presentationPresenter, /function formatChangeImpact/);
    assert.match(presentationPresenter, /function reviewActiveSlide/);
    assert.match(presentationPresenter, /function loadDeliveryGuide/);
    assert.match(presentationPresenter, /function generateLayoutVariants/);
    assert.match(presentationPresenter, /function applyLayoutVariant/);
    assert.match(presentationService, /createPresentationRemoteSession/);
    assert.match(presentationService, /inferPresentationAssetType/);
    assert.match(editor, /startPresentationRealtime/);
    assert.match(editor, /editing\.upload\(/);
    assert.match(source('client/chat/apps-workbench-presentation-editing.js'), /uploadRichAsset/);
    assert.match(editor, /setSelectedImageAsCover/);
});


test('PPT 产品级补齐覆盖完整文稿筛选、高级编辑、导出选项与质量元数据', () => {
    const workspace = source('client/chat/partials/workspaces/apps.html');
    const editor = source('client/chat/apps-workbench-presentations.js');
    const presenter = source('client/chat/apps-workbench-presentations-presenter.js');
    const service = source('server/services/presentations/presentation-service.js');
    const validation = source('server/services/presentations/presentation-validation.js');
    const exporter = source('server/services/presentations/presentation-export-service.js');
    const renderer = source('server/services/presentations/presentation-renderer.js');
    const qualityMigration = source('server/db/migrations/presentation-quality-metadata.js');
    ['presentation-library-created-by', 'presentation-library-template', 'presentation-library-status', 'presentation-library-updated-from', 'presentation-library-updated-to', 'presentation-create-duration', 'presentation-create-language', 'presentation-create-needs-charts', 'presentation-create-retain-sources', 'presentation-create-must-include', 'presentation-create-prohibited-content', 'presentation-copy-element-btn', 'presentation-group-elements-btn', 'presentation-replace-image-btn', 'presentation-table-add-row-btn', 'presentation-export-options-modal', 'presentation-export-allow-sensitive'].forEach(id => assert.ok(workspace.includes('id="' + id + '"'), id));
    ['syncLibraryFilters', 'copySelectedElements', 'pasteSelectedElements', 'groupSelectedElements', 'ungroupSelectedElements', 'alignSelectedElements', 'adjustTableStructure', 'replaceSelectedImage'].forEach(name => assert.ok(editor.includes('function ' + name), name));
    assert.match(source('client/chat/apps-workbench-presentations-persistence.js'), /function saveExportOptions/);
    assert.ok(presenter.includes('aspectRatio: options.aspectRatio'));
    assert.match(source('server/routes/apps/presentations.js'), /aspectRatio: req\.body\?\.aspectRatio/);
    const assetService = source('server/services/presentations/presentation-asset-service.js');
    assert.ok(assetService.includes('pixel_width'));
    assert.ok(service.includes('owner.username ILIKE'));
    assert.ok(service.includes('updated_at >= ?::date'));
    ['SOURCE_ATTRIBUTION_MISSING', 'FONT_FALLBACK_RISK', 'IMAGE_LOW_RESOLUTION', 'DATA_SOURCE_MISSING'].forEach(code => assert.ok(validation.includes(code), code));
    assert.ok(exporter.includes('preparePresentationForExport'));
    assert.ok(exporter.includes('PRESENTATION_SENSITIVE_EXPORT_CONFIRMATION_REQUIRED'));
    assert.ok(exporter.includes('includePageNumbers'));
    assert.ok(renderer.includes('LAYOUT_4x3'));
    assert.ok(qualityMigration.includes('pixel_width'));
    assert.match(editor, /zoom: 1/);
    assert.match(editor, /zoomSelect\.value = state\.zoomMode === 'fit' \? 'fit' : String\(state\.zoom\)/);
    assert.match(workspace, /option value="fit" selected>适应画布/);
    assert.match(workspace, /option value="1\.1">110%/);
    assert.match(source('client/chat/styles/workspaces/apps/presentations.css'), /\.presentation-stage-scroll\s*\{\s*padding:\s*16px\s+20px\s*;?\s*\}/);
});

test('已通过页转存为独立原生文稿后在文稿库列表可见，并支持打开、归档删除与自动刷新', async () => {
    const nativeDocs = require('../server/services/presentations/native/documents');
    const items = await nativeDocs.listSharedForLibrary({ id: 7 }, {}, {
        tenant: { tenantId: 1 },
        listRows: async () => [
            { id: 'native_passed_1', title: '季度汇报-已通过页面（部分文稿）', current_version: 1, updated_at: '2026-12-06T07:00:00Z', is_owner: true, collaborator_role: '', username: 'alice', nickname: 'Alice' },
            { id: 'native_shared_2', title: '他人共享原稿', current_version: 2, updated_at: '2026-12-06T06:00:00Z', is_owner: false, collaborator_role: 'editor', username: 'bob', nickname: 'Bob' }
        ]
    });
    assert.equal(items.length, 2);
    assert.deepEqual(
        { id: items[0].id, nativeDocument: items[0].nativeDocument, nativeShared: items[0].nativeShared, isOwner: items[0].isOwner, collaboratorRole: items[0].collaboratorRole },
        { id: 'native_passed_1', nativeDocument: true, nativeShared: false, isOwner: true, collaboratorRole: '' }
    );
    assert.deepEqual(
        { id: items[1].id, nativeDocument: items[1].nativeDocument, nativeShared: items[1].nativeShared, isOwner: items[1].isOwner, collaboratorRole: items[1].collaboratorRole },
        { id: 'native_shared_2', nativeDocument: true, nativeShared: true, isOwner: false, collaboratorRole: 'editor' }
    );

    const nativeRepo = source('server/repositories/presentation-native.js');
    assert.match(nativeRepo, /COALESCE\(t1\.input_request->>'sourceRenditionId',''\)=''/);
    assert.match(nativeRepo, /COALESCE\(t1\.input_request->>'presentationId',''\)=''/);

    const libraryClient = source('client/chat/apps-workbench-presentations-library.js');
    assert.match(libraryClient, /const isNative = Boolean\(doc\.nativeDocument \|\| doc\.nativeShared\);/);
    assert.match(libraryClient, /if \(nativeRow\) await requestJson\(API \+ '\/native\/documents\/' \+ encodeURIComponent/);

    const nativeClient = source('client/chat/apps-workbench-presentation-native.js');
    assert.match(nativeClient, /helpers\?\.loadDocuments\?\.\(\)\.catch\(\(\) => \{\}\);/);
    assert.match(source('client/chat/apps-workbench-presentations.js'), /nativeEditor\(\)\.bind\(state, \{ requestJson, loadDocuments, resumePresence, suspend: suspendStandard \}\)/);
});
