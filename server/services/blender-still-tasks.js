'use strict';

const store = require('../repositories/blender-still');
const { approvalInputHash } = require('./agent-approval-grants');
const { validateStill } = require('../../client/common/sandbox-model-policy');
const { stages, failures, matchesReceipt } = require('./blender-still');

function denied(message, code = 'LOCAL_CONNECTOR_RUN_STOPPED') {
    throw Object.assign(new Error(message), { code, status: 409, expose: true, blenderMessage: message });
}

function modelOf({ activationId: _activation, adapterVersion: _adapter, booleanVersion: _boolean,
    sessionOwner: _owner, runId: _run, still: _still, ...parameters }) {
    return parameters;
}

function assertCurrent(run, task, saved, grant) {
    const bridge = run?.metadata?.chatBridge;
    const scene = bridge?.modelingScene;
    const format = task.tool_name === 'blender.create' ? 'blend' : saved.still.format;
    if (!require('./modeling-3d').stillEnabled() || !require('./chat-route-config').getChatExecutionPolicy().agentExecutionEnabled
        || !require('./chat-blender').isBlenderChat(bridge) || !scene?.still || scene.deviceId !== task.device_id
        || !bridge.blenderOutputs.includes(format) || !['running', 'executing'].includes(run.status)
        || run.metadata.taskContract?.revision !== 1 || run.metadata.blenderRecipe?.activationId !== saved.activationId
        || approvalInputHash(scene.still) !== approvalInputHash(saved.still)
        || approvalInputHash(scene.parameters) !== approvalInputHash(modelOf(saved))) {
        denied('静帧任务、设备或授权已变化，请核对本机结果。');
    }
    if (grant) validateStill(saved.still, grant.renderCaps);
}

async function enqueue(row, saved, user) {
    await require('./modeling-3d').assertEnabled();
    const run = await require('../repositories/agent-runs').getRunForUser(row.runId, user.id);
    assertCurrent(run, { tool_name: row.toolName, device_id: row.deviceId }, saved);
    const state = await store.enqueue(row);
    if (state === 'duplicate') denied(failures.LOCAL_CONNECTOR_EXECUTION_UNCERTAIN, 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN');
    if (state === 'busy') denied(failures.BLENDER_BUSY, 'BLENDER_BUSY');
}

async function renew(task, tokenHash, stage) {
    if (!stages.includes(stage) || await store.renew(task, tokenHash, stage, stages.indexOf(stage)) !== 1) {
        denied('本机静帧心跳无效或租约已结束，请核对本机结果。');
    }
}

function receipt(task, saved, result) {
    const format = task.tool_name === 'blender.create' ? 'blend' : saved.still.format;
    if (task.result_json?.stage !== 'saving' || !matchesReceipt(result, format, modelOf(saved), saved.still)) {
        denied(failures.LOCAL_CONNECTOR_EXECUTION_UNCERTAIN, 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN');
    }
    const { objectCount, modelParameterDigest, renderParameterDigest, contentDigest } = result;
    const { fileName, bytes, digest, retained, location } = result.output;
    return { format, objectCount, modelParameterDigest, renderParameterDigest, contentDigest, output: { fileName, bytes, digest, retained, location } };
}

async function sanitizeStillFailure(taskId, tenantId, userId, error) {
    const task = await store.findStill(taskId, tenantId, userId);
    if (!task) return error;
    const code = task.stage === 'saving' ? 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN'
        : typeof error?.code === 'string' && Object.hasOwn(failures, error.code) ? error.code : 'BLENDER_FAILED';
    return { code, message: failures[code] };
}

const labels = {
    queued: '等待本机领取', confirm: '请在本机确认参数', preparing: '正在启动本机 Blender', modeling: '正在构建场景',
    rendering: '正在渲染', encoding: '正在写入临时文件', checking: '正在检查文件和摘要',
    awaiting_save: '结果待保存，请在本机选择目录', saving: '正在保存到本机', verifying: '已保存，正在核验本机回执'
};
async function progress(userId, tenantId, runId, status) {
    const task = await store.latest(userId, tenantId, runId);
    if (!task) return null;
    const active = ['pending', 'claimed'].includes(task.state);
    const stopped = ['cancelled', 'stopped', 'error', 'failed', 'needs_input'].includes(status);
    let stage = task.state === 'pending' ? 'queued' : task.stage || 'confirm';
    let message;
    if (task.state === 'completed' && task.tool_name === 'blender.render' && status === 'cancelled') {
        stage = 'cancelled';
        message = '静帧已保存到本机，后续操作已取消。';
    } else if (task.state === 'completed') {
        stage = status === 'completed' ? 'completed' : stopped ? 'uncertain' : 'verifying';
    } else if (!active || task.timed_out || stopped) {
        if (stage === 'saving' || task.failure_code === 'LOCAL_CONNECTOR_EXECUTION_UNCERTAIN') stage = 'uncertain';
        else if (status === 'cancelled' || task.failure_code === 'BLENDER_CANCELLED') stage = 'cancelled';
        else {
            stage = 'failed';
            message = failures[task.failure_code] || (task.timed_out ? '本机任务已超时，请检查设备连接。' : '本机操作已中断，请核对授权和任务状态。');
        }
    }
    if (stage === 'uncertain') message = failures.LOCAL_CONNECTOR_EXECUTION_UNCERTAIN;
    if (stage === 'cancelled') message ||= failures.BLENDER_CANCELLED;
    if (stage === 'completed') message = '本机文件已保存并核验。';
    return { stage, message: message || labels[stage], heartbeat: task.updated_at,
        format: task.tool_name === 'blender.create' ? 'blend' : 'still' };
}

module.exports = { enqueue, renew, assertCurrent, receipt, sanitizeStillFailure, progress };
