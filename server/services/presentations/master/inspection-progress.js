'use strict';

const { createHash } = require('node:crypto');
const { posix } = require('node:path');
const { confirmedWrite, failedObservation, observationLocation } = require('./observations');

const READ_ACTIONS = new Set(['read', 'read_runtime', 'read_history', 'read_images', 'list']);
const PROJECT_INSPECTIONS = new Set(['info', 'validate', 'page-context', 'page-context-report']);
const LOOKUP_TOOLS = new Set(['chart_recall', 'visualization_recall', 'chart_calculator']);
const MAX_RESTORATIONS_PER_PAGE = 2;
const isInspection = action => READ_ACTIONS.has(action?.action) || action?.action === 'validate_template'
    || action?.action === 'run' && (['check_svg', 'text_measure'].includes(action.tool) || LOOKUP_TOOLS.has(action.tool)
        || action.tool === 'project' && PROJECT_INSPECTIONS.has(action.args?.[0]));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const projectCheckKey = action => action.tool === 'project' && action.args?.[0] === 'validate' && typeof action.args[1] === 'string'
    ? JSON.stringify([posix.normalize(action.args[1]).replace(/\/$/u, ''), ...action.args.slice(2)]) : '';

function finalCheckKey(action) {
    return action.tool === 'check_svg' && action.args?.includes('final') && !action.args.includes('--page')
        ? 'final:' + posix.normalize(action.args[0]).replace(/\/svg_output\/?$/u, '') : '';
}

// 同一版本的连续区间取并集。归档或实际写入后再按当前可见正文重建。
function extendsCoverage(coverage, key, start, end) {
    if (end <= start) return false;
    const ranges = coverage.get(key) || [];
    if (ranges.some(([left, right]) => start >= left && end <= right)) return false;
    const merged = [];
    for (const [left, right] of ranges) {
        if (right < start || left > end) merged.push([left, right]);
        else { start = Math.min(start, left); end = Math.max(end, right); }
    }
    coverage.set(key, [...merged, [start, end]]);
    return true;
}

