'use strict';

module.exports = {
    id: '202612070002_chat_auto_execution_default_off',
    description: '将存量库中沿用旧默认值的 chat_auto_execution_enabled 一次性收敛为关闭（0），后续管理员手动开启仍保留。',
    async upPg(client) {
        await client.query(`
            UPDATE app_settings
               SET value = '0',
                   updated_at = (NOW() AT TIME ZONE 'Asia/Shanghai')
             WHERE key = 'chat_auto_execution_enabled'
               AND value = '1'
        `);
    },
    async downPg() {
        // 仅作一次性默认值收敛，不强行回写历史状态。
    }
};
