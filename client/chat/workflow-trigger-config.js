/* 两个工作区共用触发器回填规则，编辑来源时同步核对增量起点。 */
(function () {
    function normalize(type, config = {}) {
        if (type === 'webhook') return {
            inputMapping: config.inputMapping || config.input_mapping || {},
            staticInputs: config.staticInputs || config.static_inputs || {},
            dedupePath: config.dedupePath || config.dedupe_path || '',
            requireSignature: config.requireSignature === true || config.require_signature === true,
            goalTemplate: config.goalTemplate || config.goal_template || ''
        };
        if (type === 'file') return {
            directory: config.directory || '',
            extensions: Array.isArray(config.extensions) ? config.extensions.join(', ') : String(config.extensions || ''),
            inputName: config.inputName || config.input_name || 'filePath',
            goalTemplate: config.goalTemplate || config.goal_template || ''
        };
        return {
            connectionId: config.connectionId || config.connection_id || '',
            query: config.query || '',
            watermarkField: config.watermarkField || config.watermark_field || 'updated_at',
            initialWatermark: config.initialWatermark || config.initial_watermark || '',
            inputName: config.inputName || config.input_name || 'rows',
            goalTemplate: config.goalTemplate || config.goal_template || ''
        };
    }

    function resetsWatermark(item, payload) {
        if (!item || payload.triggerType !== 'database') return false;
        const before = normalize('database', item.config);
        return ['connectionId', 'query', 'watermarkField', 'initialWatermark']
            .some(field => String(before[field]) !== String(payload.config[field]));
    }

    // 计划和触发器使用发布版摘要，不能只提供当前资产搜索页的候选项。
    async function publishedOptions(read, first = null) {
        const owner = window.Pivot.legacy.currentUser?.id;
        if (first && !Array.isArray(first.data)) throw new Error('工作流列表加载失败，请重试。');
        if (first && !(first.total > first.data.length)) return first.data.filter(row => Number(row.published_version) > 0);
        const items = new Map();
        let page = 1;
        do {
            const result = await read(page);
            if (owner !== window.Pivot.legacy.currentUser?.id) return [];
            if (!Array.isArray(result.data)) throw new Error('工作流列表加载失败，请重试。');
            for (const row of result.data) {
                if (Number(row.published_version) > 0) items.set(String(row.id), row);
            }
            if (!result.data.length || !(result.total > page * result.limit)) break;
            page++;
        } while (true);
        return [...items.values()];
    }

    window.Pivot.registerModule('agent.workflowTriggerConfig', { normalize, resetsWatermark, publishedOptions });
})();
