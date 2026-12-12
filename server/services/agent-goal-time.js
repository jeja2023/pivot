'use strict';

const { getBeijingTimestamp } = require('../time');
const { computeNextCronDate } = require('./cron-expression');

const DAY = 86400000;

function timerExpression(trigger) {
    if (trigger.frequency === 'cron') return trigger.cronExpression;
    const [hour, minute] = String(trigger.timeOfDay || '09:00').split(':').map(Number);
    const days = trigger.frequency === 'weekdays' ? '1-5' : trigger.frequency === 'weekly' ? (trigger.dayOfWeek ?? 1) : '*';
    return [minute, hour, '*', '*', days].join(' ');
}

function computeNextGoalRun(trigger, from = new Date(), timezone = 'Asia/Shanghai') {
    const now = from instanceof Date ? from.getTime() : Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(from)
        ? from.replace(' ', 'T') + '+08:00' : from);
    if (['file', 'database'].includes(trigger?.type)) return getBeijingTimestamp(new Date(now + 60000));
    if (trigger?.type !== 'timer') return null;
    if (trigger.frequency === 'interval') return getBeijingTimestamp(new Date(now + Number(trigger.intervalMinutes || 60) * 60000));
    // 以 UTC 字段保存目标当地的日历时间，避免宿主时区的夏令时干扰日历运算。
    const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    });
    function localCalendar(ms) {
        const parts = Object.fromEntries(formatter.formatToParts(ms).map(item => [item.type, Number(item.value)]));
        return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    }
    const expression = timerExpression(trigger);
    let cursor = new Date(localCalendar(now));
    // 夏令时跳过的时刻顺延到下一次匹配，回拨产生的重复时刻只选第一次。
    for (let attempt = 0; attempt <= 1440; attempt++) {
        const next = computeNextCronDate(expression, cursor, true);
        if (!next) break;
        const wall = next.getTime();
        const offsets = new Set([wall - DAY, wall, wall + DAY].map(ms => localCalendar(ms) - ms));
        const instants = [...offsets].map(offset => wall - offset).filter(ms => localCalendar(ms) === wall);
        if (instants.length && Math.min(...instants) > now) return getBeijingTimestamp(new Date(Math.min(...instants)));
        cursor = next;
    }
    throw Object.assign(new Error('无法计算下次运行时间，请检查目标周期和时区。'), { status: 400 });
}

module.exports = { computeNextGoalRun };
