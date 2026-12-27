'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const repository = require('../../../repositories/analysis-security-journal');
const files = require('./security-journal-files');
const { biError } = require('./errors');
const { connectionFailure } = require('../../database-poll');
const { calculateAgentRetryDelayMs } = require('../../agent-runtime/retry-policy');

let cached = null, running = null, reading = null;
let enforcedRuntime = false;

function enabled() { return enforcedRuntime || process.env.DATA_ANALYSIS_MODEL_ENABLED === 'true' || Boolean(process.env.DATA_ANALYSIS_SECURITY_JOURNAL_DIR); }

async function pendingIn(client) {
    if (!enabled()) enforcedRuntime = await repository.enforcement(client);
    if (!enabled()) return false;
    return repository.pendingIn(client);
}

function chainCacheKey(config, originId) {
    return `${config.root}:${originId}:${crypto.createHash('sha256').update(config.key).digest('hex')}`;
}

async function chainState(config, originId, force, minPosition = 0) {
    const key = chainCacheKey(config, originId);
    if (!force && cached?.key === key) {
        if (Date.now() - cached.verifiedAt > 90000) throw files.unavailable();
        const names = (await fs.readdir(cached.chain.directory)).sort();
        if (names.length === cached.chain.position && cached.chain.position >= minPosition
            && names.every((name, index) => name === cached.chain.names?.[index])) {
            if (cached.chain.position === 0) return cached.chain;
            const last = await fs.stat(path.join(cached.chain.directory, `${String(cached.chain.position).padStart(16, '0')}.entry`));
            if (cached.last && last.size === cached.last.size && last.mtimeMs === cached.last.mtimeMs) return cached.chain;
        }
    }
    if (!force && reading?.key === key) {
        const result = await reading.promise;
        if (result.position >= minPosition) return result;
    }
    // 并发非强制校验共享同一链读取，并优先增量校验新增尾部条目，避免持事务锁重扫全量历史。
    const loader = (async () => {
        if (!force && cached?.key === key && Date.now() - cached.verifiedAt <= 90000) {
            const extended = await files.readChainTail(config, originId, cached.chain, cached.last, { retainRecords: false });
            if (extended) {
                cached = { key, chain: extended, verifiedAt: cached.verifiedAt, last: extended.last };
                return extended;
            }
        }
        const chain = await files.readChain(config, originId, { retainRecords: false });
        cached = { key, chain, verifiedAt: Date.now(), last: chain.last };
        return chain;
    })();
    if (!force) {
        const current = { key, promise: loader };
        reading = current;
        try { return await loader; }
        finally { if (reading === current) reading = null; }
    }
    return loader;
}

function journalFailure(error, stage) {
    const failure = files.unavailable();
    failure.journalStage = stage;
    failure.databaseFailure = connectionFailure(error);
    return failure;
}

async function flushSecurityJournal({ force = false, allowRecovery = false, transactionId = '', full = false } = {}) {
    if (!enabled()) {
        try { enforcedRuntime = await repository.enforcement(); }
        catch (error) { throw journalFailure(error, 'enforcement'); }
    }
    if (!enabled()) return { disabled: true };
    if (running) { await running; if (!force) return flushSecurityJournal({ allowRecovery, transactionId, full }); }
    running = repository.withPump(async (client, state) => {
        if (!await repository.protections(client)) { await repository.close(client, 'security_capture_protection_missing'); throw files.unavailable(); }
        if (String(state.accepted_database_timeline) !== String(state.current_database_timeline) || Number(state.current_database_timeline) === 0 || state.accepted_database_system_identifier !== state.current_database_system_identifier) {
            if (state.mode !== 'recovery_required') await repository.close(client, 'database_physical_recovery_detected');
            if (!allowRecovery) throw files.unavailable();
        }
        const config = await files.configuration();
        // 在管道中独立于响应交付事务重新校验全部受保护历史；读取方核对其锚点并拒绝过期的完整性审计，
        // 而非同步扫描所有历史文件。

        const chain = await chainState(config, state.origin_id, force || Boolean(cached && Date.now() - cached.verifiedAt >= 60000));
        const checkpoint = Number(state.journal_position);
        if (checkpoint > chain.position || checkpoint > 0 && chain.entries[checkpoint - 1]?.hash !== state.journal_hash) {
            await repository.close(client, 'independent_journal_missing_or_changed'); throw files.unavailable();
        }
        // 缺失的已提交事件 ID 用于区分已恢复的旧业务数据库与独立追加和 SQL 确认之间的崩溃。

        for (let offset = force ? 0 : checkpoint; offset < chain.entries.length; offset += 500) {
            const ids = chain.entries.slice(offset, offset + 500).map(entry => entry.eventId || entry.record?.event_id);
            const known = await repository.records(client, ids);
            if (known.length !== ids.length) { await repository.close(client, 'database_behind_independent_security_log'); if (!allowRecovery) throw files.unavailable(); }
        }
        const inventory = await require('../../../repositories/analysis-security-inventory').backfill(client);
        let delivered = 0;
        const deadline = Date.now() + (transactionId || full ? 30000 : 1000), maxEvents = transactionId || full ? 10000 : 500;
        while (delivered < maxEvents && Date.now() < deadline) {
            const pending = await repository.pending(client, transactionId, transactionId || full ? 500 : 100);
            if (!pending.length) break;
            for (const record of pending) {
                const entry = await files.append(config, chain, record);
                cached = { key: chainCacheKey(config, state.origin_id), chain, verifiedAt: cached?.verifiedAt || Date.now(), last: entry.stat || chain.last };
                await repository.acknowledge(client, entry); delivered++;
            }
            if (transactionId && !await repository.transactionPending(transactionId, client)) break;
        }
        const mode = await repository.ready(client, chain, inventory.complete);
        enforcedRuntime = true;
        if (chain.position && cached?.chain === chain) cached.last = chain.last || await fs.stat(path.join(chain.directory, `${String(chain.position).padStart(16, '0')}.entry`));
        return { delivered, inventory, originId: state.origin_id, position: chain.position, hash: chain.hash, durability: config.durability, mode };
    }).catch(error => { cached = null; throw journalFailure(error, 'flush'); }).finally(() => { running = null; });
    return running;
}

