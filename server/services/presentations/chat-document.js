'use strict';

const { createHash } = require('node:crypto');
const { parse: parseChatDeck } = require('../../../client/common/chat-presentation');
const { getReplyTarget } = require('../../repositories/chat-reply-versions');
const { readChatDocumentSource } = require('../chat-document-source');
const { assertChatApplicationEnabled } = require('../chat-application-intent');
const { presentationError } = require('./presentation-schema');
const service = require('./presentation-service');
const { compileDesignPlan } = require('./presentation-design-compiler');
const { renderPresentation } = require('./presentation-renderer');

function unavailable() {
    return presentationError('当前回复或文稿已不可用，请重新打开会话。', 404, 'CHAT_PRESENTATION_UNAVAILABLE');
}

// 仅从当前账号的已保存回复派生文稿。客户端不能提供目标文稿 ID、资源地址或执行指令。
async function resolveChatPresentation(user, body, signal) {
    await assertChatApplicationEnabled('presentations');
    const { sessionId, messageId, source, create, templateId: rawTemplateId } = body;
    if (!Number.isSafeInteger(messageId) || messageId < 1 || typeof sessionId !== 'string' || !sessionId || sessionId.length > 160
        || typeof create !== 'boolean' || typeof source !== 'string' || !source || source.length > 160000
        || (rawTemplateId !== undefined && (typeof rawTemplateId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(rawTemplateId)))) {
        throw presentationError('对话文稿参数无效，请重新打开原回复。');
    }
    const { raw, target, reply, message } = await readChatDocumentSource(user, body, 'pivot-ppt', unavailable);
    let data;
    try { data = parseChatDeck(raw); } catch (error) { throw presentationError(error.message); }
    const requestedTemplateId = rawTemplateId || data.templateId || 'executive-clean';
    const id = 'chatppt_' + createHash('sha256').update(JSON.stringify([user.id, sessionId, messageId, raw])).digest('hex').slice(0, 40);
    const readLinkedDocument = async () => {
        const item = await service.getPresentation(user, id);
        if (item && (!item.isOwner || item.status === 'archived')) throw unavailable();
        return item;
    };
    const savedInfo = async (item, created = false, warnings = []) => {
        const tplId = item.template?.id;
        const resolved = tplId ? await service.resolveTemplateForUser(user, tplId).catch(() => null) : null;
        return { presentation: item, created, templateId: tplId, templateName: resolved?.name || tplId || '', warnings };
    };
    const saved = await readLinkedDocument();
    if (saved) return savedInfo(saved, false, []);
    // 受治理回复没有转存授权时，不把资料复制为独立可共享文件。
    if (create && message.knowledge_evidence) throw presentationError('回复包含受控知识库资料，请在 PPT 制作中选择有权使用的原始材料。', 403, 'CHAT_PRESENTATION_SOURCE_REQUIRED');
    const template = await service.resolveTemplateForUser(user, requestedTemplateId);
    if (!template) throw unavailable();
    const compiled = await compileDesignPlan(data, template, [], { signal, preserveVisible: true, allowSplit: true });
    const draft = { id, title: data.title, templateId: template.id,
        templateVersion: template.version, content: compiled.presentation, tags: ['聊天生成'] };
    if (!create) {
        // 首次显示沿用工作台排版，不创建文稿、导出记录或临时文件。只允许输出本服务绘制的静态图。
        const { content } = await service.preparePresentationDraft(user, draft);
        const pages = [];
        let bytes = 0;
        for (let slideIndex = 0; slideIndex < content.slides.length; slideIndex++) {
            signal?.throwIfAborted();
            const { buffer } = await renderPresentation(content, 'svg', { signal, slideIndex });
            bytes += buffer.length;
            if (bytes > 4 * 1024 * 1024) throw presentationError('整套预览过大，请保存后按页查看。', 413);
            pages.push(buffer.toString('utf8'));
        }
        const previewSlides = content.slides.map(slide => {
            const texts = slide.elements.filter(el => el.type === 'text' && el.visible !== false && !el.locked).map(el => el.content.text);
            return { title: texts[0] || '', description: texts.slice(1).join('。'), speakerNotes: slide.speakerNotes || '' };
        });
        return { presentation: null, created: false, pages, previewSlides, templateId: template.id, templateName: template.name, templateVersion: template.version, warnings: compiled.warnings };
    }
    if (body.templateVersion !== undefined && body.templateVersion !== template.version) {
        throw presentationError('排版模板已更新，请重新打开对话文稿后再保存。', 409, 'CHAT_PRESENTATION_TEMPLATE_CHANGED');
    }
    signal?.throwIfAborted();
    try {
        const presentation = await service.createPresentation(user, draft, {
            signal, guard: async trx => {
                const latest = await getReplyTarget(target, trx);
                if (!latest || latest.reply_revision !== reply.reply_revision) throw unavailable();
            }
        });
        return { presentation, created: true, templateId: template.id, templateName: template.name, warnings: compiled.warnings };
    } catch (error) {
        if (error.code !== 'PRESENTATION_DOCUMENT_EXISTS') throw error;
        const existing = await readLinkedDocument();
        if (!existing) throw unavailable();
        return savedInfo(existing, false, []);
    }
}

async function previewPage(user, id, index, version, digest, signal) {
    await assertChatApplicationEnabled('presentations');
    if (typeof version !== 'string' || typeof digest !== 'string' || !/^chatppt_[a-f0-9]{40}$/u.test(id) || !/^(?:0|[1-9]\d{0,2})$/u.test(index)
        || !/^[1-9]\d{0,9}$/u.test(version) || !/^[a-f0-9]{64}$/u.test(digest)) throw presentationError('预览页码或文稿版本无效。');
    const item = await service.getPresentation(user, id);
    if (!item?.isOwner || item.status === 'archived' || !item.content.slides[Number(index)]) throw unavailable();
    if (item.version !== Number(version) || item.contentDigest !== digest) {
        throw presentationError('文稿已更新，请刷新预览。', 409, 'PRESENTATION_VERSION_CONFLICT');
    }
    const assets = await service.resolvePresentationAssets(user, item.content, { presentationId: item.id });
    const page = await renderPresentation(item.content, 'png', { signal, slideIndex: Number(index), assetResolver: async ref => assets.get(ref) || null });
    signal?.throwIfAborted();
    return page.buffer;
}

module.exports = { resolveChatPresentation, previewPage };
