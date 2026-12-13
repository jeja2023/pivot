'use strict';

const { createHash } = require('node:crypto');
const { parseJsonObject } = require('./agent-validators');
const { unpackKnowledgeOutput, mergeKnowledgeEvidence } = require('./knowledge-evidence-lineage');
const { revalidateKnowledgeToolEvidence } = require('./knowledge-tool-results');

const BLOCKED_MESSAGE = '资料来源已变化或不可访问，请重新选择资料并重新运行。';
function blockedAccess() { return { current: false, reasonCode: 'KNOWLEDGE_SOURCE_UNAVAILABLE', message: BLOCKED_MESSAGE }; }

function verifyOnce(deps, type, reference, verify) {
    if (!deps.checks) return verify();
    const key = `${type}:${createHash('sha256').update(JSON.stringify(reference)).digest('hex')}`;
    if (!deps.checks.has(key)) deps.checks.set(key, Promise.resolve().then(verify));
    return deps.checks.get(key);
}

async function readRunKnowledgeAccess(runId, user, deps = {}) {
    if (!runId) return { current: true, tracked: false };
    try {
        const traversal = deps.traversal || { count: 0 };
        if (++traversal.count > 256) return blockedAccess();
        const evidence = await (deps.read || require('../repositories/knowledge-run-evidence').readRunKnowledgeEvidence)(runId, user?.id);
        if (!evidence) return { current: false, notFound: true, reasonCode: 'RUN_NOT_FOUND', message: '智能体任务不存在或无权访问。' };
        if (!evidence.actor || evidence.actor.status === 'disabled' || evidence.actor.deleted_at || evidence.incomplete) return blockedAccess();
        const metadata = parseJsonObject(evidence.run.metadata) || {};
        const { skillName, skillReleaseId, skillVersionId, skillInstructions } = metadata;
        const skillReference = { skillName, skillReleaseId, skillVersionId, skillInstructions };
        if (metadata.skillReleaseId || metadata.skillVersionId) await verifyOnce(deps, 'skill-release', skillReference,
            () => require('./agent-skill-resources').assertSkillReleaseCurrent(evidence.run, evidence.actor));
        if (metadata.skillResourceEvidence) await verifyOnce(deps, 'skill-resource', [skillReference, metadata.skillResourceEvidence],
            () => require('./agent-skill-resources').assertSkillResourceEvidence(evidence.run, evidence.actor));
        if (metadata.analysisReportSources?.length) await verifyOnce(deps, 'report', metadata.analysisReportSources,
            () => require('./data-analysis/report-tools').assertReportSources(metadata.analysisReportSources, evidence.actor));
        const sourceIds = [metadata.goalContinuation?.sourceRunId, metadata.resumeContext?.sourceRunId, metadata.parentHistory?.sourceRunId];
        const sourceRunIds = [...new Set(sourceIds.filter(Boolean).map(String))].filter(id => id !== String(runId));
        if (metadata.goalContinuation?.sourceRunId && String(metadata.goalContinuation.sourceRunId) === String(runId)) return blockedAccess();
        const inherited = [];
        if (sourceRunIds.length) {
            const visited = new Set(deps.visited || []);
            if (visited.has(runId) || visited.size >= 128) return blockedAccess();
            visited.add(runId);
            for (const sourceRunId of sourceRunIds) {
                const source = await readRunKnowledgeAccess(sourceRunId, user, { ...deps, visited, traversal });
                if (!source.current) return blockedAccess();
                inherited.push(source);
            }
        }
        const observations = [];
        const checkedModelResults = new Set();
        for (const row of evidence.rows) {
            if (row.tool_name === 'policy.review_report') {
                const binding = JSON.parse(row.output);
                await verifyOnce(deps, 'policy', [row.artifact_id, binding],
                    () => require('./policy-review/sources').assertArtifact({ id: row.artifact_id, content: JSON.stringify(binding) }, evidence.actor));
                continue;
            }
            if (row.tool_name === 'presentation.analysis') {
                await verifyOnce(deps, 'presentation', row.output,
                    () => require('./presentations/presentation-analysis-sources').assertAnalysisArtifact({ type: 'presentation', content: row.output }, evidence.actor));
                continue;
            }
            let rawOutput = row.output;
            let toolName = row.tool_name;
            if (String(toolName).startsWith('checkpoint:')) {
                toolName = toolName.slice('checkpoint:'.length);
                const state = await require('./agent-checkpoints').hydrateCheckpointState(parseJsonObject(rawOutput) || {}, evidence.actor, { strict: true });
                rawOutput = state.output;
                if (toolName === 'analysis.modelResult' && row.status === 'completed' && rawOutput?.status === 'succeeded') {
                    const source = rawOutput.analysisSource;
                    if (!source?.runId || !source.manifestId || !source.modelId || Number(source.userId) !== Number(evidence.actor.id)) return blockedAccess();
                    const key = JSON.stringify(source);
                    if (!checkedModelResults.has(key)) {
                        const valid = await verifyOnce(deps, 'modelResult', source, async () => {
                            const result = await require('./data-analysis/bi/tools').executeModelTool('analysis.modelResult', { runId: source.runId }, evidence.actor);
                            if (result.status !== 'succeeded' || result.analysisSource.modelId !== source.modelId || result.analysisSource.publishedVersion !== source.publishedVersion || result.analysisSource.manifestId !== source.manifestId) return false;
                            await require('./data-analysis/bi/delivery').consume(result, () => true);
                            return true;
                        });
                        if (!valid) return blockedAccess();
                        checkedModelResults.add(key);
                    }
                }
            }
            const parsed = unpackKnowledgeOutput(rawOutput);
            const manifest = mergeKnowledgeEvidence(parsed.knowledgeEvidence, parsed.value);
            if (manifest) observations.push({ output: parsed.value, knowledgeEvidence: manifest });
            else if (['rag.search', 'knowledge.graph.query'].includes(toolName)
                && ['completed', 'continued_error', 'success'].includes(row.status)) return blockedAccess();
        }
        const snapshot = require('./chat-rag-context').buildChatRagEvidenceObservation(metadata.chatBridge || {});
        if (!snapshot && metadata.chatBridge?.ragEnabled && metadata.chatBridge.ragContext) return blockedAccess();
        if (snapshot) {
            const sources = require('./knowledge-grounding').extractKnowledgeSources(snapshot.output.content);
            for (const source of sources) {
                if (!source.citationKey) return blockedAccess();
                const citation = await verifyOnce(deps, 'citation', source.citationKey,
                    () => (deps.getCitation || require('./knowledge-content').getCitationForUser)(source.citationKey, evidence.actor));
                if (!citation || citation.document?.isCurrentVersion === false || !source.excerpts.every(excerpt => require('./rag-index/retrieval-context').normalizeInjectedKnowledgeText(citation.quotedText).includes(excerpt))) return blockedAccess();
            }
        }
        const revision = require('./chat-knowledge-revision');
        const hasRevision = revision.knowledgeScopeRevision(evidence.run) > 0;
        const currentObservations = hasRevision ? observations.filter(item => !revision.isPriorKnowledgeObservation(item, evidence.run)) : observations;
        // 更换资料范围不删除审计证据；旧证据仍受当前账号、版本和引用权限检查，
        // 新一轮结果另按最新业务范围检查，不能用旧专题阻断新专题的合法续接。
        if (hasRevision && !await (deps.revalidate || revalidateKnowledgeToolEvidence)(observations, evidence.actor, deps.knowledge || {})) return blockedAccess();
        const { ragScope } = metadata.chatBridge || {};
        const config = parseJsonObject(evidence.run.context_config || evidence.run.contextConfig) || {};
        const scope = currentObservations.length ? await verifyOnce(deps, 'knowledge-scope', [ragScope, config.collectionIds, metadata.capabilityConstraints?.excludeKnowledge],
            () => require('./knowledge-tool-results').resolveKnowledgeToolScope(evidence.actor, {}, { run: evidence.run }, deps.knowledge || {})) : {};
        if (!await (deps.revalidate || revalidateKnowledgeToolEvidence)(currentObservations, evidence.actor, { ...deps.knowledge, scope })) return blockedAccess();
        return { current: true, tracked: inherited.some(item => item.tracked) || checkedModelResults.size > 0 || observations.length > 0 || Boolean(snapshot) || Boolean(metadata.analysisReportSources?.length), knowledgeEvidence: mergeKnowledgeEvidence([...inherited.map(item => item.knowledgeEvidence), ...observations.map(item => item.knowledgeEvidence)]) };
    } catch (_) { return blockedAccess(); }
}