function createInspectionProgress(messages, phaseFrom = 0) {
    const seen = new Map();
    const known = new Map();
    const restorations = new Map();
    const written = new Map();
    let visibleMessages, inspectionRounds = 0, repeatedRounds = 0, failedRounds = 0;
    const failedChecks = new Map();
    const coverage = new Map();

    function observe(actions, observations, historical = false) {
        let productive = false, failed = false, failedCheck = false, projectImproved = false, repeated;
        for (const [index, observation] of observations.entries()) {
            const action = actions[index];
            if (!action || action.action !== observation?.action) continue;
            if (observation.result?.reused || observation.result?.preserved) {
                repeated = observationLocation(action, observation);
                continue;
            }
            if (failedObservation(observation)) {
                failed = true;
                const final = finalCheckKey(action);
                const key = final || projectCheckKey(action);
                const keys = final && observation.result?.exitCode
                    ? [digest([observation.result.exitCode, observation.svgCheckPages, observation.result.stdout, observation.result.stderr])]
                    : observation.projectErrorKeys;
                if (!historical && key && keys?.length) {
                    const signature = digest(keys);
                    const previous = failedChecks.get(key);
                    projectImproved = Boolean(previous && keys.length < previous.keys.length && keys.every(value => previous.keys.includes(value)));
                    failedCheck = true;
                    failedChecks.set(key, { signature, keys, count: previous?.signature === signature ? previous.count + 1 : 1 });
                }
                continue;
            }
            if (!historical && observation.result?.exitCode === 0) {
                failedChecks.delete(finalCheckKey(action) || projectCheckKey(action));
            }
            if (isInspection(action) || !observation.result) continue;
            if (action.action === 'write') {
                const receipt = confirmedWrite(action, observation);
                if (!receipt) continue;
                if (written.get(action.path) === receipt.sha256) {
                    repeated = observationLocation(action, observation);
                    continue;
                }
                written.set(action.path, receipt.sha256);
            } else written.clear();
            if (!historical) for (const key of failedChecks.keys()) if (key.startsWith('final:')) failedChecks.delete(key);
            productive = true;
        }
        if (productive) {
            seen.clear();
            coverage.clear();
            if (!historical) {
                inspectionRounds = repeatedRounds = failedRounds = 0;
                known.clear();
                restorations.clear();
            }
            return { progressed: true, productive, ...(failedCheck ? { failed } : {}) };
        }
        let foundNew = false;
        for (const [index, observation] of observations.entries()) {
            const action = actions[index], result = observation?.result;
            if (!isInspection(action) || action.action !== observation?.action || failedObservation(observation) || !result || result.archived || result.unavailable || result.reused || result.preserved
                || result.exitCode !== undefined && result.exitCode !== 0) continue;
            let key, end = 1;
            if (['read', 'read_runtime'].includes(action.action) && typeof result.text === 'string') {
                const start = result.offset ?? action.offset ?? 0;
                const limit = result.nextOffset ?? result.totalChars ?? (start + Array.from(result.text).length);
                const file = JSON.stringify([action.action, result.path || action.path, result.sha256, result.totalChars]);
                if (!extendsCoverage(coverage, file, start, limit)) {
                    repeated = observationLocation(action, observation);
                    continue;
                }
            }
            if (action.action === 'read_runtime') {
                key = JSON.stringify(['runtime', result.path || action.path, result.offset ?? action.offset ?? 0]);
                end = result.nextOffset ?? result.totalChars ?? Infinity;
            } else if (action.action === 'read_history') {
                key = JSON.stringify(['history', action.archive, action.index, result.offset ?? action.offset ?? 0]);
                end = result.nextOffset ?? result.totalChars ?? Infinity;
            } else if (action.action === 'read') {
                key = digest(['read', result.path || action.path, result.offset ?? action.offset ?? 0, result.nextOffset, result.text]);
            } else {
                key = digest([action.action === 'list' ? action.action : action, result]);
            }
            if (!seen.has(key) || seen.get(key) < end) {
                seen.set(key, end);
                if (historical) continue;
                if (known.has(key) && known.get(key) >= end) {
                    // 正文重新可见时允许推进，但反复归档和回读同一页不能一直充作新资料。
                    const count = (restorations.get(key) || 0) + 1;
                    restorations.set(key, count);
                    if (count > MAX_RESTORATIONS_PER_PAGE) {
                        repeated = observationLocation(action, observation);
                        continue;
                    }
                } else {
                    known.set(key, end);
                    restorations.delete(key);
                }
                foundNew = true;
            } else repeated = observationLocation(action, observation);
        }
        if (!historical) {
            inspectionRounds++;
            failedRounds = failed && !projectImproved ? failedRounds + 1 : 0;
            repeatedRounds = failed || foundNew ? 0 : repeatedRounds + 1;
        }
        return { progressed: foundNew, productive, failed, repeated };
    }

    function syncVisibleObservations(current) {
        if (current === visibleMessages) return;
        visibleMessages = current;
        seen.clear();
        coverage.clear();
        written.clear();
        // 归档会替换消息数组。重新核对仍可见的结果，保留当前运行的连续轮次。
        for (let index = Math.max(0, phaseFrom); index < current.length - 1; index++) {
            const message = current[index], reply = current[index + 1];
            if (message.role !== 'assistant' || reply.role !== 'user') continue;
            let turn, observations;
            try { turn = JSON.parse(message.content); observations = JSON.parse(reply.content); } catch (_) { continue; }
            if (Array.isArray(turn?.actions) && Array.isArray(observations)) observe(turn.actions, observations, true);
        }
        for (const [key, end] of seen) known.set(key, Math.max(known.get(key) ?? 0, end));
    }

    syncVisibleObservations(messages);
    return {
        evaluate: observe,
        syncVisibleObservations,
        stalled: () => repeatedRounds >= 3,
        failed: () => failedRounds >= 3 || [...failedChecks.values()].some(failure => failure.count >= 3),
        guidance() {
            if (failedRounds) return '最近的制作操作执行失败。请根据工具回执修正参数或文件后重试；若缺少事实、文件或能力，请提出明确的补充问题。';
            if (inspectionRounds < 4 && !repeatedRounds) return '';
            return '宿主检测到当前阶段连续多轮处于读取和检查。请立即复用已获得的指引和文件回执，避免再次请求相同文件页，停止逐轮单篇通读参考文档；仍有必需资料时请在单轮合并批量读取，并尽快完成当前阶段清单、规范写入或第 1 页 SVG 写入。缺少关键事实或授权时，提交明确的补充问题。';
        }
    };
}

module.exports = { createInspectionProgress, isInspection };
