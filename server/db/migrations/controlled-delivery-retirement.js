'use strict';

module.exports = {
    id: '202612260001_controlled_delivery_retirement',
    description: '安全下线桌面受控文件交付目录：撤销未撤销的本机写入目录授权并取消在途交付意图，保留历史交付与审计事件供只读反查，保留本机设备注册表供本机连接器继续使用。',
    async upPg(client) {
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query(`
            DO $$
            BEGIN
                IF to_regclass(format('%I.agent_local_output_grants', current_schema())) IS NOT NULL THEN
                    UPDATE agent_local_output_grants
                    SET revoked_at = NOW()
                    WHERE revoked_at IS NULL;
                END IF;
                IF to_regclass(format('%I.agent_artifact_delivery_intents', current_schema())) IS NOT NULL THEN
                    UPDATE agent_artifact_delivery_intents
                    SET state = 'cancelled',
                        failure_code = 'controlled_delivery_retired',
                        failure_reason = '受控文件交付目录功能已下线',
                        claim_token_hash = NULL,
                        lease_expires_at = NULL,
                        updated_at = NOW()
                    WHERE state IN ('pending', 'claimed');
                END IF;
            END
            $$;
        `);
    },
    async downPg() {
        // 撤销授权与取消在途交付为不可逆安全收口，不自动恢复旧授权状态。
    },
    async checkPg(client) {
        const grants = await client.query(`
            SELECT CASE WHEN to_regclass(format('%I.agent_local_output_grants', current_schema())) IS NULL THEN 0
                        ELSE (SELECT COUNT(*)::int FROM agent_local_output_grants WHERE revoked_at IS NULL) END AS active_grants,
                   CASE WHEN to_regclass(format('%I.agent_artifact_delivery_intents', current_schema())) IS NULL THEN 0
                        ELSE (SELECT COUNT(*)::int FROM agent_artifact_delivery_intents WHERE state IN ('pending', 'claimed')) END AS active_intents
        `);
        const row = grants.rows[0];
        return Number(row?.active_grants || 0) === 0 && Number(row?.active_intents || 0) === 0;
    }
};
