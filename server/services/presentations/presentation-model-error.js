'use strict';

const { presentationError } = require('./presentation-schema');
const { logger } = require('../../logger');

function reportPresentationModelFailure(error, { req, modelId, source, timeoutMs }) {
    const status = Number(error?.response?.status);
    if (!error?.response && ['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code)) {
        const localTimeout = !error.syscall && /^timeout of \d+ms exceeded$/i.test(error.message);
        const code = 'PRESENTATION_MODEL_TIMEOUT';
        const message = localTimeout
            ? `所选模型未在 ${Math.ceil(timeoutMs / 1000)} 秒内返回结果。`
            : '连接所选模型服务超时。';
        (req.log || logger).warn({ modelId, source, code, timeoutMs, timeoutKind: localTimeout ? 'local' : 'transport' }, 'PPT 模型请求超时');
        return presentationError(`${message}请减少单次生成内容后重试，或在 PPT 工作台切换可用模型。`, 504, code);
    }
    if (status === 500) {
        const code = 'PRESENTATION_MODEL_UPSTREAM_ERROR';
        (req.log || logger).warn({ modelId, source, upstreamStatus: status, code }, 'PPT 上游模型请求失败');
        return presentationError('所选模型服务返回内部错误（HTTP 500）。请核对模型服务状态后重试，或在 PPT 工作台切换可用模型。', 502, code);
    }
    if (![502, 503, 504].includes(status)) return error;

    const timeout = status === 504;
    const code = timeout ? 'PRESENTATION_MODEL_GATEWAY_TIMEOUT' : 'PRESENTATION_MODEL_GATEWAY_UNAVAILABLE';
    const message = timeout ? '所选模型的上游网关响应超时' : '所选模型或上游网关暂不可用';
    (req.log || logger).warn({ modelId, source, upstreamStatus: status, code }, 'PPT 上游模型请求失败');
    return presentationError(`${message}（HTTP ${status}）。请稍后重试，或在 PPT 工作台切换可用模型。`, status, code);
}

module.exports = { reportPresentationModelFailure };
