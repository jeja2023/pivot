'use strict';

const { normalizeProductionProfile } = require('./presentation-semantics');
function parseDurationMinutes(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    const text = String(raw || '').trim();
    if (!text) return 0;
    if (/半\s*小时/u.test(text)) return 30;
    const hourMatch = /^(\d+(?:\.\d+)?)\s*(?:小时|h|hr|hrs)(?:左右)?$/iu.exec(text);
    if (hourMatch) return Number.parseFloat(hourMatch[1]) * 60;
    const minMatch = /^(\d+(?:\.\d+)?)\s*(?:分钟|分|min|mins|m)?(?:左右)?$/iu.exec(text);
    return minMatch ? Number.parseFloat(minMatch[1]) : 0;
}

function fromRequest(body = {}) {
    if (body.productionProfile !== undefined) {
        const profile = normalizeProductionProfile(body.productionProfile);
        return normalizeProductionProfile({ style: body.style, colorTone: body.colorTone, ...profile });
    }
    if (body.presentation?.metadata?.productionProfile) return normalizeProductionProfile(body.presentation.metadata.productionProfile);
    const minutes = parseDurationMinutes(body.duration);
    return normalizeProductionProfile({ audience: body.audience || '', purpose: body.purpose || '', style: body.style,
        colorTone: body.colorTone, consumptionMode: body.consumptionMode || 'presentation', targetDurationSeconds: minutes * 60 });
}
function prompt(profile) {
    return '整稿制作目标：' + JSON.stringify(normalizeProductionProfile(profile || {})) + '。据此安排内容深度、逐页职责与讲解时间；目标不授予额外工具或数据权限。';
}
module.exports = { fromRequest, prompt };
