const {
    query,
    queryOne,
    execute,
    getBeijingTimestamp,
    normalizeRegulationField,
    normalizeRegulationId
} = require('./shared');
const { getReadableRegulationArticle } = require('./catalog');

// users 表不再包含历史的 name/email 列。保留 user_email 输出字段为 NULL，
// 以免旧客户端读取该字段时发生结构性变化。
const USER_DISPLAY_NAME_SQL = "COALESCE(NULLIF(u.nickname, ''), NULLIF(u.deleted_username, ''), u.username)";

async function createRegulationAnnotation({ articleId, userId, content, includeArchived = false }) {
    const aid = normalizeRegulationId(articleId);
    const uid = normalizeRegulationId(userId);
    if (!aid || !uid) return null;
    const safeContent = normalizeRegulationField(content, 5000);
    if (!safeContent) return null;
    if (!(await getReadableRegulationArticle(aid, { includeArchived }))) return null;
    return await queryOne(`
        INSERT INTO regulation_article_annotations (article_id, user_id, content)
        VALUES (?, ?, ?)
        RETURNING *
    `, [aid, uid, safeContent]);
}

async function listRegulationAnnotations({ articleId, includeArchived = false }) {
    const aid = normalizeRegulationId(articleId);
    if (!aid) return [];
    if (!(await getReadableRegulationArticle(aid, { includeArchived }))) return [];
    return await query(`
        SELECT a.*, ${USER_DISPLAY_NAME_SQL} AS user_name, NULL AS user_email
        FROM regulation_article_annotations a
        LEFT JOIN users u ON a.user_id = u.id
        WHERE a.article_id = ?
        ORDER BY a.created_at DESC
    `, [aid]);
}

async function getReadableAnnotation(annotationId, { includeArchived = false } = {}) {
    const id = normalizeRegulationId(annotationId);
    if (!id) return null;
    const statusFilter = includeArchived ? '' : " AND d.status <> 'archived'";
    return await queryOne(`
        SELECT n.id, n.article_id, n.user_id
        FROM regulation_article_annotations n
        JOIN regulation_articles a ON a.id = n.article_id
        JOIN regulation_documents d ON d.id = a.document_id
        WHERE n.id = ? AND d.deleted_at IS NULL${statusFilter}
    `, [id]);
}

async function updateRegulationAnnotation({ annotationId, userId, content, includeArchived = false }) {
    const id = normalizeRegulationId(annotationId);
    const uid = normalizeRegulationId(userId);
    if (!id || !uid) return null;
    const safeContent = normalizeRegulationField(content, 5000);
    if (!safeContent) return null;
    const existing = await getReadableAnnotation(id, { includeArchived });
    if (!existing || Number(existing.user_id) !== Number(uid)) return null; // 只能编辑自己的批注
    const now = getBeijingTimestamp();
    await execute('UPDATE regulation_article_annotations SET content = ?, updated_at = ? WHERE id = ?', [safeContent, now, id]);
    return await queryOne('SELECT * FROM regulation_article_annotations WHERE id = ?', [id]);
}

async function deleteRegulationAnnotation({ annotationId, userId, includeArchived = false }) {
    const id = normalizeRegulationId(annotationId);
    const uid = normalizeRegulationId(userId);
    if (!id || !uid) return false;
    const existing = await getReadableAnnotation(id, { includeArchived });
    if (!existing || Number(existing.user_id) !== Number(uid)) return false;
    await execute('DELETE FROM regulation_article_annotations WHERE id = ?', [id]);
    return true;
}

// #12 查阅审计：记录查阅/检索/下载/问答行为
async function recordRegulationAccess({ userId, documentId = null, action, detail = '' }) {
    const uid = normalizeRegulationId(userId);
    if (!uid || !action) return;
    try {
        await execute(
            'INSERT INTO regulation_access_logs (user_id, document_id, action, detail) VALUES (?, ?, ?, ?)',
            [uid, normalizeRegulationId(documentId), String(action).slice(0, 40), String(detail || '').slice(0, 500)]
        );
    } catch (_err) {
        // 审计失败不影响主流程
    }
}

