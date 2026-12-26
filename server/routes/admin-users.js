/* 管理员用户管理路由 Admin User Management Routes */
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const { StringDecoder } = require('string_decoder');
const { query, queryOne, transaction } = require('../db/client');
const { asyncHandler, normalizeLimit, normalizePage } = require('../http');
const { register, validatePassword } = require('../auth');
const {
    encodeAttachmentUrl,
    escapeCsvCell
} = require('../security');
const { getBeijingTimestamp } = require('../time');
const auditCenter = require('../services/audit-center');
const { settingsAudit, compareFields } = require('../services/settings-audit');
const { listUserRecords } = require('../repositories/admin-user-records');
const { exportUserRecordsCsv } = require('../services/admin-user-records');
const { archiveDeletedUsernameAsync } = require('../services/user-identity');
const { cleanupDeletedUserKnowledgeData } = require('../repositories/knowledge-user-cleanup');
const { clearRagCacheForUser } = require('../services/rag-cache');
const { invalidateCollection: invalidateKnowledgeCatalogCollection } = require('../services/knowledge-catalog-index');
const { hashPasswordsOffThread, hashPasswordOffThread } = require('../services/password-hasher');
const {
    getPublicRegistrationSetting,
    setPublicRegistrationSetting
} = require('../services/registration-settings');
const {
    SUPER_ADMIN_USERNAME,
    getPermissionLabel,
    getPermissionTier,
    isSuperAdmin,
    requireCapability,
    normalizeRole,
    withPermissionFlags
} = require('../permissions');

const MAX_USER_IMPORT_ROWS = Math.max(100, Math.min(100000, Number.parseInt(process.env.ADMIN_USER_IMPORT_MAX_ROWS || '10000', 10) || 10000));
const MAX_USER_IMPORT_ERROR_DETAILS = 1000;

async function* iterateUserImportCsv(filePath, maxRows = MAX_USER_IMPORT_ROWS) {
    const stream = fs.createReadStream(filePath);
    const decoder = new StringDecoder('utf8');
    let row = [];
    let field = '';
    let inQuotes = false;
    let pendingQuote = false;
    let pendingCarriageReturn = false;
    let firstCharacter = true;
    let yielded = 0;
    const consume = async function* (text) {
        for (let index = 0; index < text.length; index += 1) {
            let char = text[index];
            if (firstCharacter) {
                firstCharacter = false;
                if (char === '\uFEFF') continue;
            }
            if (pendingQuote) {
                pendingQuote = false;
                if (char === '"') { field += '"'; continue; }
                inQuotes = false;
            }
            if (inQuotes) {
                if (char === '"') {
                    if (text[index + 1] === '"') { field += '"'; index += 1; }
                    else if (index === text.length - 1) pendingQuote = true;
                    else inQuotes = false;
                } else field += char;
                continue;
            }
            if (pendingCarriageReturn) {
                pendingCarriageReturn = false;
                if (char === '\n') continue;
            }
            if (char === '"' && field === '') { inQuotes = true; continue; }
            if (char === ',') { row.push(field); field = ''; continue; }
            if (char === '\n' || char === '\r') {
                if (char === '\r') {
                    if (text[index + 1] === '\n') index += 1;
                    else pendingCarriageReturn = true;
                }
                row.push(field);
                yield row;
                row = [];
                field = '';
                yielded += 1;
                if (yielded >= maxRows) return;
                continue;
            }
            field += char;
        }
    };
    for await (const chunk of stream) {
        for await (const parsedRow of consume(decoder.write(chunk))) yield parsedRow;
        if (yielded >= maxRows) { stream.destroy(); return; }
    }
    if (yielded >= maxRows) return;
    for await (const parsedRow of consume(decoder.end())) yield parsedRow;
    if (yielded < maxRows && (field !== '' || row.length)) {
        row.push(field);
        yield row;
    }
}

