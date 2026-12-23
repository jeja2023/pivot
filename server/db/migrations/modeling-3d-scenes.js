'use strict';

const { randomUUID } = require('node:crypto');
const scene = require('../../../client/common/sandbox-model-scene');
const { validateModelParameters } = require('../../../client/common/sandbox-model-policy');

function convert(parameters) {
    if (Array.isArray(parameters?.nodes)) {
        const { schemaVersion, ...snapshot } = parameters;
        scene.check(schemaVersion === undefined || schemaVersion === 2, '三维场景格式未知，请核对备份后重试。');
        return scene.validate(snapshot);
    }
    if (parameters?.empty === true) {
        scene.keys(parameters, ['empty']);
        return scene.create([], () => randomUUID());
    }
    const { parts = [], ...first } = validateModelParameters(parameters, false);
    return scene.create([first, ...parts], () => randomUUID());
}

module.exports = {
    id: '202612230004_modeling_3d_scenes',
    description: '将三维项目历史与渲染快照统一为节点场景，保留修订号和已有节点标识。',
    async upPg(client) {
        // 仅在升级事务中转换。历史最多包含 30 份快照，分批读取，避免一次载入整库。
        let cursor = null;
        for (;;) {
            const { rows } = await client.query(`SELECT id, versions_json FROM modeling_3d_projects
                WHERE ($1::text IS NULL OR id > $1) AND EXISTS (
                    SELECT 1 FROM jsonb_array_elements(versions_json) AS item
                    WHERE NOT jsonb_exists(item->'parameters', 'nodes') OR jsonb_exists(item->'parameters', 'schemaVersion')
                ) ORDER BY id LIMIT 8 FOR UPDATE`, [cursor]);
            if (!rows.length) break;
            for (const row of rows) {
                const versions = row.versions_json.map(item => ({ ...item, parameters: convert(item.parameters) }));
                const { objects } = scene.inspect(versions.at(-1).parameters);
                await client.query('UPDATE modeling_3d_projects SET versions_json = $1::jsonb, object_count = $2 WHERE id = $3',
                    [JSON.stringify(versions), objects, row.id]);
                cursor = row.id;
            }
        }
        // 已入队任务固定使用提交时的节点和机位，不能从项目当前修订重新生成。
        await client.query(`UPDATE modeling_3d_jobs SET snapshot = snapshot - 'schemaVersion'
            WHERE snapshot->'schemaVersion' = '2'::jsonb AND jsonb_typeof(snapshot->'nodes') = 'array'`);
    }
};
