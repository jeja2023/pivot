'use strict';

const { asyncHandler } = require('../http');
const sessionsRepository = require('../repositories/sessions');
const { getRunDetailForUser } = require('../services/agent-runs');
const { createKnowledgeArticle } = require('../services/knowledge-content');
const { parseChatSelection, readChatSelection } = require('../services/chat-content-selection');
const { readChatShare, shareIdPattern } = require('../services/chat-session-shares');

function clampKnowledgeDraftText(value, max = 200000) {
    const text = String(value || '').trim();
    return text.length > max ? `${text.slice(0, max)}\n\n（内容过长，已截断）` : text;
}

function chatDraftText(text) {
    if (text.length > 2_000_000) {
        throw Object.assign(new Error('内容超过知识库草稿容量，请指定轮次分批保存。'), { status: 413 });
    }
    return text;
}

function registerKnowledgeDraftRoutes(router, {
    authMiddleware,
    logAction,
    getRunDetailForUser: loadRunDetail = getRunDetailForUser,
    createKnowledgeArticle: saveKnowledgeArticle = createKnowledgeArticle
}) {
    router.post('/knowledge/drafts/from-chat', authMiddleware, asyncHandler(async (req, res) => {
        const shareId = req.body?.shareId;
        if (shareId != null) {
            const share = typeof shareId === 'string' && shareIdPattern.test(shareId)
                ? await readChatShare(shareId, req.user) : null;
            if (!share) return res.status(404).json({ error: '共享已撤销或来源无法查阅。' });
            const content = chatDraftText(share.messages.map(message => {
                const label = message.role === 'assistant' ? `助手 · 版本 ${Number(message.revision) + 1}` : '用户';
                const sources = message.citationKeys.map(key => `[资料引用](/api/knowledge/citations/${encodeURIComponent(key)})`).join('、');
                return `### ${label}\n${message.content}${sources ? `\n\n${sources}` : ''}`;
            }).join('\n\n'));
            const created = await saveKnowledgeArticle({ user: req.user, title: share.title, content, summary: `来源对话快照 ${shareId}。` });
            if (!created) return res.status(400).json({ error: '共享正文为空，无法创建知识草稿。' });
            logAction?.(req, '共享对话沉淀知识草稿', { shareId, documentId: created.document.id });
            return res.status(201).json({ success: true, draft: { documentId: created.document.id, versionId: created.version.id, citationKey: created.citationKey } });
        }
        const sessionId = String(req.body?.sessionId || '').trim().slice(0, 128);
        const session = sessionId ? await sessionsRepository.getSessionById(sessionId, req.user.id) : null;
        if (!session) return res.status(404).json({ error: '会话不存在或无权沉淀。' });
        const selection = parseChatSelection(req.body, { legacyDraft: true });
        const selected = await readChatSelection(sessionId, req.user, selection);
        const content = chatDraftText(selected.map(message => {
            const role = message.role === 'assistant' ? '助手' : message.role === 'user' ? '用户' : message.role;
            return `### ${role}\n${message.content || ''}`;
        }).join('\n\n'));
        const created = await saveKnowledgeArticle({
            user: req.user,
            title: String(req.body?.title || session.title || '对话知识草稿').trim().slice(0, 255),
            content,
            collectionId: req.body?.collectionId,
            summary: `来源会话 ${sessionId}，消息 ${selected.length} 条。`
        });
        if (!created) return res.status(400).json({ error: '无法创建对话知识草稿。' });
        logAction?.(req, '会话沉淀知识草稿', { sessionId, documentId: created.document.id, messageCount: selected.length });
        return res.status(201).json({ success: true, draft: { documentId: created.document.id, versionId: created.version.id, citationKey: created.citationKey } });
    }));

    router.post('/knowledge/drafts/from-agent', authMiddleware, asyncHandler(async (req, res) => {
        const runId = String(req.body?.runId || '').trim().slice(0, 128);
        const detail = runId ? await loadRunDetail(runId, req.user) : null;
        if (!detail?.run) return res.status(404).json({ error: 'Agent 运行不存在或无权沉淀。' });
        if (detail.knowledgeAccess?.current === false) {
            return res.status(403).json({
                error: detail.knowledgeAccess.message || '该运行关联的资料来源已变化或不可访问，无法沉淀草稿。',
                code: detail.knowledgeAccess.reasonCode || 'KNOWLEDGE_ACCESS_CHANGED'
            });
        }
        const run = detail.run;
        const finalAnswer = String(run.final_answer || '').trim();
        const formatStepOutput = output => {
            if (typeof output === 'string') return output.trim();
            try {
                return JSON.stringify(output, null, 2);
            } catch (_error) {
                return String(output || '').trim();
            }
        };
        const stepEvidence = (detail.steps || [])
            .filter(step => step.status === 'success' && step.output && step.output?.retrieval?.status !== 'blocked')
            .slice(-8)
            .map(step => ({ title: step.title || step.type || '执行步骤', text: formatStepOutput(step.output) }))
            .filter(step => step.text)
            .map(step => `### ${step.title}\n${step.text}`)
            .join('\n\n');
        const content = clampKnowledgeDraftText([
            '## 任务目标', run.goal || '',
            finalAnswer ? '\n## 最终结论\n' + finalAnswer : '',
            stepEvidence ? '\n## 关键执行证据\n' + stepEvidence : ''
        ].join('\n'));
        if (!content.trim()) return res.status(400).json({ error: '该 Agent 运行尚无可沉淀内容。' });
        const created = await saveKnowledgeArticle({
            user: req.user,
            title: String(req.body?.title || run.title || `Agent 运行 ${runId}`).trim().slice(0, 255),
            content,
            collectionId: req.body?.collectionId,
            summary: `来源 Agent 运行 ${runId}。`
        });
        if (!created) return res.status(400).json({ error: '无法创建 Agent 知识草稿。' });
        logAction?.(req, 'Agent 运行沉淀知识草稿', { runId, documentId: created.document.id });
        return res.status(201).json({ success: true, draft: { documentId: created.document.id, versionId: created.version.id, citationKey: created.citationKey } });
    }));
}

module.exports = { registerKnowledgeDraftRoutes };
