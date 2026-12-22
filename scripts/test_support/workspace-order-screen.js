'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// 仅用本机创建的订单页面比较渲染结果，普通无浏览器回归仍可测试材料隔离。
async function orderImage(labels) {
    const browser = await require('playwright').chromium.launch();
    try {
        const page = await browser.newPage({ viewport: { width: 390, height: 240 } });
        await page.setContent('<style>body{font:16px sans-serif;padding:12px}p{display:flex;justify-content:space-between;padding:8px;background:#eff7fb}</style><main></main>');
        await page.evaluate(items => items.forEach((text, i) => {
            const { document } = globalThis;
            const row = document.createElement('p'), badge = document.createElement('span');
            row.textContent = '订单 ' + (1001 + i);
            badge.textContent = text;
            row.append(badge);
            document.querySelector('main').append(row);
        }), labels);
        assert.equal(await page.locator('p').count(), 3);
        assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth), 390);
        return await page.screenshot();
    } finally { await browser.close(); }
}

async function attachOrderScreen(userId, sessionId, labels) {
    const { resolveUploadUrlPath } = require('../../server/security');
    const { queryOne } = require('../../server/db/client');
    const relative = 'uploads/' + userId + '/' + sessionId + '/' + crypto.randomUUID() + '-orders.png';
    const file = resolveUploadUrlPath('/' + relative);
    const bytes = await orderImage(labels);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: 'wx' });
    const row = await queryOne('INSERT INTO attachments (user_id,session_id,file_name,file_path,file_type,file_size) VALUES(?,?,?,?,?,?) RETURNING id',
        [userId, sessionId, 'orders.png', relative, 'image/png', bytes.length]);
    return { id: Number(row.id), digest: crypto.createHash('sha256').update(bytes).digest('hex') };
}

module.exports = { orderImage, attachOrderScreen };
