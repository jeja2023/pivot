'use strict';

module.exports = [{
    id: '202612160301_regulation_search_filters',
    description: '法规检索预设保留高级条件与检索模式，旧记录沿用默认值',
    async upPg(client) {
        await client.query("ALTER TABLE regulation_saved_searches ADD COLUMN IF NOT EXISTS filters_json JSONB NOT NULL DEFAULT '{}'::jsonb");
    }
}];
