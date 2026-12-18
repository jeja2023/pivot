const db = require('../db/client');
const {
    getBeijingDayBounds, shiftDayString, getBeijingDateExclusiveEnd,
    buildDateRangeConditions, dateGroupExpr, tokenUsageSubquery
} = require('./admin-stats-service');

function overviewPeriod({ days, start, end }, now = new Date()) {
    const today = getBeijingDayBounds(now).start.slice(0, 10);
    if (days !== undefined) {
        if (!['1', '7', '30'].includes(days) || start !== undefined || end !== undefined) return null;
        end = today;
        start = shiftDayString(today, 1 - Number(days));
    }
    const valid = day => typeof day === 'string' && /^20\d\d-\d\d-\d\d$/.test(day)
        && Number.isFinite(Date.parse(day)) && shiftDayString(day, 0) === day;
    if (!valid(start) || !valid(end) || end > today || start > end) return null;
    const length = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
    if (length > 90) return null;
    return { start, end, length, previous: shiftDayString(start, -length) };
}

async function loadOverview(period, userId, connection = db) {
    const { start, end, length, previous } = period;
    const { conditions, params } = buildDateRangeConditions(previous, getBeijingDateExclusiveEnd(end));
    if (userId !== null) {
        conditions.push('user_id = ?');
        params.push(userId);
    }
    const where = conditions.join(' AND ');
    const day = dateGroupExpr();
    // 同一快照内先聚合再关联模型。周期人数单独去重，不能累加每日人数。
    const rows = await connection.query(`
        WITH activity AS (
            SELECT ${day} AS day, user_id, role FROM messages
            WHERE ${where} AND deleted_at IS NULL
        ), usage_daily AS (
            SELECT ${day} AS day, model_id, SUM(token_count) AS tokens
            FROM (${tokenUsageSubquery(where)}) u GROUP BY 1, 2
        )
        SELECT day, NULL AS name, COUNT(*) AS messages,
               COUNT(DISTINCT user_id) FILTER (WHERE role = 'user') AS active,
               0 AS sessions, 0 AS tokens FROM activity GROUP BY day
        UNION ALL
        SELECT CASE WHEN day >= ? THEN 'current' ELSE 'previous' END, NULL, 0,
               COUNT(DISTINCT ${userId === null ? 'user_id' : 'day'}), 0, 0
        FROM activity WHERE role = 'user' GROUP BY 1
        UNION ALL
        SELECT ${day}, NULL, 0, 0, COUNT(*), 0 FROM sessions
        WHERE ${where} AND deleted_at IS NULL GROUP BY 1
        UNION ALL
        SELECT day, NULL, 0, 0, 0, SUM(tokens) FROM usage_daily GROUP BY day
        UNION ALL
        SELECT 'model', COALESCE(m.name, '未知模型'), 0, 0, 0, SUM(u.tokens)
        FROM usage_daily u LEFT JOIN models m ON m.id = u.model_id
        WHERE u.day >= ? GROUP BY 2 HAVING SUM(u.tokens) > 0
    `, [...params, ...params, ...params, start, ...params, start]);

    const empty = () => ({ active: 0, sessions: 0, messages: 0, tokens: 0 });
    const daily = Array.from({ length }, (_, i) => ({ day: shiftDayString(start, i), ...empty() }));
    const current = empty();
    const prior = empty();
    const models = [];
    for (const row of rows) {
        if (row.day === 'model') {
            models.push({ name: row.name, tokens: Number(row.tokens) });
        } else if (row.day === 'current' || row.day === 'previous') {
            (row.day === 'current' ? current : prior).active = Number(row.active);
        } else {
            const point = daily[(Date.parse(row.day) - Date.parse(start)) / 86400000];
            if (point) point.active += Number(row.active);
            for (const key of ['messages', 'sessions', 'tokens']) {
                const value = Number(row[key]);
                (point ? current : prior)[key] += value;
                if (point) point[key] += value;
            }
        }
    }
    models.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
    if (models.length > 4) {
        const tokens = models.splice(4).reduce((sum, item) => sum + item.tokens, 0);
        models.push({ name: '其他模型', tokens });
    }
    return { period, current, prior, daily, models, isPersonal: userId !== null };
}

module.exports = { overviewPeriod, loadOverview };
