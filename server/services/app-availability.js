const { query } = require('../db/client');
const { isSuperAdmin } = require('../permissions');
const { getAppSettingValue, setAppSettingAsync } = require('./app-settings');

const APPS = Object.freeze({
    mindmaps: { name: '思维导图', hint: '梳理大纲、方案与结构化脑图', pinnable: true },
    presentations: { name: 'PPT 制作', hint: '制作与编辑演示文稿', pinnable: true, defaultPin: 1 },
    'official-writing': { name: '公文写作', hint: '起草、润色与规范排版', pinnable: true, defaultPin: 2 },
    'data-analysis': { name: '数据分析', hint: '导入数据、透视和图表', pinnable: true, defaultPin: 3 },
    'data-modeling': { name: '数据建模', hint: '整理数据并定义维度与指标', pinnable: true },
    regulations: { name: '法规查询', hint: '检索法规条文和制度', pinnable: true },
    ocr: { name: '文字识别', hint: '提取图片与扫描件文字', pinnable: true, defaultPin: 4 },
    'pdf-tools': { name: 'PDF 工具', hint: '拆合、重排与提取', pinnable: true, defaultPin: 5 },
    transcription: { name: '音视频转写', hint: '转写录音和视频中的语音', pinnable: true }
});
const settingKey = id => `app_enabled:${id}`;
const defaultAppPins = Object.entries(APPS).filter(([, app]) => app.defaultPin).sort((a, b) => a[1].defaultPin - b[1].defaultPin).map(([id]) => id);
const isPinnableApp = id => Object.hasOwn(APPS, id) && APPS[id].pinnable;

async function getAppAvailability(db = null) {
    const ids = Object.keys(APPS);
    if (!db) {
        // 默认优先复用 app-settings 内存缓存，避免首页与高频接口反复直查 app_settings 表。
        const hasCachedAny = ids.some(id => getAppSettingValue(settingKey(id)) !== undefined);
        if (hasCachedAny) {
            return ids.map(id => {
                const value = getAppSettingValue(settingKey(id));
                return { id, ...APPS[id], enabled: value === undefined || value === 'true' };
            });
        }
    }
    const executor = db || { query };
    const rows = await executor.query(`SELECT key, value FROM app_settings WHERE key IN (${ids.map(() => '?').join(', ')})`, ids.map(settingKey));
    const settings = new Map(rows.map(row => [row.key, row.value]));
    // 旧安装没有开关记录时保留原有入口；已写入的异常值不放开应用。
    return ids.map(id => ({ id, ...APPS[id], enabled: !settings.has(settingKey(id)) || settings.get(settingKey(id)) === 'true' }));
}

async function getAppCatalog(user) {
    const canManage = isSuperAdmin(user);
    const apps = await getAppAvailability();
    return { canManage, apps: canManage ? apps : apps.filter(app => app.enabled) };
}

async function updateAppAvailability(user, id, enabled) {
    if (!isSuperAdmin(user)) throw Object.assign(new Error('仅系统 admin 账号可以开启或关闭应用。'), { status: 403, code: 'APP_MANAGEMENT_FORBIDDEN' });
    if (!Object.hasOwn(APPS, id)) throw Object.assign(new Error('应用不存在，请刷新应用中心后重试。'), { status: 404, code: 'APP_NOT_FOUND' });
    if (typeof enabled !== 'boolean') throw Object.assign(new Error('开启状态必须为布尔值，请重新操作。'), { status: 400, code: 'INVALID_APP_ENABLED' });
    await setAppSettingAsync(settingKey(id), String(enabled), { updatedBy: user.id });
    return { id, ...APPS[id], enabled };
}

module.exports = { defaultAppPins, getAppAvailability, getAppCatalog, isPinnableApp, updateAppAvailability };
