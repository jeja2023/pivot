'use strict';

module.exports = [{
    id: '202612100001_common_recovery_transcription_tables',
    description: '为音视频转写业务表补齐共同恢复语句级写入保护触发器。',
    async upPg(client) {
        for (const table of ['transcription_jobs', 'transcription_segments', 'transcription_revisions', 'transcription_terms']) {
            await client.query(`DROP TRIGGER IF EXISTS pivot_common_recovery_write ON "${table}";
                CREATE TRIGGER pivot_common_recovery_write BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "${table}"
                FOR EACH STATEMENT EXECUTE FUNCTION pivot_common_recovery_write_barrier()`);
        }
    }
}];
