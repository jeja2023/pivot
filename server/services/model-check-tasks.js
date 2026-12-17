'use strict';

const tasks = require('./tool-tasks');
const { logger } = require('../logger');
const pending = new Set();

// 多次推理的校验先交还任务编号。任务表只保存状态，实际结果继续从原业务接口按当前权限读取。
async function startModelCheck(user, toolName, target, operation, store = tasks) {
    const key = JSON.stringify([user.id, toolName, target]);
    if (pending.has(key)) throw Object.assign(new Error('该项检查仍在执行，请稍后刷新结果。'), { status: 409, code: 'MODEL_CHECK_BUSY' });
    pending.add(key);
    const ttlMs = 2 * 60 * 60 * 1000;
    let task;
    try {
        task = await store.create({ user, toolName, pollAfterMs: 1500, ttlMs });
    } catch (error) {
        pending.delete(key);
        throw error;
    }
    const controller = store.beginExecution(task.id);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ttlMs)]);
    const ensureCurrent = async () => {
        signal.throwIfAborted();
        const current = await store.getForUser(task.id, user);
        if (current?.status !== 'working') throw new Error('检查已结束。');
        signal.throwIfAborted();
    };
    setImmediate(async () => {
        try {
            await ensureCurrent();
            const result = await operation({ signal, ensureCurrent });
            await ensureCurrent();
            await store.complete(task.id, user, { failedCount: Number(result?.failedCount) || 0 });
        } catch (error) {
            try {
                await store.complete(task.id, user, {}, { failed: true, errorCode: 'MODEL_CHECK_FAILED',
                    errorMessage: '后台检查未完成，请刷新核对已保存的结果后重试。' });
            } catch (failure) {
                logger.error({ taskId: task.id, code: failure.code }, '模型检查状态保存失败，请核对任务记录');
            }
            logger.warn({ taskId: task.id, code: error.code }, '后台模型检查未完成');
        } finally {
            store.endExecution(task.id, controller);
            pending.delete(key);
        }
    });
    return task;
}

module.exports = { startModelCheck };
