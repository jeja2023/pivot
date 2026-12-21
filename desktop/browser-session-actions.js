'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { assertWritableBrowserField, snapshotBrowserPage, waitForBrowserTarget } = require('../server/services/agent-browser');
const { matchesUploadedMagic } = require('../server/services/file-magic');
const MAX_SCREENSHOT_BYTES = 1024 * 1024;
const { deliverLocalOutput } = require('./local-output');

async function requireOrdinaryPage(page) {
    // 只在浏览器内判断是否需要本人接管，不能取回敏感控件的值。
    for (const frame of page.frames()) {
        const sensitive = await frame.locator('input:visible, textarea:visible, [role=textbox]:visible, [contenteditable=true]:visible, iframe:visible')
            .evaluateAll(elements => elements.some(el => {
                const hint = [el.id, el.getAttribute('name'), el.getAttribute('placeholder'), el.getAttribute('aria-label'),
                    el.getAttribute('title'), el.labels?.[0]?.innerText, el.getAttribute('autocomplete')].join(' ');
                return el.type === 'password' || /password|passwd|passcode|captcha|one-time-code|verification.?code|auth.?code|security.?code|验证码|口令|密码|一次性|动态码|安全码|短信码|校验码|密钥|(?:^|[^a-z])(?:cc-[a-z]|(?:otp|totp|mfa|2fa|cvv|cvc)(?:$|[^a-z]))|^otp/i.test(hint);
            }));
        if (sensitive) {
            throw Object.assign(new Error('请在本机接管登录或验证码，离开验证页面后再继续。'), { code: 'LOCAL_BROWSER_TAKEOVER_REQUIRED' });
        }
    }
}

async function uniqueElement(page, spec) {
    const locator = spec.selector ? page.locator(spec.selector)
        : spec.role ? page.getByRole(spec.role, { name: spec.name, exact: spec.exact === true })
            : page.getByText(spec.text, { exact: spec.exact === true });
    if (await locator.count() !== 1 || !await locator.isVisible()) throw new Error('目标不可见或不唯一，请重新检查网页。');
    return locator.elementHandle({ timeout: 3000 });
}

async function targetDetails(handle, action, value) {
    const info = await handle.evaluate((el, selected) => {
        const link = el.closest('a[href]');
        const form = el.form || el.closest('form');
        const option = el.tagName === 'SELECT' ? Array.from(el.options).filter(item => item.value === selected) : [];
        const label = el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.name || el.id || el.tagName;
        return {
            tag: el.tagName, type: el.getAttribute('type'), disabled: el.matches(':disabled,[aria-disabled=true]'),
            label: String(label).slice(0, 240), option: option.length === 1 && !option[0].disabled ? option[0].label : null,
            href: link?.href, destination: el.hasAttribute('formaction') ? el.formAction : form?.action,
            method: el.getAttribute('formmethod') || form?.method, target: link?.target || form?.target,
            name: el.name, id: el.id, role: el.getAttribute('role')
        };
    }, value);
    if (info.disabled || info.tag === 'IFRAME' || ['password', 'file', 'hidden'].includes(String(info.type).toLowerCase())) {
        throw new Error('此元素不可用或需要本人操作。');
    }
    if (action === 'fill' || action === 'press' && ['INPUT', 'TEXTAREA'].includes(info.tag) && !['button', 'submit'].includes(info.type)) {
        await assertWritableBrowserField(handle);
    }
    if (action === 'select' && info.option === null) throw new Error('请选择唯一且可用的选项。');
    return info;
}

async function verifyTarget(page, original, action, task, before) {
    const current = await uniqueElement(page, task.target);
    try {
        if (!await original.evaluate((el, other) => el === other && el.isConnected, current)
            || JSON.stringify(before) !== JSON.stringify(await targetDetails(current, action, task.value))) {
            throw Object.assign(new Error('确认期间目标已变化，请重新检查页面。'), { code: 'LOCAL_BROWSER_TARGET_CHANGED' });
        }
    } finally { await current.dispose().catch(() => {}); }
}

async function readDownload(stream, ext, maxBytes) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error('下载文件超过限制。');
        chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    if (!data.length || !matchesUploadedMagic(data, ext, { allowUtf16Csv: ext === '.csv' })) throw new Error('下载内容与文件类型不符。');
    if (ext === '.json') JSON.parse(data.toString('utf8'));
    return data;
}

