'use strict';

module.exports = {
    id: '202612150001_presentation_delivery',
    description: '演示文稿按文件保留核验结果，支持离线网页及制作统计。',
    async upPg(client) {
        await client.query(`
            ALTER TABLE presentation_exports DROP CONSTRAINT IF EXISTS presentation_export_format_check;
            ALTER TABLE presentation_exports ADD CONSTRAINT presentation_export_format_check CHECK (format IN ('pptx','pdf','html','png','svg'));
            ALTER TABLE presentation_exports ADD COLUMN IF NOT EXISTS checks_json JSONB;
            CREATE INDEX IF NOT EXISTS idx_presentation_exports_rendition ON presentation_exports(rendition_id);
            CREATE INDEX IF NOT EXISTS idx_presentation_delivery_expiry ON tool_tasks(expires_at) WHERE tool_name='presentation.delivery_job';
            CREATE TABLE IF NOT EXISTS presentation_production_trials (
                tenant_id BIGINT NOT NULL, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                trial_id VARCHAR(96) NOT NULL, path VARCHAR(16) NOT NULL, template_kind VARCHAR(24) NOT NULL,
                pages INTEGER NOT NULL, material_kind VARCHAR(24) NOT NULL,
                submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), confirmed_at TIMESTAMPTZ, draft_at TIMESTAMPTZ, delivered_at TIMESTAMPTZ,
                stage VARCHAR(24) NOT NULL, outcome VARCHAR(24) NOT NULL, tokens BIGINT, edited_pages JSONB NOT NULL DEFAULT '[]',
                PRIMARY KEY(tenant_id,user_id,trial_id,path)
            );
            DROP TRIGGER IF EXISTS pivot_common_recovery_write ON presentation_production_trials;
            CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON presentation_production_trials
            FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier();
        `);
    },
    async downPg(client) {
        // 保留已交付网页与核验记录，旧应用仍可读取原有格式。
        await client.query('DROP INDEX IF EXISTS idx_presentation_delivery_expiry');
    },
    async checkPg(client) {
        const result = await client.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_schema=current_schema() AND table_name='presentation_exports' AND column_name='checks_json')
            AND to_regclass('presentation_production_trials') IS NOT NULL AS present`);
        return result.rows[0]?.present === true;
    }
};
