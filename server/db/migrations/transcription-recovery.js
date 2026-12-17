'use strict';

module.exports = {
    id: '202612170101_transcription_recovery',
    description: '保存转写队列的下次领取时间和连续等待次数，清理历史重试残留的复核标志。',
    async upPg(client) {
        await client.query(`ALTER TABLE transcription_jobs
            ADD COLUMN IF NOT EXISTS retry_after TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS defer_count INTEGER NOT NULL DEFAULT 0;
            UPDATE transcription_segments SET review_needed=FALSE WHERE state='pending' AND review_needed`);
    },
    async downPg(client) {
        await client.query('ALTER TABLE transcription_jobs DROP COLUMN IF EXISTS retry_after, DROP COLUMN IF EXISTS defer_count');
    }
};
