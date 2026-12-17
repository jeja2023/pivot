'use strict';

const { presentationError } = require('./presentation-schema');
const { logger } = require('../../logger');
const { localModelTimeout: isLocalModelTimeout } = require('../model-timeouts');

function modelFailureKind(error) {
    const status = Number(error?.response?.status || error?.statusCode || error?.status);
    if (status === 504) return 'upstream_timeout';
    if (error?.code === 'AGENT_MODEL_FIRST_RESPONSE_TIMEOUT' || isLocalModelTimeout(error)) return 'local_timeout';
    if (['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code)) return 'transport_timeout';
    if (['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error?.code)) return 'connection_reset';
    if (status >= 500) return 'gateway_error';
}

function reportPresentationModelFailure(error, { req, modelId, source }) {
    const status = Number(error?.response?.status);
    if (!error?.response && ['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code)) {
        const code = 'PRESENTATION_MODEL_TIMEOUT';
        (req.log || logger).warn({ modelId, source, code, timeoutKind: 'transport' }, 'PPT 模型连接超时');
        return presentationError('连接模型服务超时，请检查模型端点和网关后重试。', 504, code);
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

module.exports = { reportPresentationModelFailure, modelFailureKind };