async function revokeUserAutomation(userId, now, executor, reason = '账号已被禁用或删除') {
    await executor.execute(`
        UPDATE agent_schedules
        SET status = 'paused', next_run_at = NULL, dispatch_retry_at = NULL,
            claim_token = NULL, claim_expires_at = NULL, last_error = ?, updated_at = ?
        WHERE user_id = ? AND deleted_at IS NULL
    `, [reason, now, userId]);
    await executor.execute(`
        UPDATE agent_runs
        SET status = 'cancelled', error_message = ?, cancelled_at = ?, completed_at = ?,
            locked_by = NULL, lock_expires_at = NULL, updated_at = ?
        WHERE user_id = ? AND deleted_at IS NULL
          AND status IN ('queued', 'running', 'planning', 'executing', 'observing', 'diagnosing', 'replanning', 'verifying', 'resuming', 'needs_input', 'approval_required', 'awaiting_approval', 'waiting_approval')
    `, [reason, now, now, now, userId]);
}

function createAdminUsersRouter({
    authMiddleware,
    adminMiddleware,
    upload,
    logAction
}) {
    const router = express.Router();
    const requireSuperAdmin = (req, res) => {
        if (isSuperAdmin(req.user)) return true;
        res.status(403).json({ error: '仅 admin 权限层级可执行该操作' });
        return false;
    };

    function buildUserQueryFilters(req) {
        const conditions = [];
        const params = [];
        const search = String(req.query.search ?? req.query.keyword ?? req.query.username ?? '').trim();
        const unit = String(req.query.unit ?? '').trim();
        const role = String(req.query.role ?? '').trim();
        const status = String(req.query.status ?? '').trim();
        const includeDeleted = req.query.includeDeleted === 'true';

        if (search) {
            conditions.push("(COALESCE(NULLIF(deleted_username, ''), username) ILIKE ? OR nickname ILIKE ?)");
            params.push(`%${search}%`, `%${search}%`);
        }
        if (unit) {
            conditions.push("unit ILIKE ?");
            params.push(`%${unit}%`);
        }
        if (role) {
            if (role === 'super_admin') {
                conditions.push("COALESCE(NULLIF(deleted_username, ''), username) = ?");
                params.push(SUPER_ADMIN_USERNAME);
            } else if (role === 'manager') {
                conditions.push("(role = 'admin' AND COALESCE(NULLIF(deleted_username, ''), username) != ?)");
                params.push(SUPER_ADMIN_USERNAME);
            } else if (role === 'admin') {
                conditions.push("role = 'admin'");
            } else if (role === 'user') {
                conditions.push("role = 'user'");
            }
        }
        if (status === 'active') {
            conditions.push("status = 'active' AND deleted_at IS NULL");
        } else if (status === 'disabled') {
            conditions.push("status = 'disabled' AND deleted_at IS NULL");
        } else if (status === 'deleted') {
            conditions.push("deleted_at IS NOT NULL");
        } else if (status === 'all' || includeDeleted) {
            // 不添加 deleted_at 限制，返回所有状态用户（包含已删除）
        } else {
            conditions.push("deleted_at IS NULL");
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        return { whereClause, params };
    }

    router.get('/admin/users', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const page = normalizePage(req.query.page);
        const limit = normalizeLimit(req.query.limit, 10, 100);
        const offset = (page - 1) * limit;
        const { whereClause, params } = buildUserQueryFilters(req);
        const users = (await query(`
            SELECT id, COALESCE(NULLIF(deleted_username, ''), username) AS username,
                   nickname, unit, role, status, deleted_at, created_at, last_login_at
            FROM users
            ${whereClause}
            ORDER BY id ASC LIMIT ? OFFSET ?
        `, [...params, limit, offset])).map(withPermissionFlags);
        const totalRow = await queryOne(`SELECT COUNT(*) as count FROM users ${whereClause}`, params);
        const total = Number(totalRow?.count || 0);
        res.json({
            data: users,
            total,
            isSuperAdmin: isSuperAdmin(req.user),
            permissionTier: getPermissionTier(req.user),
            permissionLabel: getPermissionLabel(req.user),
            allowPublicRegistration: getPublicRegistrationSetting()
        });
    }));

    router.put('/admin/users/registration', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        if (!isSuperAdmin(req.user)) {
            return res.status(403).json({ error: '只有 admin 权限层级可以修改开放注册设置' });
        }
        if (typeof req.body?.allowPublicRegistration !== 'boolean') {
            return res.status(400).json({ error: '开放注册状态无效，请刷新后重试。' });
        }
        const enabled = req.body.allowPublicRegistration;
        const allowPublicRegistration = await setPublicRegistrationSetting(enabled, req.user.id,
            settingsAudit(req, logAction, '修改开放注册设置'));
        res.json({ success: true, allowPublicRegistration });
    }));

    router.post('/admin/users', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const { username, password, nickname, unit, role } = req.body;
        if (role === 'admin' && !isSuperAdmin(req.user)) {
            return res.status(403).json({ error: '只有 admin 权限层级可以创建 manager 账号' });
        }
        try {
            const user = await register(username, password, nickname, unit, role);
            logAction(req, '创建用户', `创建账号: ${user.username}，角色: ${user.role}`, { objectType: 'users', objectId: user.id });
            res.json({ success: true, user });
        } catch (e) {
            if (e.status === 400) return res.status(400).json({ error: e.message });
            throw e;
        }
    }));

    router.put('/admin/users/:id', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const targetUserId = parseInt(req.params.id, 10);
        const { nickname, unit, role, status } = req.body;
        const safeRole = normalizeRole(role);
        const safeStatus = status === 'disabled' ? 'disabled' : 'active';

        const targetUser = await queryOne('SELECT username, role, status, deleted_at FROM users WHERE id = ?', [targetUserId]);
        if (!targetUser) return res.status(404).json({ error: '用户不存在' });
        if (targetUser.deleted_at) return res.status(400).json({ error: '用户已删除，不能修改' });
        if (!isSuperAdmin(req.user) && (targetUser.role === 'admin' || safeRole === 'admin')) {
            return res.status(403).json({ error: '只有 admin 权限层级可以修改 manager 账号或授予 manager 权限' });
        }

        if (targetUser.username === SUPER_ADMIN_USERNAME && (safeRole !== 'admin' || safeStatus === 'disabled')) {
            return res.status(400).json({ error: '不能降低或禁用内置 admin 账号权限' });
        }
        if (targetUserId === req.user.id && (safeRole !== 'admin' || safeStatus === 'disabled')) {
            return res.status(400).json({ error: '不能降低或禁用自己的管理员权限' });
        }
        const now = getBeijingTimestamp();
        const changed = await transaction(async trx => {
            const count = await trx.execute(
                `UPDATE users SET nickname = ?, unit = ?, role = ?, status = ?
                 WHERE id = ? AND deleted_at IS NULL AND role = ? AND status IS NOT DISTINCT FROM ?`,
                [nickname, unit, safeRole, safeStatus, targetUserId, targetUser.role, targetUser.status]
            );
            if (safeStatus === 'disabled' && count > 0) await revokeUserAutomation(targetUserId, now, trx);
            if (count) await logAction.inTransaction?.(trx, req, '修改用户', `用户ID: ${targetUserId}，角色: ${safeRole}，状态: ${safeStatus}`,
                { changes: compareFields(targetUser, { role: safeRole, status: safeStatus }) });
            return count;
        });
        if (changed > 0) require('../services/realtime-session').revokeRealtimeSessions(targetUserId);
        if (changed === 0) return res.status(409).json({ error: '用户信息已变化，请刷新列表后重试。' });
        if (!logAction.inTransaction) logAction(req, '修改用户', `用户ID: ${targetUserId}，角色: ${safeRole}，状态: ${safeStatus}`);
        res.json({ success: true });
    }));

    router.post('/admin/users/:id/password', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const targetUserId = parseInt(req.params.id, 10);
        const { password } = req.body;
        const targetUser = await queryOne('SELECT username, role, deleted_at FROM users WHERE id = ?', [targetUserId]);
        if (!targetUser) return res.status(404).json({ error: '用户不存在' });
        if (targetUser.deleted_at) return res.status(400).json({ error: '用户已删除，不能重置密码' });
        if (targetUser.username === SUPER_ADMIN_USERNAME) return res.status(400).json({ error: '内置 admin 账号密码不可由其他用户重置' });
        if (!isSuperAdmin(req.user) && targetUser.role === 'admin') return res.status(403).json({ error: '只有 admin 权限层级可以重置 manager 密码' });
        try {
            validatePassword(password);
        } catch (e) {
            if (e.status === 400) return res.status(400).json({ error: e.message });
            throw e;
        }
        const hash = await hashPasswordOffThread(password, Math.max(12, Number.parseInt(process.env.BCRYPT_ROUNDS || '12', 10) || 12));
        await transaction(async trx => {
            await trx.execute('UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?', [hash, targetUserId]);
            await trx.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [targetUserId]);
            await logAction.inTransaction?.(trx, req, '重置密码', `用户ID: ${targetUserId}`);
        });
        require('../services/realtime-session').revokeRealtimeSessions(targetUserId);
        if (!logAction.inTransaction) logAction(req, '重置密码', `用户ID: ${targetUserId}`);
        res.json({ success: true });
    }));

    const exportGuard = requireCapability('exportAudit');
    router.get('/admin/logs/export', authMiddleware, exportGuard, asyncHandler(async (req, res) => {
        await auditCenter.sendExport(req, res, logAction, 'csv');
    }));

    router.get('/admin/compliance/export', authMiddleware, exportGuard, asyncHandler(async (req, res) => {
        await auditCenter.sendExport(req, res, logAction, 'zip');
    }));

    router.post('/admin/compliance/jobs', authMiddleware, exportGuard, asyncHandler(async (req, res) => {
        const job = await auditCenter.requestExport(req.user, req.body || {});
        logAction(req, '申请生成合规包', '已进入生成队列', { operationId: job.id, objectId: job.id });
        res.status(202).json({ job });
    }));
    router.get('/admin/compliance/jobs', authMiddleware, exportGuard, asyncHandler(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        res.json({ job: await auditCenter.getJob(req.user.id, req.query.id) });
    }));
    router.get('/admin/compliance/jobs/:id/download', authMiddleware, exportGuard, asyncHandler(async (req, res) => {
        const job = await auditCenter.getJob(req.user.id, req.params.id);
        if (!job || job.status !== 'ready') return res.status(404).json({ error: '合规包尚未就绪或已过期，请检查生成状态。' });
        await auditCenter.sendExport(req, res, logAction, 'zip', job);
    }));
    router.delete('/admin/compliance/jobs/:id', authMiddleware, exportGuard, asyncHandler(async (req, res) => {
        const outcome = await auditCenter.deleteJob(req.user.id, req.params.id);
        if (outcome.status === 'in_progress') {
            return res.status(409).json({ error: '合规包正在生成中，请等待生成完成后再删除。' });
        }
        if (outcome.status !== 'deleted') {
            return res.status(404).json({ error: '合规包不存在或已过期。' });
        }
        logAction(req, '删除合规包', outcome.job.bytes ? `已删除合规包（${outcome.job.bytes} 字节）` : '已删除合规包记录', {
            operationId: outcome.job.id,
            objectId: outcome.job.id,
            objectType: 'audit_export_jobs',
            module: 'audit'
        });
        res.json({ deleted: true, id: outcome.job.id });
    }));

    router.get('/admin/users/export', authMiddleware, requireCapability('exportAudit'), asyncHandler(async (req, res) => {
        const { whereClause, params } = buildUserQueryFilters(req);
        const users = await query(`
            SELECT id, COALESCE(NULLIF(deleted_username, ''), username) AS username,
                   nickname, unit, role, status, deleted_at, created_at
            FROM users
            ${whereClause}
            ORDER BY id ASC
            LIMIT 10000
        `, params);
        let csv = '\uFEFFID,用户名,显示名,单位,角色,状态,删除时间,创建时间\n';
        users.forEach(u => {
            csv += [u.id, u.username, u.nickname || '', u.unit || '', u.role, u.status || 'active', u.deleted_at || '', u.created_at].map(escapeCsvCell).join(',') + '\n';
        });
        logAction(req, '导出用户', `导出 ${users.length} 名用户`);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=users.csv');
        res.send(csv);
    }));

    router.get('/admin/users/:id/sessions', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        if (!requireSuperAdmin(req, res)) return;
        const targetUserId = parseInt(req.params.id, 10);
        const includeDeleted = req.query.includeDeleted === 'true';
        const deletedFilter = includeDeleted ? '' : 'AND s.deleted_at IS NULL';
        const sessions = await query(`
            SELECT s.*,
                   (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS msg_count,
                   (SELECT COUNT(*) FROM attachments a WHERE a.session_id = s.id) AS attachment_count
            FROM sessions s
            WHERE s.user_id = ? ${deletedFilter}
            ORDER BY COALESCE(s.updated_at, s.created_at) DESC
            LIMIT 1000
        `, [targetUserId]);
        res.json({ data: sessions });
    }));

    function userRecordFilters(req) {
        const userId = Number(req.params.id);
        const { sessionId = '', includeDeleted = 'false' } = req.query;
        if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(userId)
            || typeof sessionId !== 'string' || sessionId.length > 128 || sessionId.includes('\0')
            || (sessionId && !sessionId.trim()) || !['true', 'false'].includes(includeDeleted)) return null;
        return { userId, sessionId: sessionId.trim(), includeDeleted: includeDeleted === 'true' };
    }

    router.get('/admin/users/:id/messages', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        if (!requireSuperAdmin(req, res)) return;
        const filters = userRecordFilters(req);
        if (!filters) return res.status(400).json({ error: '筛选条件无效，请重新选择用户和会话。' });
        res.json(await listUserRecords(filters, normalizePage(req.query.page), normalizeLimit(req.query.limit, 15)));
    }));

    router.get('/admin/users/:id/messages/export', authMiddleware, adminMiddleware, requireCapability('exportAudit'), asyncHandler(async (req, res) => {
        if (!requireSuperAdmin(req, res)) return;
        const filters = userRecordFilters(req);
        if (!filters) return res.status(400).json({ error: '筛选条件无效，请重新选择用户和会话。' });
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename=user_records_${filters.userId}.csv`);
        const scope = `用户 ID ${filters.userId}，${filters.sessionId ? '指定会话' : '全部会话'}，${filters.includeDeleted ? '包含' : '排除'}已删除`;
        try {
            const count = await exportUserRecordsCsv(filters, res);
            logAction(req, '导出用户输入输出记录', `${scope}，共 ${count} 条`);
            res.end();
        } catch (error) {
            logAction(req, '导出用户输入输出记录', `${scope}，导出中断`);
            // 已发送的数据不能作为成功的残缺文件交付。
            if (res.headersSent) return res.destroy();
            res.removeHeader('Content-Disposition');
            res.removeHeader('Content-Type');
            throw error;
        }
    }));

    router.get('/admin/users/:id/attachments', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        if (!requireSuperAdmin(req, res)) return;
        const targetUserId = parseInt(req.params.id, 10);
        const includeDeleted = req.query.includeDeleted === 'true';
        const deletedFilter = includeDeleted ? '' : 'AND a.deleted_at IS NULL';
        const attachments = (await query(`
            SELECT a.*, s.title AS session_title
            FROM attachments a
            LEFT JOIN sessions s ON s.id = a.session_id
            WHERE a.user_id = ? ${deletedFilter}
            ORDER BY a.created_at DESC
            LIMIT 1000
        `, [targetUserId])).map(item => ({
            ...item,
            url: encodeAttachmentUrl(item.file_path, item.access_token)
        }));
        res.json({ data: attachments });
    }));

    router.post('/admin/users/import', authMiddleware, adminMiddleware, upload.single('file'), asyncHandler(async (req, res) => {
        if (!req.file) return res.status(400).json({ error: '请选择 CSV 文件' });
        let count = 0;
        let skipped = 0;
        const skippedRows = [];
        let omittedSkippedRows = 0;
        const usernamePattern = /^[a-zA-Z0-9_.-]{3,32}$/;
        let rowIndex = 0;
        const candidates = [];
        const recordSkippedRow = item => {
            skipped += 1;
            if (skippedRows.length < MAX_USER_IMPORT_ERROR_DETAILS) skippedRows.push(item);
            else omittedSkippedRows += 1;
        };
        try {
            for await (const parts of iterateUserImportCsv(req.file.path)) {
                const lineNumber = rowIndex + 1;
                rowIndex += 1;
                if (lineNumber === 1) continue;
                if (!parts.some(value => String(value || '').trim())) continue;
            let username, password, nickname, unit, role, status;

            const hasIdColumn = /^\d+$/.test(parts[0] || '');
            if (hasIdColumn) {
                username = parts[1];
                nickname = parts[2];
                unit = parts[3];
                role = parts[4];
                status = parts[5];
            } else {
                username = parts[0];
                password = parts[1];
                nickname = parts[2];
                unit = parts[3];
                role = parts[4];
            }

            // 跳过表头行
            if (!username || username === 'username' || username === '用户名') continue;

            const cleanUsername = String(username).trim();
            if (!usernamePattern.test(cleanUsername)) {
                recordSkippedRow({ line: lineNumber, username: cleanUsername, reason: '用户名需为 3-32 位字母、数字、点、下划线或短横线' });
                continue;
            }

            let passwordValue;
            if (password) {
                try {
                    validatePassword(String(password));
                } catch (e) {
                    recordSkippedRow({ line: lineNumber, username: cleanUsername, reason: '密码强度不足：至少 8 位且同时包含字母和数字' });
                    continue;
                }
                passwordValue = String(password);
            } else {
                passwordValue = `Pv${crypto.randomBytes(12).toString('hex')}9`;
            }
            candidates.push({
                lineNumber,
                username: cleanUsername,
                password: passwordValue,
                nickname: nickname || cleanUsername,
                unit: unit || '',
                role: (role === 'admin' && isSuperAdmin(req.user)) ? 'admin' : 'user',
                status: status === 'disabled' ? 'disabled' : 'active'
            });
            }

            const hashes = await hashPasswordsOffThread(candidates.map(item => item.password));
            const now = getBeijingTimestamp();
            await transaction(async trx => {
                const batchSize = 500;
                for (let start = 0; start < candidates.length; start += batchSize) {
                    const batch = candidates.slice(start, start + batchSize);
                    const batchHashes = hashes.slice(start, start + batchSize);
                    const insertedRows = await trx.query(`
                        INSERT INTO users (username, nickname, unit, role, status, password_hash, created_at)
                        SELECT username, nickname, unit, role, status, password_hash, created_at
                        FROM UNNEST(
                            ?::text[], ?::text[], ?::text[], ?::text[],
                            ?::text[], ?::text[], ?::timestamp[]
                        ) AS imported(username, nickname, unit, role, status, password_hash, created_at)
                        ON CONFLICT (username) DO NOTHING
                        RETURNING username
                    `, [
                        batch.map(item => item.username),
                        batch.map(item => item.nickname),
                        batch.map(item => item.unit),
                        batch.map(item => item.role),
                        batch.map(item => item.status),
                        batchHashes,
                        batch.map(() => now)
                    ]);
                    const insertedUsernames = new Set(insertedRows.map(item => item.username));
                    for (const item of batch) {
                        if (insertedUsernames.delete(item.username)) count += 1;
                        else recordSkippedRow({ line: item.lineNumber, username: item.username, reason: '用户名已存在或在文件中重复' });
                    }
                }
            });
            logAction(req, '导入用户', `成功导入 ${count} 名用户，跳过 ${skipped} 行`);
            res.json({ success: true, count, skipped, skippedRows, omittedSkippedRows, truncated: rowIndex >= MAX_USER_IMPORT_ROWS });
        } finally {
            if (req.file?.path) await fs.promises.unlink(req.file.path).catch(() => {});
        }
    }));

    router.get('/admin/logs', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        const result = await auditCenter.list(req.user, req.query);
        logAction(req, '查阅审计日志', `本页 ${result.data.length} 条`, { code: 'audit.read' });
        res.json(result);
    }));

    router.delete('/admin/users/:id', authMiddleware, adminMiddleware, asyncHandler(async (req, res) => {
        const targetUserId = parseInt(req.params.id, 10);
        if (targetUserId === req.user.id) return res.status(400).json({ error: '不能删除自己' });
        const targetUser = await queryOne('SELECT id, username, role, deleted_at FROM users WHERE id = ?', [targetUserId]);
        if (!targetUser) return res.status(404).json({ error: '用户不存在' });
        if (targetUser.deleted_at) return res.json({ success: true });
        if (targetUser.username === SUPER_ADMIN_USERNAME) return res.status(400).json({ error: '内置 admin 账号禁止删除' });
        if (targetUser.role === 'admin' && !isSuperAdmin(req.user)) {
            return res.status(403).json({ error: '只有 admin 权限层级可以删除 manager 账号' });
        }
        if (targetUser.role === 'admin') {
            const countRow = await queryOne("SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND status != 'disabled' AND deleted_at IS NULL");
            if (Number(countRow?.count || 0) <= 1) return res.status(400).json({ error: '系统必须保留至少一个可用管理员' });
        }

        const now = getBeijingTimestamp();
        let deletedCollectionIds = [];
        await transaction(async trx => {
            await revokeUserAutomation(targetUserId, now, trx);
            await trx.execute('DELETE FROM refresh_tokens WHERE user_id = ?', [targetUserId]);
            await trx.execute("UPDATE api_keys SET status = 'disabled' WHERE user_id = ?", [targetUserId]);
            await trx.execute('UPDATE sessions SET deleted_at = ?, deleted_by_user = 0 WHERE user_id = ? AND deleted_at IS NULL', [now, targetUserId]);
            await trx.execute('UPDATE messages SET deleted_at = ?, deleted_by_user = 0 WHERE user_id = ? AND deleted_at IS NULL', [now, targetUserId]);
            await trx.execute('UPDATE attachments SET deleted_at = ?, deleted_by_user = 0 WHERE user_id = ? AND deleted_at IS NULL', [now, targetUserId]);
            deletedCollectionIds = await cleanupDeletedUserKnowledgeData(trx, targetUserId, now);
            await trx.execute("UPDATE users SET status = 'disabled', token_version = COALESCE(token_version, 0) + 1, deleted_at = ?, deleted_by_admin = ? WHERE id = ? AND deleted_at IS NULL", [now, req.user.id, targetUserId]);
            await archiveDeletedUsernameAsync(targetUserId, trx);
            await logAction.inTransaction?.(trx, req, '删除用户', `用户ID: ${targetUserId}`);
        });

        clearRagCacheForUser(targetUserId);
        for (const collectionId of deletedCollectionIds) {
            try { invalidateKnowledgeCatalogCollection(collectionId); } catch (_) {}
        }
        require('../services/realtime-session').revokeRealtimeSessions(targetUserId);
        if (!logAction.inTransaction) logAction(req, '删除用户', `删除账号: ${targetUser.username} (ID: ${targetUserId})`);
        res.json({ success: true });
    }));

    return router;
}

module.exports = { createAdminUsersRouter, iterateUserImportCsv };