async function downloadFile({ session, page, handle, timeout, check, choose, onOutput }) {
    session.downloadPage = page;
    let download;
    try {
        const pending = page.waitForEvent('download', { timeout });
        [download] = await Promise.all([pending, handle.click({ timeout })]);
        session.downloadPage = null;
        const sourceUrl = new URL(download.url());
        if (sourceUrl.origin !== session.origin || !['http:', 'https:', 'blob:'].includes(sourceUrl.protocol)) {
            throw new Error('下载来源不属于当前站点。');
        }
        const ext = path.extname(download.suggestedFilename()).toLowerCase();
        if (!/^\.(pdf|csv|txt|json|xlsx|docx|pptx|png|jpg|jpeg)$/.test(ext)) {
            throw new Error('不支持此下载类型，请由用户在本机处理。');
        }
        const filename = '网页下载-' + crypto.randomBytes(4).toString('hex') + ext;
        const source = await download.createReadStream();
        try {
            const data = await readDownload(source, ext, session.maxBytes);
            return await deliverLocalOutput({ filename, source: data, choose, check, onOutput, maxBytes: session.maxBytes });
        } finally { source.destroy(); }
    } finally {
        session.downloadPage = null;
        await download?.delete().catch(() => {});
    }
}

async function pageAction({ session, page, action, task, confirm, check, choose, onOutput }) {
    const timeout = Math.min(task.timeoutMs, 30000);
    if (action === 'takeover') {
        await page.bringToFront();
        await confirm('请在独立窗口完成登录或验证码，结束后点击继续。期间暂停自动操作。', true);
        await requireOrdinaryPage(page);
        return { action: 'resumed', needsInspection: true };
    }
    await requireOrdinaryPage(page);
    if (action === 'wait') return waitForBrowserTarget(page, task.target, { timeoutMs: timeout, state: task.state });
    if (action === 'inspect' || action === 'screenshot') {
        const contentLabel = action === 'inspect' ? '正文及控件摘要' : '可见截图';
        await confirm('将回传当前页面的' + contentLabel + '，请确认没有敏感信息。');
        await requireOrdinaryPage(page);
        if (action === 'inspect') {
            const { controls } = await snapshotBrowserPage(page);
            const text = await page.locator('body').innerText({ timeout });
            await requireOrdinaryPage(page);
            return { controls, text: text.slice(0, 12000) };
        }
        const bytes = await page.screenshot({ type: 'png', timeout });
        await requireOrdinaryPage(page);
        if (bytes.length > MAX_SCREENSHOT_BYTES) throw new Error('截图超过 1 MB，未回传。');
        return { screenshot: { mimeType: 'image/png', sha256: crypto.createHash('sha256').update(bytes).digest('hex'), dataBase64: bytes.toString('base64') } };
    }
    const handle = await uniqueElement(page, task.target);
    try {
        await page.bringToFront();
        await handle.scrollIntoViewIfNeeded({ timeout });
        const before = await targetDetails(handle, action, task.value);
        const label = before.label;
        const destination = before.href || before.destination;
        let detail = '';
        if (destination) {
            const url = new URL(destination);
            if (url.origin !== session.origin) throw new Error('操作目标不属于本次站点。');
            detail = '\n目标 ' + url.origin + url.pathname.slice(0, 180);
        }
        if (before.option) detail += '\n选项 ' + before.option.slice(0, 180);
        const expected = task.expectedText && page.getByText(task.expectedText, { exact: true });
        if (expected) detail += '\n操作后核对新提示「' + task.expectedText + '」';
        const operation = { click: '点击', fill: '填写', select: '选择', press: '按键', download: '点击并下载' }[action];
        if (!operation) throw new Error('不支持该浏览器动作。');
        const rawValue = task.key || (task.value !== undefined ? JSON.stringify(task.value) : '');
        const value = rawValue.length > 400 ? `${rawValue.slice(0, 400)}…（共 ${rawValue.length} 字符）` : rawValue;
        await confirm(operation + '「' + label + '」' + detail + (value ? '\n' + value : '') + '\n可能提交数据或自动保存，请核对当前页面和目标。');
        await requireOrdinaryPage(page);
        await verifyTarget(page, handle, action, task, before);
        if (expected && await expected.count()) {
            throw Object.assign(new Error('操作前已存在相同提示，本次未执行。请先核对页面，避免重复提交。'), { code: 'LOCAL_BROWSER_EXPECTATION_PRESENT' });
        }
        if (action === 'download') return { download: await downloadFile({ session, page, handle, timeout, check, choose, onOutput }) };
        if (action === 'click') await handle.click({ timeout });
        if (action === 'fill') await handle.fill(task.value, { timeout });
        if (action === 'select') await handle.selectOption({ value: task.value }, { timeout });
        if (action === 'press') await handle.press(task.key, { timeout });
        if (expected) {
            try {
                await expected.waitFor({ state: 'visible', timeout });
                await requireOrdinaryPage(page);
                if (await expected.count() !== 1 || !await expected.isVisible()) throw new Error('提示不唯一。');
            } catch (_) {
                throw Object.assign(new Error('已执行操作，未确认预期提示。先检查页面及实际记录，不要重复提交。'), { code: 'LOCAL_BROWSER_RESULT_UNCERTAIN' });
            }
        }
        return { method: 'dom', evidence: expected ? 'new_visible_text' : 'action_only', ...(action === 'fill' ? { chars: task.value.length } : {}) };
    } finally { await handle.dispose().catch(() => {}); }
}

module.exports = { pageAction, readDownload, requireOrdinaryPage, MAX_SCREENSHOT_BYTES };
