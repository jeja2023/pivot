'use strict';

const { createHash } = require('node:crypto');
const { ACTIVE_STATUSES } = require('./agent-validators');

const KEEP_RECENT_MESSAGES = Math.max(1, Number.parseInt(process.env.MEMORY_SUMMARY_KEEP_COUNT, 10) || 6);
const MIN_ARCHIVE_MESSAGES = Math.max(1, Number.parseInt(process.env.MEMORY_MIN_MESSAGES_TO_COMPRESS, 10) || 1);
const SUMMARY_PREFIX = '【短期会话记忆摘要】：';
const SUMMARY_TOKEN_LIMIT = 768;

function buildCompactionPlan(rows, modelCfg) {
    const { getStoredMessageContextTokens, estimateTokens } = require('../llm');
    const summaries = rows.filter(row => Number(row.is_summary));
    const turns = [];
    const byUserId = new Map();
    let current = null;
    for (const row of rows) {
        if (Number(row.is_summary)) continue;
        if (row.role === 'user') {
            current = { messages: [row], complete: false, busy: false };
            byUserId.set(String(row.id), current);
            turns.push(current);
        } else if (row.role === 'assistant') {
            const turn = row.user_message_id == null ? current : byUserId.get(String(row.user_message_id));
            if (!turn) continue;
            turn.messages.push(row);
            turn.complete = true;
            turn.busy ||= Boolean(row.agent_run_id && (!row.run_status || ACTIVE_STATUSES.has(row.run_status)));
        }
    }

    // 最新一轮始终保留，跨旧版归档断点或仍在等待回答的轮次也继续保留。
    const completed = turns.slice(0, -1).filter(turn => turn.complete && !turn.busy);
    let keep = turns.at(-1)?.messages.length || 0;
    let archiveTurnCount = completed.length;
    while (archiveTurnCount > 1 && keep < KEEP_RECENT_MESSAGES) {
        archiveTurnCount -= 1;
        keep += completed[archiveTurnCount].messages.length;
    }
    let selectedTurns = completed.slice(0, archiveTurnCount);
    if (selectedTurns.reduce((total, turn) => total + turn.messages.length, 0) < MIN_ARCHIVE_MESSAGES) selectedTurns = [];
    const originals = selectedTurns.flatMap(turn => turn.messages).sort((a, b) => Number(a.id) - Number(b.id));
    const sourceTokens = [...originals, ...summaries].reduce((total, row) => total + getStoredMessageContextTokens(row), 0);
    const outputLimit = Math.min(SUMMARY_TOKEN_LIMIT, Number(modelCfg?.max_tokens) || SUMMARY_TOKEN_LIMIT,
        sourceTokens - estimateTokens(SUMMARY_PREFIX) - 1);
    if ((!originals.length && summaries.length < 2) || outputLimit < 16) return null;
    const included = [...summaries, ...originals];
    const selectionId = createHash('sha256').update(JSON.stringify([modelCfg?.id, modelCfg?.context_window_tokens, modelCfg?.max_input_tokens,
        outputLimit, included.map(row => [row.id, row.revision])])).digest('hex');
    return {
        originals, summaries, sourceTokens, outputLimit,
        preview: {
            selectionId,
            turnCount: selectedTurns.length,
            messageCount: originals.length,
            retainedTurns: turns.length - selectedTurns.length,
            mergedSummaries: summaries.length,
            firstAt: originals[0]?.created_at || null,
            lastAt: originals.at(-1)?.created_at || null,
            estimatedFreedTokens: Math.max(0, sourceTokens - outputLimit - estimateTokens(SUMMARY_PREFIX))
        }
    };
}

module.exports = { buildCompactionPlan, SUMMARY_PREFIX };
