'use strict';

const { transaction } = require('../db/client');
const { getBeijingTimestamp } = require('../time');

// 按固定键序写入，首次插入也要等待并发事务提交后再判断原值。
async function saveSettings(entries, userId, audit, personal = false) {
    if (!entries.length) return [];
    const now = getBeijingTimestamp();
    return transaction(async trx => {
        const saved = [];
        for (const entry of [...entries].sort((a, b) => a.key.localeCompare(b.key))) {
            const { key } = entry;
            const value = String(entry.value);
            const params = [key, value, now, userId];
            const remove = personal && !value;
            const inserted = !remove && (personal
                ? await trx.execute('INSERT INTO user_settings(key,value,updated_at,user_id) VALUES (?,?,?,?) ON CONFLICT (user_id,key) DO NOTHING', params)
                : await trx.execute('INSERT INTO app_settings(key,value,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT (key) DO NOTHING', params));
            let previous;
            if (!inserted) {
                const row = personal
                    ? await trx.queryOne('SELECT value FROM user_settings WHERE key=? AND user_id=? FOR UPDATE', [key, userId])
                    : await trx.queryOne('SELECT value FROM app_settings WHERE key=? FOR UPDATE', [key]);
                if (!row && remove) continue;
                if (!row) throw new Error('配置已被并发修改，请刷新后重试。');
                previous = row.value;
                if (previous === value && !remove) continue;
                if (remove) await trx.execute('DELETE FROM user_settings WHERE key=? AND user_id=?', [key, userId]);
                else if (personal) await trx.execute('UPDATE user_settings SET value=?,updated_at=? WHERE key=? AND user_id=?', [value, now, key, userId]);
                else await trx.execute('UPDATE app_settings SET value=?,updated_at=?,updated_by=? WHERE key=?', [value, now, userId, key]);
            }
            saved.push({ ...entry, previous, value, updated_at: now, updated_by: userId });
        }
        if (saved.length && audit) await audit(trx, saved);
        return saved;
    });
}

module.exports = { saveSettings };
