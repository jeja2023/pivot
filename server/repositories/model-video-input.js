'use strict';

const { queryOne, execute } = require('../db/client');

function getModelVideoEndpoint(id) {
    return queryOne('SELECT id, user_id, url, model_name, api_key, user_agent, status, supports_video, max_input_tokens, max_tokens, context_window_tokens, max_concurrent, daily_token_limit, thinking_control_mode FROM models WHERE id = ?', [id]);
}

function updateModelVideoInput(model, enabled) {
    return execute(`
        UPDATE models SET supports_video = ?
        WHERE id = ? AND user_id IS NOT DISTINCT FROM ? AND url IS NOT DISTINCT FROM ?
          AND model_name IS NOT DISTINCT FROM ? AND api_key IS NOT DISTINCT FROM ?
          AND user_agent = ? AND status IS NOT DISTINCT FROM ? AND supports_video = ?
    `, [enabled ? 1 : 0, model.id, model.user_id, model.url, model.model_name, model.api_key, model.user_agent, model.status, model.supports_video]);
}

module.exports = { getModelVideoEndpoint, updateModelVideoInput };
