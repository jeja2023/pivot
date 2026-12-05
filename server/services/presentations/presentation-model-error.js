'use strict';

const { presentationError } = require('./presentation-schema');
const { logger } = require('../../logger');

function reportPresentationGatewayFailure(error, { req, modelId, source }) {
    const status = Number(error?.response?.status);
    if (![502, 503, 504].includes(status)) return error;

    const timeout = status === 504;
    const code = timeout ? 'PRESENTATION_MODEL_GATEWAY_TIMEOUT' : 'PRESENTATION_MODEL_GATEWAY_UNAVAILABLE';
    const message = timeout ? '所选模型的上游网关响应超时' : '所选模型或上游网关暂不可用';
    (req.log || logger).warn({ modelId, source, upstreamStatus: status, code }, 'PPT 上游模型请求失败');
    return presentationError(`${message}（HTTP ${status}）。请稍后重试，或在 PPT 工作台切换可用模型。`, status, code);
}

module.exports = { reportPresentationGatewayFailure };
