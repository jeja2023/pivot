'use strict';

/**
 * 演示文稿统一模板目录（纯 Node.js，零 PPT-Master 容器依赖）。
 */
const { isAdmin } = require('../../permissions');

const LEGACY_RUNTIME_FALLBACK = Object.freeze({
    'master-style-consulting-decision': 'executive-clean',
    'master-style-government-formal': 'institutional-report',
    'master-style-training-explain': 'learning-studio'
});

function runtimeTemplate(id) {
    const mapped = LEGACY_RUNTIME_FALLBACK[String(id || '')];
    if (!mapped) return null;
    const builtIn = require('./presentation-templates').getBuiltInTemplate(mapped);
    return builtIn ? { id: String(id), name: builtIn.name, version: String(builtIn.version || 1), kind: 'style', mappedId: mapped } : null;
}

function classify(template) {
    const legacy = ['business-blue', 'forest-green'].includes(template.id);
    const system = template.ownerType === 'system';
    return {
        ...template,
        catalogGroup: legacy ? 'theme' : system ? 'starter' : 'organization',
        sourceLabel: system ? '内置' : template.scope === 'private' ? '个人' : '单位',
        native: require('./presentation-outline-layout').templateCapabilities(template.definition),
        recommended: !legacy && system,
        legacyTheme: legacy,
        supportedEngines: ['structured']
    };
}

async function list(user) {
    const templates = await require('./presentation-service').listPresentationTemplates(user);
    return {
        engine: { enabled: false, mode: 'pure_node', message: '已启用内置原生演示文稿引擎，无需额外配置独立制作服务。' },
        canManageTemplates: isAdmin(user),
        defaultMode: 'free',
        templates: templates.map(classify)
    };
}

module.exports = { list, classify, runtimeTemplate };
