const http = require('./adapters/http');
const { OCR_MODES } = require('../constants');

const ADAPTERS = Object.freeze({
    http
});

const ENGINE_META = Object.freeze({
    http: {
        label: '外部 OCR 服务',
        description: '通过 HTTP 调用独立 OCR 项目提供的识别服务'
    }
});

function normalizeEngine(value) {
    const engine = String(value || process.env.DOCUMENT_PROCESSING_OCR_ENGINE || 'http').trim().toLowerCase();
    if (ADAPTERS[engine]) return engine;
    return 'http';
}

function engineLabel(engine) {
    return ENGINE_META[engine]?.label || '外部 OCR 服务';
}

function sanitizeOcrError(error, engine, options = {}) {
    const message = String(error?.message || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean)
        ?.slice(0, 500)
        || (error?.code ? `调用异常（${error.code}）` : 'OCR 识别失败');
    if (error?.response?.status === 429) {
        const label = options.ocrMode === OCR_MODES.VL ? '文档解析（VL）服务' : engineLabel(engine);
        return Object.assign(new Error(`${label}繁忙，请稍后重试。`), { code: 'OCR_SERVICE_BUSY', httpStatus: 429 });
    }
    if (options.ocrMode === OCR_MODES.VL) {
        const safe = new Error(`文档解析（VL）服务识别失败：${message}。请检查 VL 服务是否已部署，并确认 OCR_VL_SERVICE_URL 配置正确。`);
        safe.code = error?.code || 'OCR_FAILED';
        if (error?.response?.status) safe.httpStatus = error.response.status;
        return safe;
    }
    const safe = new Error(`${engineLabel(engine)}识别失败：${message}。请检查外部 OCR 服务是否已部署，并确认 OCR_SERVICE_URL 配置正确。`);
    safe.code = error?.code || 'OCR_FAILED';
    if (error?.response?.status) safe.httpStatus = error.response.status;
    return safe;
}

async function recognizePage(imagePath, options = {}) {
    const engine = normalizeEngine(options.engine);
    const adapter = ADAPTERS[engine];
    try {
        return await adapter.recognizePage(imagePath, { ...options, engine });
    } catch (error) {
        throw sanitizeOcrError(error, engine, options);
    }
}

async function getOcrEngineStatus(options = {}) {
    const defaultEngine = normalizeEngine();
    const entries = await Promise.all(Object.entries(ADAPTERS).map(async ([engine, adapter]) => {
        const meta = ENGINE_META[engine] || {};
        try {
            return [engine, {
                engine,
                default: engine === defaultEngine,
                ...meta,
                ...await adapter.checkAvailability(options)
            }];
        } catch (error) {
            return [engine, {
                engine,
                default: engine === defaultEngine,
                ...meta,
                available: false,
                error: error.message
            }];
        }
    }));
    return Object.fromEntries(entries);
}

function getOcrVlStatus(options = {}) {
    return http.checkAvailability({ ...options, ocrMode: OCR_MODES.VL });
}

async function getOcrCapabilities({ includeServiceUrl = false } = {}) {
    const [engines, vl] = await Promise.all([
        getOcrEngineStatus(),
        getOcrVlStatus()
    ]);
    const active = engines[normalizeEngine()] || {};
    const response = {
        protocolVersion: '1',
        modes: { [OCR_MODES.VL]: { configured: vl.configured === true, available: vl.available === true } },
        input: {
            formats: ['pdf', 'ofd', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'],
            languages: ['ch', 'en', 'mixed'],
            maxImageBytes: http.getMaxImageBytes()
        },
        output: {
            text: true,
            blocks: true,
            boundingBoxes: true,
            confidence: 'optional',
            tables: false,
            formulas: false,
            regions: false
        },
        engine: {
            id: active.engine || 'http',
            label: active.label || engineLabel(active.engine),
            available: Boolean(active.available),
            remoteEngine: active.remoteEngine || '',
            status: active.status || (active.available ? 'ok' : 'unavailable')
        }
    };
    if (includeServiceUrl) response.engine.serviceUrl = active.serviceUrl || http.getServiceUrl();
    return response;
}

module.exports = {
    getOcrEngineStatus,
    getOcrVlStatus,
    getOcrCapabilities,
    normalizeEngine,
    recognizePage
};
