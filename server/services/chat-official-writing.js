'use strict';

const { createHash } = require('node:crypto');
const { TYPES } = require('../../client/common/official-writing-document');
const { readTaskSource } = require('../repositories/chat-conversation-turns');

function definition() {
    return { name: 'official_writing.create', title: '保存公文初稿并导出', capabilities: ['document.render'], idempotent: true, side_effect: true, concurrency: 'write',
        description: '保存可在公文写作应用继续编辑的公文初稿，导出普通版式 DOCX。正文不要复述标题；缺失的发文信息保留待补充。',
        input_schema: { type: 'object', additionalProperties: false, required: ['title', 'docType', 'draft'], properties: {
            title: { type: 'string', minLength: 1, maxLength: 120 }, docType: { type: 'string', enum: TYPES }, draft: { type: 'string', minLength: 1, maxLength: 40000 }
        } } };
}

async function execute(input, user, context) {
    const run = context.run;
    const metadata = require('./agent-validators').parseJsonObject(run?.metadata);
    if (metadata?.chatBridge?.application !== 'official-writing') throw Object.assign(new Error('请通过对话里的公文写作应用起草。'), { status: 422, expose: true });
    await require('./chat-application-intent').assertChatApplicationEnabled('official-writing');
    const source = run?.id && await readTaskSource(run.id, user.id);
    const title = String(input.title || '').trim();
    const draft = String(input.draft || '').trim();
    if (!source || !title || !draft || !TYPES.includes(input.docType)) throw Object.assign(new Error('请提供有效的公文文种、标题和正文，并保留当前任务的原始资料。'), { status: 422, expose: true });
    context.signal?.throwIfAborted();
    const key = createHash('sha256').update(JSON.stringify([run.id, title, input.docType, draft])).digest('hex').slice(0, 27);
    const id = `chatdoc_${key}`;
    const service = require('./official-writing-documents');
    const document = await service.getOfficialWritingDocument(user, id).catch(error => {
        if (error.code === 'OFFICIAL_WRITING_DOCUMENT_NOT_FOUND') return service.saveOfficialWritingDocument(user, id, { title, manualTitle: true, version: 0,
            state: { schemaVersion: 2, docType: input.docType, draft, meta: { documentTitle: title } } });
        throw error;
    });
    const { createOrUpdateRunArtifact } = require('./agent-artifacts');
    const artifact = await createOrUpdateRunArtifact({ runId: run.id, user, type: `official_${key}`, title, content: JSON.stringify({ documentId: id }), note: '对话公文初稿' });
    const blocks = document.state.draft.split(/\r?\n/u).map(value => value.trim()).filter(Boolean).map(text => ({ type: 'paragraph', text }));
    const result = await require('./agent-tools-artifacts').executeArtifactTool('artifact.render', { artifactId: artifact.id, format: 'docx',
        ir: { ir_version: '1', doc_type: 'official_document', meta: { title: document.state.meta.documentTitle || document.title, layout: 'plain', security_level: 'public' }, blocks } }, user, context);
    return { ...result, documentId: id, text: '公文初稿和 DOCX 已保存，可在公文写作应用继续核对、编辑和排版。' };
}

module.exports = { definition, execute };
