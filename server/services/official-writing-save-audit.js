'use strict';

// 公文写作草稿保存审计策略：
// - 新建与用户主动保存节点（保存版本、恢复版本、重命名、清理历史、导出前保存、手动保存）必记审计；
// - 高频自动保存与未标注来源的普通保存按「同一用户 + 同一公文」在时间窗口内合并记录，防止打字刷爆审计表；
// - 无实际内容变动时不写审计日志。
const OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS = 5 * 60 * 1000;
const MAX_AUDIT_WINDOW_ENTRIES = 4096;
const MAX_AUDIT_TITLE_LENGTH = 60;

const EXPLICIT_SAVE_REASON_LABELS = Object.freeze({
    manual: '手动保存',
    version_snapshot: '保存版本',
    version_restore: '恢复版本',
    ai_apply: '采纳 AI 修改',
    rename: '重命名',
    clear_history: '清理历史',
    export: '导出前保存'
});

function formatAuditTitle(value) {
    const cleaned = String(value || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) return '未命名公文';
    if (cleaned.length <= MAX_AUDIT_TITLE_LENGTH) return cleaned;
    return `${cleaned.slice(0, MAX_AUDIT_TITLE_LENGTH - 1)}…`;
}

function buildAuditKey(userId, documentId) {
    return `${String(userId ?? '').trim()}:${String(documentId ?? '').trim()}`;
}

function createOfficialWritingSaveAuditor({
    windowMs = OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS,
    maxEntries = MAX_AUDIT_WINDOW_ENTRIES
} = {}) {
    const safeWindowMs = Number.isFinite(windowMs) && windowMs >= 0
        ? windowMs
        : OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS;
    const safeMaxEntries = Number.isInteger(maxEntries) && maxEntries > 0
        ? maxEntries
        : MAX_AUDIT_WINDOW_ENTRIES;
    const lastAuditByKey = new Map();

    function prune(now) {
        if (!lastAuditByKey.size) return;
        for (const [key, recordedAt] of lastAuditByKey.entries()) {
            if (now - recordedAt >= safeWindowMs) {
                lastAuditByKey.delete(key);
            }
        }
        while (lastAuditByKey.size > safeMaxEntries) {
            const oldestKey = lastAuditByKey.keys().next().value;
            if (oldestKey === undefined) break;
            lastAuditByKey.delete(oldestKey);
        }
    }

    function touch(key, now) {
        lastAuditByKey.delete(key);
        lastAuditByKey.set(key, now);
        if (lastAuditByKey.size > safeMaxEntries) {
            prune(now);
        }
    }

    function evaluate({ userId, document, saveReason, now = Date.now() } = {}) {
        if (!document || document.isModified === false) return null;
        const docId = String(document.id || '').trim();
        if (!docId) return null;

        const version = Math.max(1, Number(document.version || 1));
        const title = formatAuditTitle(document.title);
        const key = buildAuditKey(userId, docId);
        const normalizedReason = String(saveReason || '').trim().toLowerCase();

        if (document.isCreated === true) {
            touch(key, now);
            return {
                action: '新建公文写作草稿',
                details: `公文标识: ${docId}，标题: ${title}，版本: v${version}`
            };
        }

        if (Object.hasOwn(EXPLICIT_SAVE_REASON_LABELS, normalizedReason)) {
            touch(key, now);
            return {
                action: '保存公文写作草稿',
                details: `公文标识: ${docId}，标题: ${title}，方式: ${EXPLICIT_SAVE_REASON_LABELS[normalizedReason]}，版本: v${version}`
            };
        }

        const lastAt = lastAuditByKey.get(key);
        if (typeof lastAt === 'number' && now - lastAt < safeWindowMs) {
            return null;
        }

        touch(key, now);
        return {
            action: '自动保存公文草稿',
            details: `公文标识: ${docId}，标题: ${title}，版本: v${version}`
        };
    }

    function clear(userId, documentId) {
        lastAuditByKey.delete(buildAuditKey(userId, documentId));
    }

    return {
        evaluate,
        clear,
        getTrackedCount: () => lastAuditByKey.size
    };
}

module.exports = {
    OFFICIAL_WRITING_AUTOSAVE_AUDIT_WINDOW_MS,
    createOfficialWritingSaveAuditor
};
