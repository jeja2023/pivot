/* 附件管理路由 Attachment Management Routes */
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { query, queryOne, execute } = require('../db/client');
const { asyncHandler } = require('../http');
const { getBeijingTimestamp } = require('../time');
const { isPasswordError, renderPdfPages } = require('../document-text');
const { isImagePath, isLikelyImageMime, normalizeUploadedImage } = require('../image-safety');
const { logger } = require('../logger');
const { normalizeUploadedOriginalName } = require('../upload');
const { encodeAttachmentUrl, toProjectRelativePath } = require('../security');
const { isSuperAdmin } = require('../permissions');
const {
    getActiveAttachmentById,
    getActiveAttachmentByFilePath,
    attachmentAccessPath, attachmentFileTarget, lookupAttachmentPath
} = require('../repositories/attachments');
const { readChatAttachmentText } = require('../services/chat-presentation-materials');
const { clearDirSizeCache } = require('../services/dir-size-cache');
const {
    MAX_CHAT_VIDEO_BYTES,
    getChatVideoExtension,
    resolveChatVideoMime,
    isAllowedChatVideoMime,
    isAllowedUploadVideoMime,
    inspectChatVideo,
    videoError
} = require('../services/chat-video-media');

const projectRoot = path.resolve(__dirname, '../..');
const uploadRoot = process.env.PIVOT_UPLOAD_DIR || process.env.UPLOAD_DIR
    ? path.resolve(process.env.PIVOT_UPLOAD_DIR || process.env.UPLOAD_DIR)
    : path.join(projectRoot, 'uploads');

async function removeLocalFile(filePath, logContext = '上传文件删除失败') {
    if (!filePath) return false;
    try {
        await fs.promises.rm(filePath, { force: true, maxRetries: 5, retryDelay: 80 });
        clearDirSizeCache();
        return true;
    } catch (e) {
        logger.warn({ err: e.message, path: filePath }, logContext);
    }
    return false;
}

async function removeTempUploadFile(file) {
    if (!file?.path) return;
    await removeLocalFile(file.path, '临时上传文件删除失败');
}