function inspectRunKnowledgeAccess(runId, user, deps = {}) {
    const context = require('./request-context').getRequestContext();
    if (!context.requestId || Object.keys(deps).length) return readRunKnowledgeAccess(runId, user, deps);
    const checks = context.knowledgeAccessChecks ||= new Map();
    const key = `${user?.id}:${runId}`;
    if (!checks.has(key)) checks.set(key, Promise.resolve().then(async () => await readRunKnowledgeAccess(runId, user, deps)));
    return checks.get(key);
}

function batchLookup(load) {
    const values = new Map();
    const pending = new Map();
    async function resolvePendingLookups() {
        const requests = [...pending];
        pending.clear();
        for (let index = 0; index < requests.length; index += 100) {
            const group = requests.slice(index, index + 100);
            try {
                const found = await load(group.map(([id]) => id));
                for (const [id, { resolve }] of group) resolve(found.get(id));
            } catch (error) {
                for (const [, { reject }] of group) reject(error);
            }
        }
    }
    return async ids => {
        const results = await Promise.all(ids.map(id => {
            if (!values.has(id)) values.set(id, new Promise((resolve, reject) => {
                if (!pending.size) globalThis.queueMicrotask(() => { void resolvePendingLookups(); });
                pending.set(id, { resolve, reject });
            }));
            return values.get(id);
        }));
        return results.filter(Boolean);
    };
}