async function listRegulationAccessLogs({ documentId = null, userId = null, limit = 100, offset = 0 } = {}) {
    const clauses = [];
    const params = [];
    const did = normalizeRegulationId(documentId);
    const uid = normalizeRegulationId(userId);
    if (did) { clauses.push('l.document_id = ?'); params.push(did); }
    if (uid) { clauses.push('l.user_id = ?'); params.push(uid); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 500);
    const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
    const rows = await query(`
        SELECT l.*, ${USER_DISPLAY_NAME_SQL} AS user_name, d.title as document_title
        FROM regulation_access_logs l
        LEFT JOIN users u ON l.user_id = u.id
        LEFT JOIN regulation_documents d ON l.document_id = d.id
        ${where}
        ORDER BY l.created_at DESC
        LIMIT ? OFFSET ?
    `, [...params, safeLimit, safeOffset]);
    const totalRow = await queryOne(`SELECT COUNT(*) as count FROM regulation_access_logs l ${where}`, params);
    return { data: rows, total: Number(totalRow?.count || 0), limit: safeLimit, offset: safeOffset };
}

// #11 生成合规报告（Markdown）：把 AI 问答的问题、回答、依据条文、引用关系汇总
function reportEvidence({ sources = [], grounding = {} }) {
    const verified = grounding?.accepted === true && grounding.status === 'verified';
    const cited = new Set(verified ? grounding.citedSourceIndexes || [] : []);
    const groups = [{ title: '回答引用的条文', items: [] }, { title: '其他检索候选（未引用）', items: [] }];
    sources.forEach((source, i) => {
        if (!source) return;
        const id = Number(source.index) || i + 1;
        const quotes = (grounding?.claims || []).filter(claim => claim.sourceIds.includes(id)).map(claim => claim.quote);
        const text = [
            `[${id}] ${String(source.label || '相关条文').trim()}`,
            source.viaLink ? source.relation || '引用关联' : '',
            source.pageStart ? `第 ${source.pageStart}${source.pageEnd > source.pageStart ? '–' + source.pageEnd : ''} 页` : '',
            quotes.join(' / ') || source.excerpt
        ].filter(Boolean).join(' · ');
        groups[cited.has(id) ? 0 : 1].items.push(text);
    });
    return { groups: groups.filter(group => group.items.length),
        status: verified ? '引用核对通过，仍需人工确认适用性' : '未核验或依据不足，请复核原文' };
}

const reportNote = '本报告由法规查询 AI 自动生成，仅供解释与检索辅助，不应替代正式法务意见。';

function buildRegulationQaReport(report) {
    const { groups, status } = reportEvidence(report);
    const lines = ['# 法规查询合规报告', `生成时间 ${getBeijingTimestamp()}`, status, '## 咨询问题',
        String(report.question || '').trim() || '（未提供问题）', '## AI 回答', String(report.answer || '').trim() || '（无回答内容）'];
    for (const group of groups) lines.push('## ' + group.title, group.items.map(text => '- ' + text).join('\n'));
    return [...lines, '> ' + reportNote].join('\n\n');
}

function buildRegulationQaReportIr(report) {
    const { groups, status } = reportEvidence(report);
    const paragraph = text => ({ type: 'paragraph', runs: [{ text }] });
    const blocks = [
        { type: 'heading', level: 1, text: '法规查询合规报告' }, paragraph(status),
        { type: 'heading', level: 2, text: '咨询问题' },
        paragraph(String(report.question || '').trim() || '（未提供问题）'),
        { type: 'heading', level: 2, text: 'AI 回答' },
        paragraph(String(report.answer || '').trim() || '（无回答内容）')
    ];
    for (const group of groups) {
        blocks.push({ type: 'heading', level: 2, text: group.title });
        blocks.push({ type: 'list', ordered: false, items: group.items });
    }
    blocks.push(paragraph(reportNote));
    return {
        ir_version: '1',
        doc_type: 'report',
        meta: { title: '法规查询合规报告', security_level: 'internal' },
        blocks,
        footer: { page_number: true }
    };
}

module.exports = {
    buildRegulationQaReport,
    buildRegulationQaReportIr,
    createRegulationAnnotation,
    deleteRegulationAnnotation,
    listRegulationAccessLogs,
    listRegulationAnnotations,
    recordRegulationAccess,
    updateRegulationAnnotation
};
