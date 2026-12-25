'use strict';

const { query, queryOne, execute, transaction } = require('../db/client');
const TOOL = 'presentation.native';
const RECOVERY_ANCHOR = "CASE WHEN status='expired' THEN LEAST(updated_at,expires_at) ELSE updated_at END";
const DISPOSABLE_WORKSPACE = `((status IN ('completed','cancelled') AND updated_at<NOW()-INTERVAL '1 hour')
    OR ((status IN ('failed','expired') OR status='working' AND expires_at<=NOW()) AND (${RECOVERY_ANCHOR})<NOW()-INTERVAL '24 hours'))
    AND COALESCE((result_json->>'_leaseUntil')::numeric,0)<extract(epoch from NOW()) AND result_json->>'workspaceCleanedAt' IS NULL`;
const json = value => typeof value === 'string' ? JSON.parse(value || '{}') : value || {};
const invalid = (message, code = 'PRESENTATION_NATIVE_CONFLICT', status = 409) => Object.assign(new Error(message), { code, status, statusCode: status, expose: true });

async function list(user, tenantId) {
    return query(`SELECT d.id,d.title,d.current_version,d.created_at,d.updated_at,(d.owner_user_id=?) AS is_owner,COALESCE(pc.role,'') AS collaborator_role
        FROM presentation_native_documents d
        LEFT JOIN presentation_native_collaborators pc ON pc.document_id=d.id AND pc.user_id=?
        WHERE d.tenant_id=? AND d.deleted_at IS NULL AND (d.owner_user_id=? OR pc.user_id IS NOT NULL)
        ORDER BY d.updated_at DESC LIMIT 100`, [user.id, user.id, tenantId, user.id]);
}
function nativeLibrarySource(user, tenantId, options = {}) {
    // 返回两类需要出现在文稿库列表的原生 PPTX 文稿：
    // 1) 他人共享给当前用户的原生文稿（pc.user_id IS NOT NULL）；
    // 2) 当前用户自己转存/导入的独立原生文稿（如「将已通过页转存为独立文稿」「手动编辑草稿副本」「导入或打开 PPTX」），
    //    排除由已完成完整制作任务（sourceRenditionId）或标准工作台文稿（presentationId）关联打开的副本，避免文稿库重复条目。
    // 从原稿选择器归档的关联文稿也必须能找回，恢复后再按正常列表去重。
    const archived = options.status === 'archived';
    const conditions = ['d.tenant_id=?', ...(archived
        ? ['d.deleted_at IS NOT NULL', 'd.owner_user_id=?']
        : ['d.deleted_at IS NULL',
            "((d.owner_user_id<>? AND pc.user_id IS NOT NULL) OR (d.owner_user_id=? AND COALESCE(t1.input_request->>'sourceRenditionId','')='' AND COALESCE(t1.input_request->>'presentationId','')=''))"])];
    const params = [user.id, user.id, tenantId, user.id, ...(!archived ? [user.id] : [])];
    if (options.search) {
        const escaped = String(options.search).replace(/[\\%_]/g, char => '\\' + char);
        conditions.push('d.title ILIKE ?');
        params.push('%' + escaped + '%');
    }
    if (options.createdBy) {
        const escaped = String(options.createdBy).replace(/[\\%_]/g, char => '\\' + char);
        conditions.push("(owner.username ILIKE ? OR COALESCE(owner.nickname,'') ILIKE ?)");
        params.push('%' + escaped + '%', '%' + escaped + '%');
    }
    if (options.updatedFrom) { conditions.push('d.updated_at >= ?::date'); params.push(options.updatedFrom); }
    if (options.updatedTo) { conditions.push("d.updated_at < (?::date + INTERVAL '1 day')"); params.push(options.updatedTo); }
    return { sql: `SELECT d.id,d.title,d.current_version,d.updated_at,d.deleted_at,(d.owner_user_id=?) AS is_owner,COALESCE(pc.role,'') AS collaborator_role,owner.username,owner.nickname
        FROM presentation_native_documents d
        LEFT JOIN presentation_native_collaborators pc ON pc.document_id=d.id AND pc.user_id=?
        LEFT JOIN presentation_native_versions v1 ON v1.document_id=d.id AND v1.version=1
        LEFT JOIN tool_tasks t1 ON t1.id=v1.job_id AND t1.tool_name='presentation.native'
        LEFT JOIN users owner ON owner.id=d.owner_user_id
        WHERE ${conditions.join(' AND ')}`, params };
}
async function listSharedForLibrary(user, tenantId, options = {}) {
    const { sql, params } = nativeLibrarySource(user, tenantId, options);
    const limit = Math.max(1, Math.min(Number(options.limit) || 50, 100));
    return query(`${sql} ORDER BY d.updated_at DESC,d.id DESC LIMIT ?`, [...params, limit]);
}
async function read(user, tenantId, id, version = null) {
    const row = await queryOne(`SELECT d.*,v.version,v.package_ref,v.package_digest,v.manifest_json,v.job_id,
            (d.owner_user_id=?) AS is_owner,
            COALESCE((SELECT pc.role FROM presentation_native_collaborators pc WHERE pc.document_id=d.id AND pc.user_id=? LIMIT 1),'') AS collaborator_role
        FROM presentation_native_documents d
        JOIN presentation_native_versions v ON v.document_id=d.id AND v.version=COALESCE(?::int,d.current_version)
        WHERE d.id=? AND d.tenant_id=? AND d.deleted_at IS NULL
          AND (d.owner_user_id=? OR EXISTS (SELECT 1 FROM presentation_native_collaborators pc WHERE pc.document_id=d.id AND pc.user_id=?))`, [user.id, user.id, version, id, tenantId, user.id, user.id]);
    return row ? { ...row, manifest_json: json(row.manifest_json) } : null;
}
async function header(user, tenantId, id, version = null) {
    return queryOne(`SELECT d.id,d.owner_user_id,d.current_version,d.tenant_id,d.title,v.version,v.package_ref,v.package_digest,
            (d.owner_user_id=?) AS is_owner,
            COALESCE((SELECT pc.role FROM presentation_native_collaborators pc WHERE pc.document_id=d.id AND pc.user_id=? LIMIT 1),'') AS collaborator_role
        FROM presentation_native_documents d
        JOIN presentation_native_versions v ON v.document_id=d.id AND v.version=COALESCE(?::int,d.current_version)
        WHERE d.id=? AND d.tenant_id=? AND d.deleted_at IS NULL
          AND (d.owner_user_id=? OR EXISTS (SELECT 1 FROM presentation_native_collaborators pc WHERE pc.document_id=d.id AND pc.user_id=?))`, [user.id, user.id, version, id, tenantId, user.id, user.id]);
}
async function versions(user, tenantId, id) {
    return query(`SELECT v.version,v.package_digest,v.created_at FROM presentation_native_versions v JOIN presentation_native_documents d ON d.id=v.document_id
        WHERE d.id=? AND d.tenant_id=? AND d.deleted_at IS NULL
          AND (d.owner_user_id=? OR EXISTS (SELECT 1 FROM presentation_native_collaborators pc WHERE pc.document_id=d.id AND pc.user_id=?))
        ORDER BY v.version DESC LIMIT 100`, [id, tenantId, user.id, user.id]);
}
async function readJob(user, id) {
    const row = await queryOne('SELECT * FROM tool_tasks WHERE id=? AND user_id=? AND tool_name=?', [id, user.id, TOOL]);
    return row ? { ...row, input_request: json(row.input_request), result_json: json(row.result_json) } : null;
}
async function latestJob(user) {
    return queryOne('SELECT id FROM tool_tasks WHERE user_id=? AND tool_name=? ORDER BY created_at DESC LIMIT 1', [user.id, TOOL]);
}
async function findImportedRendition(user, tenantId, renditionId, executor = { queryOne }) {
    return executor.queryOne(`SELECT t.id,t.status,d.id AS document_id
        FROM tool_tasks t LEFT JOIN presentation_native_versions v ON v.job_id=t.id AND v.version=1
        LEFT JOIN presentation_native_documents d ON d.id=v.document_id AND d.tenant_id=? AND d.owner_user_id=t.user_id AND d.deleted_at IS NULL
        WHERE t.user_id=? AND t.tool_name=? AND t.input_request->>'sourceRenditionId'=?
          AND ((t.status='completed' AND d.id IS NOT NULL) OR (t.status='working' AND t.tenant_id=? AND t.expires_at>NOW()))
        ORDER BY (t.status='completed') DESC,t.created_at DESC,t.id DESC LIMIT 1`, [tenantId, user.id, TOOL, renditionId, tenantId]);
}
async function lockImportedVersion(executor, user, tenantId, documentId, renditionId) {
    return executor.queryOne(`SELECT d.current_version,v.package_ref,v.package_digest,v.manifest_json
        FROM presentation_native_documents d JOIN presentation_native_versions v ON v.document_id=d.id AND v.version=d.current_version
        JOIN presentation_native_versions initial ON initial.document_id=d.id AND initial.version=1
        JOIN tool_tasks j ON j.id=initial.job_id AND j.user_id=d.owner_user_id AND j.tool_name=? AND j.status='completed'
        WHERE d.id=? AND d.owner_user_id=? AND d.tenant_id=? AND d.deleted_at IS NULL
          AND j.input_request->>'sourceRenditionId'=? FOR UPDATE OF d`, [TOOL, documentId, user.id, tenantId, String(renditionId)]);
}
async function admit(user, create, excluded = '') {
    return transaction(async client => {
        await client.queryOne("SELECT pg_advisory_xact_lock(hashtext('presentation-native:admission'))");
        const usage = await client.queryOne("SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE user_id=?)::int AS owned FROM tool_tasks WHERE tool_name=? AND id<>? AND status='working' AND expires_at>NOW()", [user.id, TOOL, excluded]);
        if (Number(usage.owned) >= 1 || Number(usage.total) >= 2) throw invalid('原稿编辑或视频任务正在执行，请等待完成或停止后重试。', 'PRESENTATION_NATIVE_BUSY', 429);
        return create(client);
    });
}
async function claim(user, id, lease, executor = { queryOne }) {
    return executor.queryOne(`UPDATE tool_tasks SET result_json=COALESCE(result_json,'{}'::jsonb)||jsonb_build_object('_lease',?::text,'_leaseUntil',extract(epoch from NOW())+180)
        WHERE id=? AND user_id=? AND tool_name=? AND status='working' AND expires_at>NOW() AND COALESCE((result_json->>'_leaseUntil')::numeric,0)<extract(epoch from NOW()) RETURNING id`, [lease, id, user.id, TOOL]);
}
async function checkpoint(user, id, lease, state, progress) {
    return queryOne(`UPDATE tool_tasks SET result_json=COALESCE(result_json,'{}'::jsonb)||?::jsonb||jsonb_build_object('_leaseUntil',extract(epoch from NOW())+180),updated_at=NOW()
        WHERE id=? AND user_id=? AND tool_name=? AND status='working' AND expires_at>NOW() AND result_json->>'_lease'=? RETURNING id`, [JSON.stringify({ state, progress }), id, user.id, TOOL, lease]);
}
async function release(user, id, lease) {
    await execute("UPDATE tool_tasks SET result_json=result_json-'_lease'-'_leaseUntil' WHERE id=? AND user_id=? AND tool_name=? AND result_json->>'_lease'=?", [id, user.id, TOOL, lease]);
}
async function resume(user, id) {
    return queryOne(`UPDATE tool_tasks SET status='working',error_code='',error_message='',expires_at=NOW()+INTERVAL '1 hour',updated_at=NOW(),result_json=result_json-'_lease'-'_leaseUntil'
        WHERE id=? AND user_id=? AND tool_name=? AND (${RECOVERY_ANCHOR})>NOW()-INTERVAL '24 hours'
          AND status IN ('failed','expired','working') AND COALESCE((result_json->>'_leaseUntil')::numeric,0)<extract(epoch from NOW())
          AND result_json->>'workspaceCleanedAt' IS NULL RETURNING id`, [id, user.id, TOOL]);
}
async function commit(user, tenantId, id, lease, request, output, executor = null) {
    const persist = async client => {
        const job = await client.queryOne("SELECT id FROM tool_tasks WHERE id=? AND user_id=? AND tool_name=? AND status='working' AND expires_at>NOW() AND result_json->>'_lease'=? AND (result_json->>'_leaseUntil')::numeric>extract(epoch from NOW()) FOR UPDATE", [id, user.id, TOOL, lease]);
        if (!job) throw invalid('原稿任务已停止或执行租约失效。');
        const existing = await client.queryOne('SELECT document_id,version FROM presentation_native_versions WHERE job_id=?', [id]);
        if (existing) return { ...existing, created: false };
        let version = 1;
        if (request.kind === 'import') {
            await client.execute('INSERT INTO presentation_native_documents(id,tenant_id,owner_user_id,title) VALUES(?,?,?,?)', [request.documentId, tenantId, user.id, request.title]);
        } else {
            const current = await client.queryOne(`SELECT d.current_version FROM presentation_native_documents d
                WHERE d.id=? AND d.tenant_id=? AND d.deleted_at IS NULL
                  AND (d.owner_user_id=? OR EXISTS (SELECT 1 FROM presentation_native_collaborators pc WHERE pc.document_id=d.id AND pc.user_id=? AND pc.role='editor'))
                FOR UPDATE OF d`, [request.documentId, tenantId, user.id, user.id]);
            if (!current || Number(current.current_version) !== request.baseVersion) throw invalid('文稿已有新版本，请刷新后核对修改，不会覆盖其他窗口的保存结果。');
            version = request.baseVersion + 1;
            await client.execute('UPDATE presentation_native_documents SET current_version=?,updated_at=NOW() WHERE id=?', [version, request.documentId]);
        }
        await client.execute('INSERT INTO presentation_native_versions(document_id,version,job_id,package_ref,package_digest,manifest_json,created_by) VALUES(?,?,?,?,?,?::jsonb,?)', [request.documentId, version, id, output.packageRef, output.packageDigest, JSON.stringify(output.manifest), user.id]);
        for (const objectId of new Set(output.objectIds || [])) {
            const referenced = await client.queryOne('UPDATE agent_artifact_objects SET ref_count=ref_count+1 WHERE id=? AND tenant_id=? RETURNING id', [objectId, tenantId]);
            if (!referenced) throw invalid('原稿内容或预览对象已失效，版本未保存。');
        }
        return { document_id: request.documentId, version, created: true };
    };
    return executor ? persist(executor) : transaction(persist);
}
async function remove(user, tenantId, id) {
    return transaction(async client => {
        const doc = await client.queryOne(`UPDATE presentation_native_documents SET deleted_at=NOW(),updated_at=NOW()
            WHERE id=? AND tenant_id=? AND owner_user_id=? AND deleted_at IS NULL RETURNING id`, [id, tenantId, user.id]);
        if (!doc) return null;
        await client.execute(`UPDATE presentation_native_remote_sessions SET status='closed',closed_at=NOW(),updated_at=NOW()
            WHERE document_id=? AND tenant_id=? AND status='active'`, [id, tenantId]);
        await client.execute('DELETE FROM presentation_native_presence WHERE document_id=?', [id]);
        return doc;
    });
}
function restoreArchive(user, tenantId, id) {
    return queryOne('UPDATE presentation_native_documents SET deleted_at=NULL,updated_at=NOW() WHERE id=? AND tenant_id=? AND owner_user_id=? AND deleted_at IS NOT NULL RETURNING id', [id, tenantId, user.id]);
}
async function purge(user, tenantId, id) {
    const { parseCasRef } = require('../services/agent-artifact-cas');
    return transaction(async client => {
        const locked = await client.queryOne(`SELECT id FROM presentation_native_documents
            WHERE id=? AND tenant_id=? AND owner_user_id=? AND deleted_at IS NOT NULL FOR UPDATE`, [id, tenantId, user.id]);
        if (!locked) return null;
        const versions = await client.query(`SELECT package_ref, manifest_json FROM presentation_native_versions WHERE document_id=?`, [id]);
        const objectIds = new Set();
        for (const version of versions) {
            const pkgId = parseCasRef(version.package_ref || '');
            if (pkgId) objectIds.add(pkgId);
            const manifest = json(version.manifest_json);
            for (const slide of (Array.isArray(manifest?.slides) ? manifest.slides : [])) {
                const previewId = parseCasRef(slide?.previewRef || '');
                if (previewId) objectIds.add(previewId);
            }
        }
        const toolCallId = 'presentation-native:' + id;
        const renditions = await client.query(`SELECT ir_ref, storage_ref FROM agent_artifact_renditions
            WHERE tenant_id=? AND tool_call_id=? AND status<>'deleted' FOR UPDATE`, [tenantId, toolCallId]);
        if (renditions.length) {
            await client.execute(`UPDATE agent_artifact_renditions SET status='deleted'
                WHERE tenant_id=? AND tool_call_id=? AND status<>'deleted'`, [tenantId, toolCallId]);
            for (const item of renditions) {
                const sId = parseCasRef(item.storage_ref || '');
                const iId = parseCasRef(item.ir_ref || '');
                if (sId) objectIds.add(sId);
                if (iId) objectIds.add(iId);
            }
        }
        await client.execute('DELETE FROM presentation_native_documents WHERE id=? AND tenant_id=? AND owner_user_id=?', [id, tenantId, user.id]);
        for (const objectId of objectIds) {
            await client.execute(`UPDATE agent_artifact_objects
                SET ref_count = ref_count - 1,
                    orphan_expires_at = CASE WHEN ref_count - 1 <= 0 THEN NOW() + INTERVAL '1 day' ELSE orphan_expires_at END
                WHERE id=? AND ref_count > 0`, [objectId]);
        }
        return { id: locked.id };
    });
}
async function cleanupCandidates() {
    return query(`SELECT id,user_id FROM tool_tasks WHERE tool_name=? AND ${DISPOSABLE_WORKSPACE} LIMIT 100`, [TOOL]);
}
async function withWorkspaceCleanup(user, id, cleanup) {
    return transaction(async client => {
        const row = await client.queryOne(`SELECT id FROM tool_tasks WHERE id=? AND user_id=? AND tool_name=? AND ${DISPOSABLE_WORKSPACE} FOR UPDATE SKIP LOCKED`, [id, user.id, TOOL]);
        if (!row) return;
        await cleanup();
        await client.execute("UPDATE tool_tasks SET result_json=COALESCE(result_json,'{}'::jsonb)||jsonb_build_object('workspaceCleanedAt',NOW()) WHERE id=?", [id]);
    });
}
async function withExecution(user, id, lease, commitResult) {
    return transaction(async client => {
        const job = await client.queryOne("SELECT id FROM tool_tasks WHERE id=? AND user_id=? AND tool_name=? AND status='working' AND expires_at>NOW() AND result_json->>'_lease'=? AND (result_json->>'_leaseUntil')::numeric>extract(epoch from NOW()) FOR UPDATE", [id, user.id, TOOL, lease]);
        if (!job) throw invalid('原稿任务已停止或执行租约失效。');
        return commitResult(client);
    });
}

module.exports = { TOOL, list, listSharedForLibrary, nativeLibrarySource, read, header, versions, readJob, latestJob, findImportedRendition, lockImportedVersion, admit, claim, checkpoint, release, resume, commit, remove, restoreArchive, purge, cleanupCandidates, withExecution, withWorkspaceCleanup };
