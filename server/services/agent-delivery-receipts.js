'use strict';

const store = require('../repositories/agent-delivery-receipts');
const { getTaskTransactionForUser, updateTaskEffect, commitTaskTransaction } = require('./agent-task-transactions');
const { transaction } = require('../db/client');
const { assertDeliveryCurrent } = require('./agent-verification-recovery');

async function assertNotificationCurrent(delivery, user, binding) {
    const interaction = typeof delivery.interaction === 'string' ? JSON.parse(delivery.interaction) : delivery.interaction;
    if (!interaction?.taskEffectId) return;
    const run = await store.deliveryRun(interaction.taskEffectId, user.id);
    const request = run?.notification_request;
    const content = String(request?.input?.body ?? request?.input?.message ?? '').trim();
    if (!request || request.bindingId !== delivery.binding_id || request.bindingVersion !== interaction.bindingVersion ||
        content !== delivery.body || String(request.input?.subject || request.input?.title || '').slice(0, 255) !== delivery.subject ||
        !binding?.unchanged || binding.version !== interaction.bindingVersion ||
        delivery.idempotency_key !== 'effect:' + interaction.taskEffectId) {
        throw Object.assign(new Error('通知目标或授权已变化，请核对原操作。'), { code: 'AGENT_APPROVAL_STALE' });
    }
    await assertDeliveryCurrent(run, user);
}

// 同步写入与异步通知共用最后一步。任务已经核验，且只有最后一个外部回执能推进事务。
async function recordDeliveryReceipt(run, user, transactionId, effectId, result, evidence, executor) {
    await assertDeliveryCurrent(run, user, executor);
    await updateTaskEffect(effectId, user, 'committed', { executor, requireRunAwaitingCommit: true, result });
    const current = await getTaskTransactionForUser(transactionId, user, executor, { forUpdate: true });
    if (current.effects.every(item => item.commitMode === 'preview' ? item.status === 'staged' : item.status === 'committed')) {
        return commitTaskTransaction(current.id, user, evidence, { executor, requireRunAwaitingCommit: true });
    }
    return current;
}

// 这是只读回执核对和本地状态推进，不调用投递器。后续尚未提交的动作仍需用户单独决定。
async function reconcileNotificationReceipts({ getRunUser, publishAgentRunEvent, logger }) {
    for (const row of await store.pendingReceipts()) {
        try {
            const user = await getRunUser(row.id);
            if (!user || String(user.id) !== String(row.user_id)) continue;
            if (row.status === 'delivered') {
                const run = await store.deliveryRun(row.effect_id, user.id);
                if (!run) continue;
                await assertDeliveryCurrent(run, user);
                // 回执和最后一个操作必须一起提交，避免进程在两次写入中间退出后永远卡在等待提交。
                await transaction(async executor => {
                    const locked = await store.deliveryRun(row.effect_id, user.id, executor);
                    if (!locked) return;
                    await recordDeliveryReceipt(locked, user, row.transaction_id, row.effect_id,
                        { deliveryId: row.delivery_id, deliveredAt: row.delivered_at },
                        { kind: 'channel_receipt', deliveryId: row.delivery_id }, executor);
                });
            } else {
                await updateTaskEffect(row.effect_id, user, 'failed', { errorInfo: {
                    phase: 'commit', code: row.delivery_id ? 'CHANNEL_RECEIPT_UNKNOWN' : 'EXTERNAL_RECEIPT_UNKNOWN', deliveryId: row.delivery_id, outcomeUncertain: true
                } });
            }
            await publishAgentRunEvent?.(row.id, 'updated');
        } catch (error) {
            logger?.warn({ runId: row.id, code: error.code }, '通知回执尚未完成核对，请检查原任务。');
        }
    }
}

module.exports = { recordDeliveryReceipt, assertNotificationCurrent, reconcileNotificationReceipts };