function normalizeAttachmentRelativePath(value, fallbackName = '附件') {
    const parts = String(value || '')
        .replace(/\\/g, '/')
        .split('/')
        .map(part => part.trim())
        .filter(part => part && part !== '.' && part !== '..')
        .slice(0, 24)
        .map(part => part.replace(/[<>:"|?*\x00-\x1F]/g, '_').slice(0, 80));
    if (parts.length < 2) return fallbackName;
    const fileName = path.basename(fallbackName).slice(0, 160);
    const directories = parts.slice(0, -1);
    let normalized = [...directories, fileName].join('/');
    while (normalized.length > 255 && directories.length > 1) {
        directories.shift();
        normalized = [...directories, fileName].join('/');
    }
    return normalized.slice(-255) || fallbackName;
}

function createAttachmentsRouter({
    authMiddleware,
    uploadLimiter,
    upload,
    normalizePage,
    normalizeLimit,
    logAction
}) {
    const router = express.Router();

    router.get('/uploads/:userId/:sessionId/:filename', asyncHandler(async (req, res, next) => {
        const token = req.query.token;
        if (token) {
            // 尝试通过 URL 中的 token 参数验证 (且校验过期时间)
            const requestedUserId = parseInt(req.params.userId, 10);
            const expectedPath = `uploads/${requestedUserId}/${req.params.sessionId}/${req.params.filename}`;
            const attachment = await lookupAttachmentPath(requestedUserId, req.params.sessionId, expectedPath, { token });
            if (attachment) {
                const user = await queryOne('SELECT * FROM users WHERE id = ?', [attachment.user_id]);
                if (user && user.status !== 'disabled') {
                    req.user = user; // 临时赋予权限
                    req.attachmentLinkAccess = true;
                    return next();
                }
            }
        }

        // 如果没有 token 或 token 验证失败，尝试通过 Cookie/Header 验证 (例如管理员访问)
        authMiddleware(req, res, next);
    }), asyncHandler(async (req, res) => {
        const requestedUserId = parseInt(req.params.userId, 10);
        const { sessionId, filename } = req.params;

        if (!isSuperAdmin(req.user) && requestedUserId !== req.user.id) {
            return res.status(403).json({ error: '无权访问该附件' });
        }

        const expectedPath = `uploads/${requestedUserId}/${sessionId}/${filename}`;
        const attachment = await lookupAttachmentPath(requestedUserId, sessionId, expectedPath, { includeDeleted: isSuperAdmin(req.user) });
        if (!attachment || (attachment.deleted_at && !isSuperAdmin(req.user))) {
            return res.status(403).json({ error: '附件归属校验失败' });
        }
        if (isAllowedChatVideoMime(attachment.file_type) && attachment.expires_at && new Date(attachment.expires_at).getTime() <= Date.now()) {
            return res.status(404).json({ error: '视频附件已过期，请重新上传。' });
        }

        const target = attachmentFileTarget(attachment);
        if (!target) return res.status(404).json({ error: '附件文件不存在' });
        try {
            await fs.promises.access(target, fs.constants.R_OK);
        } catch (_) {
            return res.status(404).json({ error: '附件文件不存在' });
        }

        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const targetExt = path.extname(target).toLowerCase();
        if (['.html', '.htm'].includes(targetExt)) {
            res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
        } else if (targetExt === '.pdf') {
            const downloadName = path.basename(String(attachment?.file_name || filename || 'document.pdf'));
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
        } else if (resolveChatVideoMime(targetExt)) {
            res.setHeader('Content-Type', resolveChatVideoMime(targetExt));
        }
        logAction(req, '读取附件', req.attachmentLinkAccess ? '通过受控链接读取' : '通过账号读取', {
            objectType: 'attachments', objectId: attachment.id, actorType: req.attachmentLinkAccess ? 'link' : 'user'
        });
        res.sendFile(target, { dotfiles: 'allow' });
    }));

    router.post('/api/upload', authMiddleware, uploadLimiter, upload.single('file'), asyncHandler(async (req, res) => {
        if (!req.file) return res.status(400).json({ error: '未选择文件' });

        const userId = req.user.id;
        const sessionId = String(req.query.sessionId || '').trim();
        if (!sessionId) {
            await removeTempUploadFile(req.file);
            return res.status(400).json({ error: '缺少会话 ID，请先创建或选择会话' });
        }

        const uploadedName = normalizeUploadedOriginalName(req.file.originalname);
        const originalName = normalizeAttachmentRelativePath(req.body?.relativePath, uploadedName);
        const videoExt = getChatVideoExtension(uploadedName);
        const isVideo = Boolean(videoExt);
        const mimeType = isVideo ? resolveChatVideoMime(videoExt) : req.file.mimetype;
        const password = String(req.body?.password || '').trim() || undefined;

        const session = await queryOne('SELECT id FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [sessionId, userId]);
        if (!session) {
            await removeTempUploadFile(req.file);
            return res.status(404).json({ error: '会话不存在或无权上传附件' });
        }

        const targetDir = path.join(uploadRoot, userId.toString(), sessionId);
        await fs.promises.mkdir(targetDir, { recursive: true });

        const safeBaseName = path.basename(isVideo ? path.basename(uploadedName, path.extname(uploadedName)) : originalName)
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, isVideo ? (160 - videoExt.length) : 160);
        const safeOriginalName = isVideo ? `${safeBaseName || 'video'}${videoExt}` : safeBaseName;
        const imageOutput = !isVideo && (isLikelyImageMime(mimeType) || isImagePath(originalName));
        const outputOriginalName = imageOutput
            ? safeOriginalName.replace(/\.[^.]*$/, '') + '.jpg'
            : safeOriginalName;
        const finalFileName = Date.now() + '-' + crypto.randomUUID() + '-' + outputOriginalName;
        const finalPath = path.join(targetDir, finalFileName);
        const relativePath = toProjectRelativePath(finalPath);
        const publicUrl = encodeAttachmentUrl(relativePath);
        const accessToken = isVideo ? null : crypto.randomBytes(24).toString('base64url');
        const now = getBeijingTimestamp();
        const expiresAt = getBeijingTimestamp(Date.now() + 7 * 24 * 60 * 60 * 1000);
        let extractedText = null;
        let pdfTextCoverage = null;
        const visionAttachments = [];

        try {
            if (isVideo) {
                if (!isAllowedUploadVideoMime(req.file.mimetype)) {
                    throw videoError('仅支持 MP4、MKV、WebM、MOV、M4V、AVI 视频文件。');
                }
                if (req.file.size > MAX_CHAT_VIDEO_BYTES) {
                    throw videoError('每个视频最大 20 MB，请压缩后上传。', 'CHAT_VIDEO_TOO_LARGE', 413);
                }
                await inspectChatVideo(req.file.path);
                await fs.promises.rename(req.file.path, finalPath);
            } else if (imageOutput) {
                await normalizeUploadedImage(req.file.path, finalPath);
                await removeLocalFile(req.file.path);
            } else {
                try {
                    const document = await readChatAttachmentText(req.file.path, { mimeType, fileName: originalName, password });
                    extractedText = document.text;
                    pdfTextCoverage = document.coverage;
                } catch (readErr) {
                    logger.error({ err: readErr.message, path: req.file.path, originalName }, '附件文本读取失败');
                    if (isPasswordError(readErr) || readErr.code === 'PASSWORD_UNSUPPORTED') {
                        await removeLocalFile(req.file.path);
                        return res.status(422).json({
                            error: password ? '文档密码不正确或当前格式不支持密码解密' : '该文档已加密，请输入密码后重试',
                            code: 'DOCUMENT_PASSWORD_REQUIRED',
                            passwordRequired: true
                        });
                    }
                    await removeLocalFile(req.file.path);
                    return res.status(readErr.status === 413 ? 413 : 422).json({
                        error: readErr.status === 413 ? '文档超过解析大小限制，请缩小文件后重试' : '无法读取文档内容，请检查文件是否损坏或更换文件后重试',
                        code: 'DOCUMENT_EXTRACTION_FAILED'
                    });
                }
                await fs.promises.rename(req.file.path, finalPath);

                if (path.extname(originalName).toLowerCase() === '.pdf' && !String(extractedText || '').trim()) {
                    try {
                        const pages = await renderPdfPages(finalPath, { password, maxPages: 1, desiredWidth: 1400 });
                        for (const page of pages) {
                            const pageToken = crypto.randomBytes(24).toString('base64url');
                            const pageFileName = `${Date.now()}-${crypto.randomUUID()}-${path.basename(safeOriginalName, path.extname(safeOriginalName))}-page-${page.page}.png`;
                            const pagePath = path.join(targetDir, pageFileName);
                            await fs.promises.writeFile(pagePath, page.data);
                            const pageRelativePath = toProjectRelativePath(pagePath);
                            const pageUrl = encodeAttachmentUrl(pageRelativePath, pageToken);
                            const pageAttachment = await queryOne(`
                                INSERT INTO attachments (user_id, session_id, file_name, file_path, file_type, file_size, access_token, expires_at, created_at)
                                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id
                            `, [userId, sessionId, `${originalName} 第 ${page.page} 页`, pageRelativePath, page.mimeType, page.data.length, pageToken, expiresAt, now]);
                            const safeVisionAlt = String(`${originalName} 第 ${page.page} 页`).replace(/([\\[\]])/g, '\\$1');
                            visionAttachments.push({
                                attachmentId: pageAttachment.id,
                                name: `${originalName} 第 ${page.page} 页`,
                                url: pageUrl,
                                type: page.mimeType,
                                sessionId,
                                markdown: `![${safeVisionAlt}](${pageUrl})`
                            });
                        }
                    } catch (ocrErr) {
                        logger.error({ err: ocrErr.message, originalName }, '扫描版 PDF 页面渲染失败');
                    }
                }
            }

            const attachment = await queryOne(`
                INSERT INTO attachments (user_id, session_id, file_name, file_path, file_type, file_size, access_token, expires_at, created_at, pdf_text_coverage)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb) RETURNING id
            `, [userId, sessionId, originalName, relativePath, imageOutput ? 'image/jpeg' : mimeType, req.file.size, accessToken, expiresAt, now, pdfTextCoverage && JSON.stringify(pdfTextCoverage)]);

            logAction(req, '上传附件', `附件ID: ${attachment.id}，会话ID: ${sessionId}`);
            clearDirSizeCache();
            res.json({ attachmentId: attachment.id, url: isVideo ? publicUrl : `${publicUrl}?token=${accessToken}`, name: originalName, type: imageOutput ? 'image/jpeg' : mimeType, sessionId, extractedText, visionAttachments });
        } catch (e) {
            await removeLocalFile(req.file.path);
            await removeLocalFile(finalPath);
            if (isVideo && (e.code?.startsWith('CHAT_VIDEO_') || e.code?.startsWith('AI_QUEUE_'))) {
                return res.status(e.statusCode || 422).json({ error: e.message, code: e.code });
            }
            throw e; // 转发给全局错误处理器
        }
    }));

    router.get('/api/attachments/:id/tabular-version', authMiddleware, uploadLimiter, asyncHandler(async (req, res) => {
        const { issueAttachmentVersion } = require('../services/data-analysis/tabular-reference');
        res.set('Cache-Control', 'private, no-store');
        res.json(await issueAttachmentVersion(req.user, Number(req.params.id)));
    }));
    router.post('/api/attachments/tabular-version', authMiddleware, uploadLimiter, asyncHandler(async (req, res) => {
        const { issueAttachmentVersionForUrl } = require('../services/data-analysis/tabular-reference');
        res.set('Cache-Control', 'private, no-store');
        res.json(await issueAttachmentVersionForUrl(req.user, req.body?.url));
    }));

    router.post('/api/attachments/:id/text', authMiddleware, uploadLimiter, asyncHandler(async (req, res) => {
        const attachment = await getActiveAttachmentById(req.params.id);
        if (!attachment || Number(attachment.user_id) !== Number(req.user.id) || attachment.session_id !== req.body?.sessionId
            || !await queryOne('SELECT id FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [attachment.session_id, req.user.id])
            || (attachment.expires_at && new Date(attachment.expires_at).getTime() <= Date.now())) {
            return res.status(404).json({ error: '同步的附件已失效，请重新上传。' });
        }
        res.setHeader('Cache-Control', 'private, no-store');
        const target = attachmentFileTarget(attachment);
        if (!target) return res.status(404).json({ error: '同步的附件已失效，请重新上传。' });
        try {
            const { text } = await readChatAttachmentText(target, {
                mimeType: attachment.file_type, fileName: attachment.file_name,
                password: typeof req.body?.password === 'string' ? req.body.password.trim() : undefined
            });
            res.json({ extractedText: text });
        } catch (error) {
            if (isPasswordError(error) || error.code === 'PASSWORD_UNSUPPORTED') {
                return res.status(422).json({ error: '请校验同步文档的密码。', passwordRequired: true });
            }
            res.status(error.status === 413 ? 413 : 422).json({ error: '无法读取同步文档，请重新上传。' });
        }
    }));

    router.get('/api/attachments', authMiddleware, asyncHandler(async (req, res) => {
        const page = normalizePage(req.query.page || 1);
        const limit = normalizeLimit(req.query.limit || 20);
        const keyword = String(req.query.keyword || '').trim();
        const fileType = String(req.query.fileType || '').trim();
        const userKeyword = String(req.query.user || '').trim();
        const sessionKeyword = String(req.query.session || '').trim();
        const offset = (page - 1) * limit;
        const ownerId = parseInt(req.query.userId, 10);
        const includeDeleted = req.query.includeDeleted === 'true' && isSuperAdmin(req.user);
        const conditions = [];
        const params = [];

        if (isSuperAdmin(req.user) && ownerId) {
            conditions.push('a.user_id = ?');
            params.push(ownerId);
        } else if (!isSuperAdmin(req.user)) {
            conditions.push('a.user_id = ?');
            params.push(req.user.id);
        }

        if (!includeDeleted) {
            conditions.push('a.deleted_at IS NULL');
        }

        if (keyword) {
            conditions.push('a.file_name ILIKE ?');
            params.push(`%${keyword}%`);
        }

        if (fileType) {
            if (fileType === 'image') {
                conditions.push("a.file_type LIKE 'image/%'");
            } else if (fileType === 'doc' || fileType === 'document') {
                conditions.push("(a.file_type LIKE '%pdf%' OR a.file_type LIKE '%word%' OR a.file_type LIKE '%document%' OR a.file_type LIKE '%text%' OR a.file_type LIKE '%sheet%' OR a.file_name ILIKE '%.pdf' OR a.file_name ILIKE '%.docx' OR a.file_name ILIKE '%.doc' OR a.file_name ILIKE '%.txt' OR a.file_name ILIKE '%.xlsx' OR a.file_name ILIKE '%.csv')");
            } else if (fileType === 'archive' || fileType === 'zip') {
                conditions.push("(a.file_type LIKE '%zip%' OR a.file_type LIKE '%tar%' OR a.file_type LIKE '%rar%' OR a.file_type LIKE '%7z%' OR a.file_name ILIKE '%.zip' OR a.file_name ILIKE '%.tar%' OR a.file_name ILIKE '%.gz' OR a.file_name ILIKE '%.7z')");
            } else if (fileType === 'code' || fileType === 'data') {
                conditions.push("(a.file_type LIKE '%json%' OR a.file_type LIKE '%xml%' OR a.file_type LIKE '%javascript%' OR a.file_name ILIKE '%.json' OR a.file_name ILIKE '%.js' OR a.file_name ILIKE '%.py' OR a.file_name ILIKE '%.sql')");
            } else {
                conditions.push('(a.file_type ILIKE ? OR a.file_name ILIKE ?)');
                params.push(`%${fileType}%`, `%.${fileType}%`);
            }
        }

        if (userKeyword && isSuperAdmin(req.user)) {
            conditions.push('(COALESCE(u.username, \'\') ILIKE ? OR COALESCE(u.nickname, \'\') ILIKE ? OR COALESCE(u.deleted_username, \'\') ILIKE ?)');
            params.push(`%${userKeyword}%`, `%${userKeyword}%`, `%${userKeyword}%`);
        }

        if (sessionKeyword) {
            conditions.push('(COALESCE(s.title, \'\') ILIKE ? OR a.session_id ILIKE ?)');
            params.push(`%${sessionKeyword}%`, `%${sessionKeyword}%`);
        }

        const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const rows = await query(`
            SELECT a.*, s.title AS session_title, COALESCE(NULLIF(u.deleted_username, ''), u.username) AS username, u.nickname
            FROM attachments a
            LEFT JOIN sessions s ON s.id = a.session_id
            LEFT JOIN users u ON u.id = a.user_id
            ${where}
            ORDER BY a.created_at DESC
            LIMIT ? OFFSET ?
        `, [...params, limit, offset]);
        const data = rows.map(item => ({
            ...item,
            url: encodeAttachmentUrl(attachmentAccessPath(item), item.access_token)
        }));
        const countRow = await queryOne(`SELECT COUNT(*) AS count FROM attachments a LEFT JOIN sessions s ON s.id = a.session_id LEFT JOIN users u ON u.id = a.user_id ${where}`, params);
        const total = Number(countRow?.count || 0);
        res.json({ data, total, hasMore: offset + data.length < total, isSuperAdmin: isSuperAdmin(req.user) });
    }));

    router.delete('/api/attachments/:id', authMiddleware, asyncHandler(async (req, res) => {
        const attachment = await queryOne('SELECT * FROM attachments WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [req.params.id, req.user.id]);
        if (!attachment) return res.status(404).json({ error: '附件不存在' });
        await execute('UPDATE attachments SET deleted_at = ?, deleted_by_user = 1 WHERE id = ? AND user_id = ?', [getBeijingTimestamp(), req.params.id, req.user.id]);
        logAction(req, '删除附件', `附件ID: ${attachment.id}`);
        res.json({ success: true });
    }));

    router.get('/api/attachments/onlyoffice/file', asyncHandler(async (req, res) => {
        req.originalUrl = String(req.originalUrl || req.url).split('?')[0];
        let claims;
        try {
            claims = require('../services/onlyoffice-preview').verifyAttachmentReadTicket(req.query.token);
        } catch (_) {
            return res.status(403).json({ error: '附件预览凭据无效或已过期。' });
        }
        const user = await require('../auth').getUserById(claims.userId);
        if (!user || user.status === 'disabled' || Number(user.token_version || 0) !== Number(claims.tokenVersion)) {
            return res.status(403).json({ error: '附件预览权限已失效。' });
        }
        const attachment = await getActiveAttachmentById(claims.attachmentId);
        if (!attachment || (Number(attachment.user_id) !== Number(user.id) && !isSuperAdmin(user))) {
            return res.status(404).json({ error: '附件不可用或无权访问。' });
        }
        const target = attachmentFileTarget(attachment);
        if (!target) return res.status(404).json({ error: '附件文件不存在' });
        try {
            await fs.promises.access(target, fs.constants.R_OK);
        } catch (_) {
            return res.status(404).json({ error: '附件文件内容不存在。' });
        }
        const stat = await fs.promises.stat(target);
        res.setHeader('Content-Type', attachment.file_type || 'application/octet-stream');
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const stream = fs.createReadStream(target);
        try {
            await require('node:stream/promises').pipeline(stream, res);
        } catch (_) {
            res.destroy();
        }
    }));

    router.post('/api/attachments/preview-config', authMiddleware, asyncHandler(async (req, res) => {
        const { url, attachmentId } = req.body || {};
        let attachment = null;
        if (attachmentId) {
            attachment = await getActiveAttachmentById(attachmentId);
        } else if (url) {
            const cleanUrl = String(url || '').split(/[?#]/)[0].replace(/^\/api/, '');
            let decodedUrl;
            try { decodedUrl = decodeURIComponent(cleanUrl); } catch (_) { decodedUrl = cleanUrl; }
            const expectedPath = decodedUrl.replace(/^\/+/, '');
            attachment = await getActiveAttachmentByFilePath(expectedPath);
        }
        if (!attachment) {
            return res.status(404).json({ error: '附件不存在或已删除。' });
        }
        if (!isSuperAdmin(req.user) && Number(attachment.user_id) !== Number(req.user.id)) {
            return res.status(403).json({ error: '无权查看该附件。' });
        }

        const target = attachmentFileTarget(attachment);
        if (!target) return res.status(404).json({ error: '附件文件不存在' });
        try {
            await fs.promises.access(target, fs.constants.R_OK);
        } catch (_) {
            return res.status(404).json({ error: '附件物理文件不存在。' });
        }

        const ext = path.extname(attachment.file_name || attachment.file_path).toLowerCase().replace(/^\./, '');
        const isExcel = ['xlsx', 'xls', 'csv'].includes(ext);
        const isWord = ['docx', 'doc'].includes(ext);
        const isPpt = ['pptx', 'ppt'].includes(ext);

        const { configuration, createAttachmentPreviewConfig } = require('../services/onlyoffice-preview');
        let ooConfig = null;
        try { ooConfig = configuration(); } catch (_) { ooConfig = null; }

        if (ooConfig && (isWord || isExcel || isPpt)) {
            try {
                const onlyoffice = createAttachmentPreviewConfig(attachment, req.user, { config: ooConfig });
                if (onlyoffice) {
                    return res.json({
                        success: true,
                        mode: 'onlyoffice',
                        format: ext,
                        onlyoffice
                    });
                }
            } catch (ooErr) {
                logger.warn({ err: ooErr.message, attachmentId: attachment.id }, '创建 ONLYOFFICE 附件预览配置失败');
            }
        }

        if (isExcel && ['xlsx', 'xls'].includes(ext)) {
            const { extractExcelPreviewData } = require('../services/excel-preview');
            try {
                const excelData = extractExcelPreviewData(target);
                return res.json({
                    success: true,
                    mode: 'excel',
                    format: ext,
                    excel: excelData
                });
            } catch (excelErr) {
                return res.status(422).json({ error: excelErr.message || 'Excel 内容解析失败' });
            }
        }

        if (isWord) {
            const { extractDocPreview } = require('../services/doc-preview');
            try {
                const preview = await extractDocPreview(target, attachment.file_type, attachment.file_name);
                return res.json({
                    success: true,
                    mode: 'doc',
                    format: ext,
                    html: preview.html,
                    text: preview.text
                });
            } catch (wordErr) {
                return res.status(422).json({ error: wordErr.message || 'Word 文档读取失败' });
            }
        }

        return res.json({
            success: true,
            mode: 'unsupported',
            format: ext
        });
    }));

    return router;
}

module.exports = { createAttachmentsRouter, normalizeAttachmentRelativePath };
