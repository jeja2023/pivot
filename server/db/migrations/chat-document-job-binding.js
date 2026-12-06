'use strict';

module.exports = {
    id: '202612060001_chat_document_job_binding',
    description: '为文档作业登记服务端创建的对话任务关联，并按处理请求去重。',
    async upPg(client) {
        await client.query(`ALTER TABLE document_jobs ADD COLUMN IF NOT EXISTS chat_run_id VARCHAR(128) REFERENCES agent_runs(id) ON DELETE SET NULL`);
        await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_document_jobs_chat_request
            ON document_jobs(user_id, chat_run_id, idempotency_key) WHERE chat_run_id IS NOT NULL`);
    },
    async downPg(client) {
        await client.query('DROP INDEX IF EXISTS idx_document_jobs_chat_request');
        await client.query('ALTER TABLE document_jobs DROP COLUMN IF EXISTS chat_run_id');
    }
};
