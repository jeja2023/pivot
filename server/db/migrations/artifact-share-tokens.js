'use strict';

const crypto = require('node:crypto');

module.exports = [{
    id: '202612270001_artifact_share_tokens',
    description: '为产物公开分享表补充高熵随机 share_token 并建立唯一索引，消除自增数字 ID 遍历风险。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE agent_artifact_shares
            ADD COLUMN IF NOT EXISTS share_token VARCHAR(96)
        `);
        const pending = await client.query(`
            SELECT id
            FROM agent_artifact_shares
            WHERE share_token IS NULL OR TRIM(share_token) = ''
        `);
        for (const row of (pending.rows || [])) {
            const token = crypto.randomBytes(24).toString('base64url');
            await client.query(
                'UPDATE agent_artifact_shares SET share_token = $1 WHERE id = $2',
                [token, row.id]
            );
        }
        await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_artifact_shares_token_unique
            ON agent_artifact_shares(share_token)
            WHERE share_token IS NOT NULL
        `);
    }
}];