function batchKnowledgeReaders(user) {
    const knowledge = require('../repositories/knowledge');
    const currentCitations = batchLookup(async keys => new Map((await knowledge.listCurrentCitationKeys(keys, user)).map(key => [key, true])));
    const chunksByScope = new Map();
    return {
        async validateCitationKeys(keys) { return (await currentCitations(keys)).length === keys.length; },
        readSourceChunks(ids, _actor, scope) {
            const { cacheKey } = require('./rag-index/retrieval-scope-builder').normalizeRetrievalScope(scope);
            if (!chunksByScope.has(cacheKey)) chunksByScope.set(cacheKey, batchLookup(async group => {
                const rows = await knowledge.readSourceChunks(group, user, scope);
                return new Map(rows.map(row => [Number(row.chunk_id), row]));
            }));
            return chunksByScope.get(cacheKey)(ids.map(Number));
        }
    };
}

async function batchInspectRunKnowledgeAccess(runIds, user, options = {}) {
    const ids = [...new Set(runIds.filter(Boolean).map(String))];
    if (!ids.length) return new Map();
    const readBatch = options.readBatch || require('../repositories/knowledge-run-evidence').readRunKnowledgeEvidenceBatch;
    const context = require('./request-context').getRequestContext();
    const checks = context.requestId && !Object.keys(options).length ? (context.knowledgeAccessChecks ||= new Map()) : new Map();
    const evidence = new Map();
    const pending = new Map();
    let actor;
    async function loadEvidenceBatch() {
        const entries = [...pending];
        pending.clear();
        for (let index = 0; index < entries.length; index += 24) {
            const chunk = entries.slice(index, index + 24);
            try {
                const result = await readBatch(chunk.map(([id]) => id), user?.id, actor);
                actor = result.actor;
                for (const [id, { resolve }] of chunk) resolve(result.byId.get(id) || null);
            } catch (error) {
                for (const [, { reject }] of chunk) reject(error);
            }
        }
    }
    const read = id => {
        if (!evidence.has(id)) evidence.set(id, new Promise((resolve, reject) => {
            if (!pending.size) globalThis.queueMicrotask(() => { void loadEvidenceBatch(); });
            pending.set(id, { resolve, reject });
        }));
        return evidence.get(id);
    };
    const checksForSources = new Map();
    const results = new Map();
    for (let index = 0; index < ids.length; index += 24) {
        evidence.clear();
        const deps = { read, checks: checksForSources, knowledge: batchKnowledgeReaders(user) };
        await Promise.all(ids.slice(index, index + 24).map(async id => {
            const key = `${user?.id}:${id}`;
            if (!checks.has(key)) checks.set(key, readRunKnowledgeAccess(id, user, deps));
            results.set(id, await checks.get(key));
        }));
    }
    return results;
}

async function assertRunKnowledgeAccess(runId, user, deps = {}) {
    const access = await inspectRunKnowledgeAccess(runId, user, deps);
    if (!access.current) throw Object.assign(new Error(access.message || BLOCKED_MESSAGE), { code: access.reasonCode, status: access.notFound ? 404 : 403, category: 'policy' });
    return access;
}

function blockedRunDetail(run, access) {
    return { run: { id: run.id, status: run.status, run_mode: run.run_mode, title: '资料来源不可用的任务', goal: '', final_answer: access.message,
        error_message: access.message, metadata: '{}', created_at: run.created_at, updated_at: run.updated_at },
    steps: [], dagNodes: [], invocations: [], iterationItems: [], trace: null, checkpoints: null, verification: null,
    evidence: [], transactions: [], workingMemoryRevisions: [], promptInvocations: [], browserActionEvidence: [], browserSessions: [],
    knowledgeAccess: access, progress: { percent: 0 } };
}

function guardKnowledgeRunRead(req, res, next) {
    if (req.method !== 'GET' || req.path === '/' || !req.params.id || ['deleted', 'chat-active'].includes(req.params.id)) return next();
    inspectRunKnowledgeAccess(req.params.id, req.user).then(access => {
        if (access.notFound || access.current) return next();
        return res.status(403).json({ error: access.message, code: access.reasonCode });
    }).catch(next);
}

module.exports = { assertRunKnowledgeAccess, batchInspectRunKnowledgeAccess, blockedRunDetail, guardKnowledgeRunRead, inspectRunKnowledgeAccess };
