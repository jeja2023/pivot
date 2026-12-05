'use strict';

module.exports = {
    id: '202612050001_chat_pdf_text_coverage',
    description: '保存聊天附件的 PDF 原生文字覆盖范围。',
    upPg: client => client.query('ALTER TABLE attachments ADD COLUMN IF NOT EXISTS pdf_text_coverage JSONB'),
    downPg: client => client.query('ALTER TABLE attachments DROP COLUMN IF EXISTS pdf_text_coverage')
};