// 仅定时巡检在连接故障或未启用时退避。提交确认、权限校验和恢复操作始终直接执行。
function createMaintenanceFlush(logger) {
    let failures = 0, nextAt = 0, disabledBackoff = false;
    return async () => {
        if (disabledBackoff && enabled()) {
            disabledBackoff = false;
            nextAt = 0;
        }
        if (Date.now() < nextAt) return;
        try {
            const result = await flushSecurityJournal();
            if (failures) logger.info({ failures, disabled: Boolean(result.disabled), mode: result.mode },
                '独立安全记录巡检已恢复，待确认数量请核对安全记录状态');
            failures = 0;
            // 未启用数据建模安全日志时退避 60 秒再复查，避免空闲状态下每秒无效查库；启用后立即解除。
            disabledBackoff = Boolean(result?.disabled);
            nextAt = disabledBackoff ? Date.now() + 60000 : 0;
        } catch (error) {
            disabledBackoff = false;
            const info = { code: error.code, journalStage: error.journalStage, ...error.databaseFailure };
            if (error.databaseFailure) {
                info.retryAfterMs = Math.min(5000, calculateAgentRetryDelayMs(++failures));
                nextAt = Date.now() + info.retryAfterMs;
            }
            logger.warn(info, error.journalStage === 'enforcement'
                ? '独立安全记录启用状态查询失败，将自动重试'
                : '独立安全记录持久确认失败');
        }
    };
}

async function committed({ transactionId = '' } = {}) {
    if (!enabled()) return;
    try { await flushSecurityJournal({ transactionId }); if (transactionId && await repository.transactionPending(transactionId)) throw files.unavailable(); }
    catch (_) {
        const error = biError('ANALYSIS_SECURITY_COMMITTED_PENDING', '权限变更已在主库生效，权限已收紧，安全记录待持久确认；请勿当作回滚。', 503);
        error.applied = true; error.securityConfirmationPending = true; error.securityTransactionId = transactionId; throw error;
    }
}

async function assertResources(trx, resources) {
    // 即使繁重的工作进程开关被关闭，也必须执行完全恢复闭环；旧的探索客户端不能重新打开历史授权。

    const state = await repository.stateForRead(trx);
    if (state?.enforced) enforcedRuntime = true;
    if (String(state?.accepted_database_timeline) !== String(state?.current_database_timeline) || Number(state?.current_database_timeline) === 0 || state?.accepted_database_system_identifier !== state?.current_database_system_identifier) {
        const error = files.unavailable(); error.securityFenceReason = 'database_physical_recovery_detected'; throw error;
    }
    if (!enabled() && state?.mode !== 'recovery_required') return;
    if (!await repository.readProtections(trx)) {
        const error = files.unavailable(); error.securityFenceReason = 'security_capture_protection_missing'; throw error;
    }
    if (state?.mode === 'ready') {
        try {
            const config = await files.configuration(), checkpoint = Number(state.journal_position), chain = await chainState(config, state.origin_id, false, checkpoint);
            if (checkpoint > chain.position || checkpoint > 0 && chain.entries[checkpoint - 1]?.hash !== state.journal_hash) throw files.unavailable();
            for (let offset = checkpoint; offset < chain.entries.length; offset += 500) {
                const ids = chain.entries.slice(offset, offset + 500).map(entry => entry.eventId || entry.record?.event_id);
                if (await repository.knownEvents(trx, ids) !== ids.length) throw files.unavailable();
            }
        } catch (_) { cached = null; throw files.unavailable(); }
    }
    await repository.assertResources(trx, resources);
}

async function assertAccess(resources = []) { return require('../../../db/client').transaction(trx => assertResources(trx, resources)); }

async function health() {
    const state = await repository.health();
    if (state?.enforced) enforcedRuntime = true;
    if (!enabled() && state?.mode !== 'recovery_required') return { disabled: true, mode: state?.mode || 'uninitialized' };
    const result = { mode: state?.mode, pending: Number(state?.pending || 0), pendingAgeSeconds: Number(state?.pending_age_seconds || 0), position: Number(state?.journal_position || 0), hash: state?.journal_hash, independentAvailable: false,
        inventory: { remaining: Number(state?.inventory_remaining || 0), scanned: Number(state?.inventory_scanned || 0), captured: Number(state?.inventory_captured || 0) } };
    try {
        const config = await files.configuration(), chain = await chainState(config, state.origin_id, false);
        result.independentAvailable = chain.position >= result.position && (!result.position || chain.entries[result.position - 1]?.hash === state.journal_hash);
        result.durability = config.durability;
    } catch (_) { cached = null; }
    return result;
}

async function recordFence(client, reason) { return repository.close(client, reason); }

module.exports = { enabled, pendingIn, flush: flushSecurityJournal, createMaintenanceFlush, committed, assertResources, assertAccess, health, recordFence };
require('../../../db/client').registerDbHooks({ securityJournal: { pendingIn, committed, recordFence } });
