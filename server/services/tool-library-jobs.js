'use strict';

const { randomUUID } = require('node:crypto');
const { queryOne, execute } = require('../db/client');
const { getRequestContext, runWithRequestContext } = require('./request-context');
const { describeToolForUser } = require('./tool-discovery');
const { defaultToolPolicyEngine } = require('./tool-policy-engine');
const { executeCatalogTool } = require('./tool-executor');
const tasks = require('./tool-tasks');

const DISPATCH_KIND = 'tool_library';
const LEASE_SECONDS = 45;
const LEASE_RENEW_MS = 10_000;

function assertBackgroundTool(evaluation) {
    const externalRead = evaluation.tool.serverType !== 'external' || evaluation.toolItem?.annotations?.readOnlyHint === true;
    if (!externalRead || evaluation.tool.side_effect || !evaluation.tool.idempotent || evaluation.tool.approval_required) {
        throw Object.assign(new Error('后台执行仅支持允许自动执行的只读幂等工具。'), { status: 400, code: 'TOOL_TASK_IDEMPOTENCY_REQUIRED' });
    }
}

async function enqueueLibraryTool(user, described, request, evaluation) {
    assertBackgroundTool(evaluation);
    return await tasks.create({
        user, toolName: described.name, releaseId: evaluation.release?.id || null, dispatchKind: DISPATCH_KIND,
        inputRequest: {
            toolRef: described.toolRef,
            input: evaluation.input,
            connectionAccountId: evaluation.connection?.id || null,
            stepId: request.options.stepId,
            helperBrowserKey: getRequestContext().helperBrowserKey || ''
        }
    });
}

async function claim(lease) {
    return await queryOne(`
        WITH next_job AS (
            SELECT id FROM tool_tasks WHERE dispatch_kind = ? AND status = 'working' AND expires_at > NOW()
                AND COALESCE((result_json->>'_leaseUntil')::numeric, 0) <= extract(epoch from NOW())
            ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE tool_tasks t SET result_json = jsonb_build_object('_lease', ?::text,
            '_leaseUntil', extract(epoch from NOW()) + ?::int), updated_at = NOW()
        FROM next_job WHERE t.id = next_job.id RETURNING t.*
    `, [DISPATCH_KIND, lease, LEASE_SECONDS]);
}

async function renew(id, lease) {
    return await execute(`UPDATE tool_tasks SET result_json = result_json || jsonb_build_object(
        '_leaseUntil', extract(epoch from NOW()) + ?::int), updated_at = NOW()
        WHERE id = ? AND dispatch_kind = ? AND status = 'working' AND expires_at > NOW()
            AND result_json->>'_lease' = ? AND (result_json->>'_leaseUntil')::numeric > extract(epoch from NOW())`,
    [LEASE_SECONDS, id, DISPATCH_KIND, lease]);
}

async function runClaimedTool(job, lease, user, signal) {
    const input = job.input_request;
    await describeToolForUser(user, input.toolRef);
    const detailed = await defaultToolPolicyEngine.invokeDetailed({
        actor: user, toolName: job.tool_name, input: input.input, source: 'mcp_manual', options: {
            entrypoint: 'tool_library_task', releaseId: job.release_id, connectionAccountId: input.connectionAccountId,
            stepId: input.stepId, signal
        }
    }, async evaluation => {
        signal.throwIfAborted();
        assertBackgroundTool(evaluation);
        if (!await renew(job.id, lease)) throw Object.assign(new Error('工具任务运行租约已失效。'), { code: 'TOOL_TASK_LEASE_LOST', retryable: false });
        return executeCatalogTool(job.tool_name, evaluation.input, user, evaluation,
            { entrypoint: 'tool_library_task', source: 'mcp_manual', signal, stepId: input.stepId });
    });
    signal.throwIfAborted();
    await tasks.complete(job.id, user, detailed.output, { expectedLease: lease, invocationEventId: detailed.invocationEventId });
}

async function processLibraryToolJob() {
    const lease = randomUUID();
    const job = await claim(lease);
    if (!job) return;
    const controller = tasks.beginExecution(job.id);
    let finished = false;
    let timer;
    const heartbeat = async () => {
        try {
            if (!await renew(job.id, lease)) controller.abort();
        } catch (error) {
            controller.abort(error);
        }
        if (!finished && !controller.signal.aborted) timer = setTimeout(heartbeat, LEASE_RENEW_MS).unref();
    };
    timer = setTimeout(heartbeat, LEASE_RENEW_MS).unref();
    try {
        const user = await queryOne(`SELECT id, username, nickname, role, unit FROM users
            WHERE id = ? AND deleted_at IS NULL AND COALESCE(status, 'active') <> 'disabled'`, [job.user_id]);
        if (!user) throw Object.assign(new Error('任务账户已不可用。'), { status: 403, code: 'TOOL_ACTOR_REQUIRED' });
        await runWithRequestContext({ userId: user.id, helperBrowserKey: job.input_request.helperBrowserKey },
            () => runClaimedTool(job, lease, user, controller.signal));
    } catch (error) {
        if (!controller.signal.aborted) await tasks.complete(job.id, { id: job.user_id }, {}, {
            expectedLease: lease, failed: true, errorCode: error.code || 'TOOL_TASK_FAILED',
            errorMessage: error.status < 500 ? error.message : '工具任务未能完成，请查看运行记录。'
        });
    } finally {
        finished = true;
        clearTimeout(timer);
        tasks.endExecution(job.id, controller);
    }
}

module.exports = { enqueueLibraryTool, processLibraryToolJob };
