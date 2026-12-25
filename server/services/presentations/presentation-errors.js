'use strict';

/**
 * 演示文稿统一错误构造器。
 * 集中提供与既有 presentationError 及历史 master/runtime.error 兼容的错误形状，
 * 避免 native/、outline/、legacy/ 等子模块继续反向依赖 master/runtime。
 */
function presentationError(message, status = 400, code = 'PRESENTATION_INVALID') {
    const error = new Error(message);
    error.status = status;
    error.statusCode = status;
    error.code = code;
    error.expose = true;
    return error;
}

/** 兼容旧 (message, code, status) 参数顺序的错误构造器。 */
function pptError(message, code = 'PPT_MASTER_INVALID', status = 400) {
    return presentationError(message, status, code);
}

module.exports = { presentationError, pptError };
