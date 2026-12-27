'use strict';

// 知识库黄金问题与检索评测。评测数据和运行记录全部持久化，避免仅凭调试
// 面板的主观反馈判断 RAG 是否变好。当前先覆盖可验证的检索/引用指标；答案
// 事实点字段也会随结果保留，供后续本地 judge 模型或人工复核扩展。
const { query, queryOne, execute, transaction } = require('../db/client');
const { randomUUID } = require('node:crypto');
const { createDatabasePoll } = require('./database-poll');
const { getBeijingTimestamp } = require('../time');
const { debugRetrieveContext } = require('./rag-index');
const { retrieveKnowledgeEvidence, materializeKnowledgeAnswerEvidence, isKnowledgeAnswerEvidenceCurrent } = require('./knowledge-answer-service');
const { verifyKnowledgeAnswerSemantics } = require('./knowledge-grounding');
const { getAccessibleModelAsync } = require('./models');
const { callModelTextWithBudget } = require('./model-text-call');
const { retrieveWikiContext, isWikiContextCurrent } = require('./knowledge-wiki');
const { listCurrentCitationKeys, getCollectionForUser } = require('../repositories/knowledge');
const EVAL_METRIC_VERSION = 2;

function normalizeId(value) {
    const id = Number.parseInt(value, 10);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function normalizeArray(value, max = 200) {
    const raw = Array.isArray(value) ? value : (() => {
        try { return JSON.parse(String(value || '[]')); } catch (_) { return []; }
    })();
    return Array.isArray(raw) ? raw.slice(0, max) : [];
}

function normalizeIdArray(value, max = 200) {
    return [...new Set(normalizeArray(value, max)
        .map(normalizeId)
        .filter(Boolean))];
}

function normalizeTextArray(value, max = 50, itemMax = 1000) {
    return [...new Set(normalizeArray(value, max)
        .map(item => String(item || '').trim().slice(0, itemMax))
        .filter(Boolean))];
}

function parseRowCase(row) {
    if (!row) return null;
    return {
        id: Number(row.id),
        userId: Number(row.user_id),
        collectionId: normalizeId(row.collection_id),
        name: row.name,
        query: row.query,
        expectedDocumentIds: normalizeIdArray(row.expected_document_ids),
        expectedChunkIds: normalizeIdArray(row.expected_chunk_ids),
        expectedAnswerPoints: normalizeTextArray(row.expected_answer_points),
        expectedCitationKeys: normalizeTextArray(row.expected_citation_keys),
        expectedNoAnswer: row.expected_no_answer ?? null,
        difficulty: row.difficulty || 'normal',
        status: row.status || 'active',
        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}

function uniqueNumbers(values = []) {
    return [...new Set((Array.isArray(values) ? values : []).map(normalizeId).filter(Boolean))];
}

function dcg(relevances = []) {
    return relevances.reduce((score, relevant, index) => score + (relevant ? 1 / Math.log2(index + 2) : 0), 0);
}

function computeRetrievalMetrics({ expectedDocumentIds = [], expectedChunkIds = [], retrievedDocumentIds = [], retrievedChunkIds = [], expectedNoAnswer = null } = {}) {
    const expectedDocs = new Set(uniqueNumbers(expectedDocumentIds));
    const expectedChunks = new Set(uniqueNumbers(expectedChunkIds));
    const retrievedChunks = (Array.isArray(retrievedChunkIds) ? retrievedChunkIds : []).map(normalizeId);
    const retrievedDocs = (Array.isArray(retrievedDocumentIds) ? retrievedDocumentIds : []).map(normalizeId);
    const hasExpected = expectedDocs.size > 0 || expectedChunks.size > 0;
    const relevantAt = index => {
        const chunk = retrievedChunks[index];
        const document = retrievedDocs[index];
        return expectedChunks.size ? expectedChunks.has(chunk) : expectedDocs.has(document);
    };
    const ranks = retrievedChunks.map((_, index) => index).filter(relevantAt);
    const firstRank = ranks.length ? ranks[0] + 1 : null;
    const seenRelevant = new Set();
    const relevance5 = Array.from({ length: Math.min(5, retrievedChunks.length) }, (_, index) => {
        const key = expectedChunks.size ? retrievedChunks[index] : retrievedDocs[index];
        if (!relevantAt(index) || seenRelevant.has(key)) return false;
        seenRelevant.add(key);
        return true;
    });
    const idealRelevantCount = expectedChunks.size || expectedDocs.size;
    const ideal5 = Array.from({ length: Math.min(5, idealRelevantCount) }, () => true);
    const precisionAt = limit => {
        const slice = Array.from({ length: Math.min(limit, retrievedChunks.length) }, (_, index) => relevantAt(index));
        return slice.length ? slice.filter(Boolean).length / slice.length : 0;
    };
    const recallAt = limit => {
        const matched = new Set();
        for (let index = 0; index < Math.min(limit, retrievedChunks.length); index++) {
            if (relevantAt(index)) matched.add(expectedChunks.size ? retrievedChunks[index] : retrievedDocs[index]);
        }
        return matched.size / idealRelevantCount;
    };
    return {
        hasExpected,
        recallAt1: hasExpected ? recallAt(1) : null,
        recallAt3: hasExpected ? recallAt(3) : null,
        recallAt5: hasExpected ? recallAt(5) : null,
        precisionAt1: hasExpected ? precisionAt(1) : null,
        precisionAt3: hasExpected ? precisionAt(3) : null,
        precisionAt5: hasExpected ? precisionAt(5) : null,
        mrr: hasExpected ? (firstRank ? 1 / firstRank : 0) : null,
        ndcgAt5: hasExpected ? (dcg(relevance5) / (dcg(ideal5) || 1)) : null,
        firstRelevantRank: firstRank,
        relevantRetrieved: ranks.length,
        expectedCount: idealRelevantCount,
        retrievalAbstentionCorrect: expectedNoAnswer === true ? retrievedChunks.length === 0 : null
    };
}

function computeCitationMetrics({ expectedCitationKeys = [], citationKeys = [] } = {}) {
    const expected = new Set(normalizeTextArray(expectedCitationKeys, 100, 180));
    const actual = [...new Set(normalizeTextArray(citationKeys, 100, 180))];
    if (!expected.size) return { hasExpectedCitations: false, citationPrecision: null, citationRecall: null, citationF1: null, matchedCitations: 0 };
    const matched = actual.filter(key => expected.has(key)).length;
    const precision = actual.length ? matched / actual.length : 0;
    const recall = matched / expected.size;
    return {
        hasExpectedCitations: true,
        citationPrecision: precision,
        citationRecall: recall,
        citationF1: precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0,
        matchedCitations: matched
    };
}

function computeAnswerPointCoverage(answer = '', expectedAnswerPoints = []) {
    const expected = normalizeTextArray(expectedAnswerPoints, 50, 1000);
    if (!expected.length) return { hasExpectedAnswerPoints: false, answerPointCoverage: null, matchedAnswerPoints: 0 };
    const text = String(answer || '').toLowerCase();
    const matched = expected.filter(point => text.includes(point.toLowerCase())).length;
    return {
        hasExpectedAnswerPoints: true,
        answerPointCoverage: matched / expected.length,
        matchedAnswerPoints: matched
    };
}

function buildEvaluationAnswerMessages(query, context) {
    return [
        { role: 'system', content: '你是知识库评测助手。只能依据提供的检索证据回答；证据不足时明确回答“知识库中未找到足够依据”。每个事实结论必须标注本轮真实来源，例如“[引用 1 | citation:xxx]”。不要编造来源或事实。若上下文含 Wiki 综合页，它只作导航与总结，原始资料优先。' },
        { role: 'user', content: `【问题】\n${query}\n\n【检索证据】\n${context}` }
    ];
}

function aggregateMetrics(results = []) {
    const completed = results.filter(result => result?.metrics && !result.error);
    const numbers = key => completed
        .map(result => result.metrics[key])
        .filter(value => value !== null && value !== undefined && Number.isFinite(Number(value)))
        .map(Number);
    const average = key => {
        const values = numbers(key);
        return values.length ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4)) : null;
    };
    const rate = key => {
        const values = completed.map(result => result.metrics[key]).filter(value => typeof value === 'boolean');
        return { count: values.length, rate: values.length ? Number((values.filter(Boolean).length / values.length).toFixed(4)) : null };
    };
    const abstention = rate('answerAbstentionCorrect');
    const retrievalAbstention = rate('retrievalAbstentionCorrect');
    const grounding = rate('groundingAccepted');
    const factSupport = rate('factsSupported');
    return {
        metricVersion: EVAL_METRIC_VERSION,
        cases: results.length,
        completed: completed.length,
        failed: results.filter(result => result?.error).length,
        recallAt1: average('recallAt1'),
        recallAt3: average('recallAt3'),
        recallAt5: average('recallAt5'),
        precisionAt1: average('precisionAt1'),
        precisionAt3: average('precisionAt3'),
        precisionAt5: average('precisionAt5'),
        mrr: average('mrr'),
        ndcgAt5: average('ndcgAt5'),
        citationPrecision: average('citationPrecision'),
        citationRecall: average('citationRecall'),
        citationF1: average('citationF1'),
        answerPointCoverage: average('answerPointCoverage'),
        abstentionAccuracy: abstention.rate,
        retrievalAbstentionAccuracy: retrievalAbstention.rate,
        groundingAcceptanceRate: grounding.rate,
        factSupportRate: factSupport.rate,
        sampleCounts: { answerAbstention: abstention.count, retrievalAbstention: retrievalAbstention.count,
            grounding: grounding.count, factSupport: factSupport.count }
    };
}

async function listKnowledgeEvaluationCases(userId, { status = '', limit = 200 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 200, 500));
    const safeStatus = ['active', 'disabled'].includes(String(status || '')) ? String(status) : '';
    const rows = await query(`
        SELECT * FROM knowledge_eval_cases
        WHERE user_id = ? AND deleted_at IS NULL ${safeStatus ? 'AND status = ?' : ''}
        ORDER BY updated_at DESC, id DESC LIMIT ?
    `, safeStatus ? [userId, safeStatus, safeLimit] : [userId, safeLimit]);
    return rows.map(parseRowCase);
}

function noAnswerLabel(value) {
    if (value === null || value === undefined || typeof value === 'boolean') return value ?? null;
    throw Object.assign(new Error('请选择有答案、无答案或未标注。'), { status: 400 });
}

function validateNoAnswerLabel(label, evidenceLists) {
    if (label === true && evidenceLists.some(list => normalizeArray(list).length > 0)) {
        throw Object.assign(new Error('无答案用例需清空预期文档、引用和要点后再保存。'), { status: 400 });
    }
    return label;
}

async function validateCaseScope(user, collectionId) {
    if (collectionId && !await getCollectionForUser(collectionId, user)) {
        throw Object.assign(new Error('评测专题不可用，请重新选择。'), { status: 403 });
    }
}

async function createKnowledgeEvaluationCase(user, body = {}) {
    const name = String(body.name || '').trim().slice(0, 160);
    const question = String(body.query || '').trim().slice(0, 4000);
    if (!user?.id || !name || !question) return null;
    const collectionId = normalizeId(body.collectionId);
    await validateCaseScope(user, collectionId);
    const timestamp = getBeijingTimestamp();
    const row = await queryOne(`
        INSERT INTO knowledge_eval_cases (
            user_id, collection_id, name, query, expected_document_ids, expected_chunk_ids,
            expected_answer_points, expected_citation_keys, expected_no_answer, difficulty, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?) RETURNING *
    `, [
        user.id,
        collectionId,
        name,
        question,
        JSON.stringify(normalizeIdArray(body.expectedDocumentIds)),
        JSON.stringify(normalizeIdArray(body.expectedChunkIds)),
        JSON.stringify(normalizeTextArray(body.expectedAnswerPoints)),
        JSON.stringify(normalizeTextArray(body.expectedCitationKeys, 50, 180)),
        validateNoAnswerLabel(noAnswerLabel(body.expectedNoAnswer), [body.expectedDocumentIds, body.expectedChunkIds, body.expectedCitationKeys, body.expectedAnswerPoints]),
        ['easy', 'normal', 'hard'].includes(body.difficulty) ? body.difficulty : 'normal',
        timestamp,
        timestamp
    ]);
    return parseRowCase(row);
}

async function updateKnowledgeEvaluationCase(user, caseId, body = {}) {
    const id = normalizeId(caseId);
    const current = id ? await queryOne('SELECT * FROM knowledge_eval_cases WHERE id = ? AND user_id = ? AND deleted_at IS NULL', [id, user?.id]) : null;
    if (!current) return null;
    const name = body.name === undefined ? current.name : String(body.name || '').trim().slice(0, 160);
    const question = body.query === undefined ? current.query : String(body.query || '').trim().slice(0, 4000);
    if (!name || !question) return null;
    const collectionId = body.collectionId === undefined ? current.collection_id : normalizeId(body.collectionId);
    await validateCaseScope(user, collectionId);
    const timestamp = getBeijingTimestamp();
    const row = await queryOne(`
        UPDATE knowledge_eval_cases
        SET collection_id = ?, name = ?, query = ?, expected_document_ids = ?, expected_chunk_ids = ?,
            expected_answer_points = ?, expected_citation_keys = ?, expected_no_answer = ?, difficulty = ?, status = ?, updated_at = ?
        WHERE id = ? AND user_id = ? RETURNING *
    `, [
        collectionId,
        name,
        question,
        body.expectedDocumentIds === undefined ? current.expected_document_ids : JSON.stringify(normalizeIdArray(body.expectedDocumentIds)),
        body.expectedChunkIds === undefined ? current.expected_chunk_ids : JSON.stringify(normalizeIdArray(body.expectedChunkIds)),
        body.expectedAnswerPoints === undefined ? current.expected_answer_points : JSON.stringify(normalizeTextArray(body.expectedAnswerPoints)),
        body.expectedCitationKeys === undefined ? current.expected_citation_keys : JSON.stringify(normalizeTextArray(body.expectedCitationKeys, 50, 180)),
        validateNoAnswerLabel(body.expectedNoAnswer === undefined ? current.expected_no_answer : noAnswerLabel(body.expectedNoAnswer), [
            body.expectedDocumentIds ?? current.expected_document_ids, body.expectedChunkIds ?? current.expected_chunk_ids,
            body.expectedCitationKeys ?? current.expected_citation_keys, body.expectedAnswerPoints ?? current.expected_answer_points
        ]),
        body.difficulty === undefined ? current.difficulty : (['easy', 'normal', 'hard'].includes(body.difficulty) ? body.difficulty : 'normal'),
        body.status === undefined ? current.status : (['active', 'disabled'].includes(body.status) ? body.status : 'active'),
        timestamp,
        id,
        user.id
    ]);
    return parseRowCase(row);
}

async function deleteKnowledgeEvaluationCase(user, caseId) {
    const id = normalizeId(caseId);
    if (!id || !user?.id) return false;
    const changed = await execute(`
        UPDATE knowledge_eval_cases SET deleted_at = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND deleted_at IS NULL
    `, [getBeijingTimestamp(), getBeijingTimestamp(), id, user.id]);
    return Number(changed || 0) > 0;
}

function parseJson(value, fallback) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(value || 'null') ?? fallback; } catch (_) { return fallback; }
}

async function snapshotCases(trx, userId, caseIds) {
    const rows = await trx.query(`SELECT * FROM knowledge_eval_cases
        WHERE user_id = ? AND status = 'active' AND deleted_at IS NULL
          ${caseIds.length ? `AND id IN (${caseIds.map(() => '?').join(',')})` : ''}
        ORDER BY id LIMIT 501`, [userId, ...caseIds]);
    if (rows.length > 500) throw Object.assign(new Error('一次评测最多支持 500 个用例，请分批运行。'), { status: 400 });
    if (!rows.length || (caseIds.length && rows.length !== caseIds.length)) {
        throw Object.assign(new Error('所选评测用例不存在、已停用或为空。'), { status: 400 });
    }
    return rows.map(parseRowCase);
}

async function runEvaluationCase(evaluationCase, { user, config, answerModel, signal, deps }) {
    const scope = evaluationCase.collectionId ? { collectionId: evaluationCase.collectionId } : {};
    await validateCaseScope(user, evaluationCase.collectionId);
    const evidence = await retrieveKnowledgeEvidence({
        user, query: evaluationCase.query, topK: config.topK, candidateLimit: config.candidateLimit,
        scoreThreshold: config.scoreThreshold, scope, retrieve: deps.debugRetrieveContext || debugRetrieveContext
    });
    signal.throwIfAborted();
    const current = await (deps.materialize || materializeKnowledgeAnswerEvidence)(evidence, user, scope);
    const retrievedChunkIds = current.sources.map(source => source.chunkId);
    const retrievedDocumentIds = current.sources.map(source => source.documentId);
    const retrievedCitationKeys = current.sources.map(source => source.citationKey);
    const wiki = config.includeWiki && config.wikiSpaceId
        ? await retrieveWikiContext({ user, scope, queryText: evidence.plan.rewrittenQuery || evaluationCase.query,
            spaceId: config.wikiSpaceId, limit: config.wikiLimit })
        : { context: '', pages: [], citations: [] };
    const callModel = options => (deps.callModelTextWithBudget || callModelTextWithBudget)({ ...options, background: true });
    let answer = '';
    let grounding = null;
    let citationKeys = retrievedCitationKeys;
    if (answerModel) {
        const text = current.context ? String((await callModel({
            modelCfg: answerModel, user, messages: buildEvaluationAnswerMessages(evaluationCase.query, `${current.context}\n${wiki.context}`),
            source: 'knowledge_evaluation', maxTokens: 1600, temperature: 0, signal
        }))?.content || '').trim() : '知识库中未找到足够依据。';
        if (!text) throw new Error('评测模型未生成回答。');
        const verified = await (deps.verifyKnowledgeAnswerSemantics || verifyKnowledgeAnswerSemantics)({
            answer: text, question: evaluationCase.query, ragContext: current.context, modelCfg: answerModel, user, callModel, signal
        });
        grounding = verified.grounding;
        answer = verified.answer || '';
        const citedIndexes = new Set(grounding.citedSourceIndexes || []);
        citationKeys = grounding.accepted ? (verified.sources || []).filter(source => citedIndexes.has(source.index)).map(source => source.citationKey).filter(Boolean) : [];
    }
    signal.throwIfAborted();
    if (!await (deps.revalidate || isKnowledgeAnswerEvidenceCurrent)(current, user, scope) || !await isWikiContextCurrent(wiki.pages, user, scope)) {
        throw new Error('资料在评测期间有变化，请重新运行。');
    }
    const abstained = grounding?.status === 'insufficient_evidence';
    const expectedNoAnswer = evaluationCase.expectedNoAnswer;
    const checksFacts = grounding?.semanticStatus === 'verified' || grounding?.semanticStatus === 'rejected';
    const metrics = {
        ...computeRetrievalMetrics({ ...evaluationCase, retrievedDocumentIds, retrievedChunkIds }),
        ...computeCitationMetrics({ expectedCitationKeys: evaluationCase.expectedCitationKeys, citationKeys }),
        ...computeAnswerPointCoverage(answer, answerModel ? evaluationCase.expectedAnswerPoints : []),
        answerAbstentionCorrect: !grounding || typeof expectedNoAnswer !== 'boolean' ? null
            : expectedNoAnswer ? abstained : grounding.accepted && !abstained,
        groundingAccepted: grounding && !abstained ? grounding.accepted === true : null,
        factsSupported: checksFacts ? grounding.semanticStatus === 'verified' : null,
        groundingStatus: grounding?.status || 'answer_not_generated',
        citationMetricSource: answerModel ? 'answer' : 'retrieval',
        graphClaimCount: Number(evidence.retrievals?.[0]?.graph?.relations?.length || 0),
        graphEvidenceChunkCount: new Set((evidence.retrievals?.[0]?.graph?.relations || []).map(item => item.source_chunk_id).filter(Boolean)).size,
        wikiPageCount: wiki.pages.length,
        wikiSourceCount: wiki.citations.length
    };
    return { answer, metrics, retrievedDocumentIds, retrievedChunkIds, citationKeys };
}

async function executeKnowledgeEvaluationRun(runId = null, deps = {}) {
    const lease = randomUUID();
    const claim = await transaction(async trx => {
        const run = await trx.queryOne(`SELECT * FROM knowledge_eval_runs
            WHERE ${runId ? 'id = ? AND' : ''} (status IN ('queued', 'retry_wait')
                OR (status = 'running' AND COALESCE(lease_until, '-infinity') <= NOW()))
            ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`, runId ? [runId] : []);
        if (!run) return null;
        await trx.execute(`UPDATE knowledge_eval_runs SET status = 'running', lease_id = ?, lease_until = NOW() + INTERVAL '2 minutes',
            started_at = COALESCE(started_at, NOW()), error_message = '', updated_at = NOW() WHERE id = ?`, [lease, run.id]);
        return run;
    });
    if (!claim) return null;
    const id = claim.id;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, ...(deps.signal ? [deps.signal] : [])]);
    let renewing = false;
    const heartbeat = setInterval(() => {
        if (renewing) return;
        renewing = true;
        void execute(`UPDATE knowledge_eval_runs SET lease_until = NOW() + INTERVAL '2 minutes', updated_at = NOW()
            WHERE id = ? AND status = 'running' AND lease_id = ? AND lease_until > NOW()`, [id, lease])
            .then(changed => { if (!changed) controller.abort(new Error('评测已由其他执行器接管。')); })
            .catch(error => controller.abort(error))
            .finally(() => { renewing = false; });
    }, 20_000);
    heartbeat.unref?.();
    const withLease = fn => transaction(async trx => {
        const current = await trx.queryOne(`SELECT id FROM knowledge_eval_runs
            WHERE id = ? AND status = 'running' AND lease_id = ? AND lease_until > NOW() FOR UPDATE`, [id, lease]);
        if (!current) throw Object.assign(new Error('评测执行权已失效。'), { code: 'KNOWLEDGE_EVALUATION_LEASE_LOST' });
        return fn(trx);
    });
    try {
        const user = await queryOne("SELECT id, username, role, unit FROM users WHERE id = ? AND deleted_at IS NULL AND status = 'active'", [claim.user_id]);
        if (!user) throw new Error('评测运行所属用户已停用。');
        const config = parseJson(claim.config_json, {});
        const cases = parseJson(claim.case_snapshot, null) || await withLease(async trx => {
            const snapshot = await snapshotCases(trx, user.id, normalizeIdArray(config.caseIds, 500));
            await trx.execute('UPDATE knowledge_eval_runs SET case_snapshot = ?::jsonb WHERE id = ?', [JSON.stringify(snapshot), id]);
            return snapshot;
        });
        const answerModel = config.modelId ? await (deps.getAccessibleModelAsync || getAccessibleModelAsync)(config.modelId, user) : null;
        if (config.modelId && (!answerModel || answerModel.secret_error)) throw new Error('回答评测模型不可用，请重新选择模型。');
        const stored = await query('SELECT DISTINCT case_id FROM knowledge_eval_results WHERE run_id = ?', [id]);
        const completedIds = new Set(stored.map(row => Number(row.case_id)));
        for (const evaluationCase of cases) {
            signal.throwIfAborted();
            if (completedIds.has(evaluationCase.id)) continue;
            let result;
            try {
                result = await runEvaluationCase(evaluationCase, { user, config, answerModel, signal, deps });
            } catch (_) {
                signal.throwIfAborted();
                result = { error: '该用例未完成，请核对资料、权限和模型后重新评测。' };
            }
            await withLease(trx => trx.execute(`INSERT INTO knowledge_eval_results
                (run_id, case_id, status, retrieved_document_ids, retrieved_chunk_ids, citation_keys, answer, metrics_json,
                    error_message, case_snapshot, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, NOW()) ON CONFLICT (run_id, case_id) DO NOTHING`, [
                id, evaluationCase.id, result.error ? 'failed' : 'completed', JSON.stringify(result.retrievedDocumentIds || []),
                JSON.stringify(result.retrievedChunkIds || []), JSON.stringify(result.citationKeys || []), result.answer || '',
                JSON.stringify(result.metrics || {}), result.error || '', JSON.stringify(evaluationCase)
            ]));
        }
        return await withLease(async trx => {
            const rows = await trx.query(`SELECT DISTINCT ON (case_id) case_id, metrics_json, error_message FROM knowledge_eval_results
                WHERE run_id = ? AND case_id IN (${cases.map(() => '?').join(',')}) ORDER BY case_id, id`, [id, ...cases.map(item => item.id)]);
            const results = rows.map(row => ({ caseId: Number(row.case_id), metrics: parseJson(row.metrics_json, {}), error: row.error_message }));
            const summary = aggregateMetrics(results);
            await trx.execute(`UPDATE knowledge_eval_runs SET status = 'completed', summary_json = ?, completed_at = NOW(),
                updated_at = NOW(), lease_id = NULL, lease_until = NULL WHERE id = ?`, [JSON.stringify(summary), id]);
            return { runId: Number(id), summary, results };
        });
    } catch (error) {
        if (error.code === 'KNOWLEDGE_EVALUATION_LEASE_LOST') return null;
        await withLease(trx => trx.execute(`UPDATE knowledge_eval_runs SET status = ?, error_message = ?,
            completed_at = CASE WHEN ? THEN NULL ELSE NOW() END, updated_at = NOW(), lease_id = NULL, lease_until = NULL WHERE id = ?`,
        [signal.aborted ? 'retry_wait' : 'failed', signal.aborted ? '' : '评测运行失败，请检查用例与模型。', signal.aborted, id])).catch(() => {});
        return null;
    } finally {
        clearInterval(heartbeat);
    }
}

async function startKnowledgeEvaluation(user, body = {}) {
    if (!user?.id) return null;
    if (Array.isArray(body.caseIds) && body.caseIds.length > 500) throw Object.assign(new Error('一次评测最多支持 500 个用例。'), { status: 400 });
    const caseIds = normalizeIdArray(body.caseIds, 500);
    if (body.caseIds?.length && !caseIds.length) throw Object.assign(new Error('请选择有效的评测用例。'), { status: 400 });
    const run = await transaction(async trx => {
        const cases = await snapshotCases(trx, user.id, caseIds);
        return trx.queryOne(`INSERT INTO knowledge_eval_runs (user_id, name, status, config_json, case_snapshot, summary_json, created_at, updated_at)
            VALUES (?, ?, 'queued', ?, ?::jsonb, '{}', NOW(), NOW()) RETURNING id, name`, [
            user.id, String(body.name || '知识库检索评测').trim().slice(0, 160),
            JSON.stringify({ caseIds, topK: body.topK, candidateLimit: body.candidateLimit, scoreThreshold: body.scoreThreshold,
                modelId: body.modelId || null, includeWiki: body.includeWiki === true,
                wikiSpaceId: normalizeId(body.wikiSpaceId), wikiLimit: Math.max(1, Math.min(Number.parseInt(body.wikiLimit, 10) || 3, 10))
            }), JSON.stringify(cases)
        ]);
    });
    activeEvaluationPoll?.wake();
    return { id: Number(run.id), status: 'queued', name: run.name };
}

async function listKnowledgeEvaluationRuns(userId, { limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 50, 200));
    const rows = await query(`
        SELECT id, name, status, config_json, summary_json, started_at, completed_at, error_message, created_at, updated_at FROM knowledge_eval_runs WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
    `, [userId, safeLimit]);
    return rows.map(row => ({
        id: Number(row.id), name: row.name, status: row.status,
        config: (() => { try { return JSON.parse(row.config_json || '{}'); } catch (_) { return {}; } })(),
        summary: (() => { try { return JSON.parse(row.summary_json || '{}'); } catch (_) { return {}; } })(),
        startedAt: row.started_at, completedAt: row.completed_at, errorMessage: row.error_message || '',
        createdAt: row.created_at, updatedAt: row.updated_at
    }));
}

async function filterValidEvaluationCitationKeys(results, userId) {
    const allKeys = [...new Set(results
        .filter(item => item.answer)
        .flatMap(item => normalizeTextArray(item.citation_keys, 100, 180)))];
    return new Set(await listCurrentCitationKeys(allKeys, { id: userId }).catch(() => []));
}

async function getKnowledgeEvaluationRun(userId, runId, { includeAnswers = true } = {}) {
    const id = normalizeId(runId);
    const run = id ? await queryOne('SELECT * FROM knowledge_eval_runs WHERE id = ? AND user_id = ?', [id, userId]) : null;
    if (!run) return null;
    const results = await query(`
        SELECT * FROM (
            SELECT DISTINCT ON (result.case_id)
                   result.*, COALESCE(result.case_snapshot->>'name', evaluation.name) AS name,
                   COALESCE(result.case_snapshot->>'query', evaluation.query) AS query
            FROM knowledge_eval_results result
            JOIN knowledge_eval_cases evaluation ON evaluation.id = result.case_id
            WHERE result.run_id = ?
            ORDER BY result.case_id, result.id ASC
        ) deduped
        ORDER BY deduped.id ASC
    `, [id]);
    const validKeySet = includeAnswers ? await filterValidEvaluationCitationKeys(results, userId) : new Set();
    return {
        id: Number(run.id), name: run.name, status: run.status,
        summary: (() => { try { return JSON.parse(run.summary_json || '{}'); } catch (_) { return {}; } })(),
        errorMessage: run.error_message || '', startedAt: run.started_at, completedAt: run.completed_at,
        results: results.map(result => {
            const keys = normalizeTextArray(result.citation_keys, 100, 180);
            const metrics = (() => { try { return JSON.parse(result.metrics_json || '{}'); } catch (_) { return {}; } })();
            const canShowAnswer = includeAnswers && Boolean(result.answer) && (keys.length
                ? keys.every(key => validKeySet.has(key))
                : metrics.groundingStatus === 'insufficient_evidence');
            return {
                caseId: Number(result.case_id), name: result.name, query: result.query, status: result.status,
                retrievedDocumentIds: normalizeIdArray(result.retrieved_document_ids),
                retrievedChunkIds: normalizeIdArray(result.retrieved_chunk_ids),
                citationKeys: keys,
                answer: canShowAnswer ? result.answer : '',
                caseSnapshot: parseJson(result.case_snapshot, null),
                metrics,
                errorMessage: result.error_message || ''
            };
        })
    };
}

async function compareKnowledgeEvaluationRuns(userId, baseRunId, candidateRunId) {
    const [base, candidate] = await Promise.all([
        getKnowledgeEvaluationRun(userId, baseRunId, { includeAnswers: false }),
        getKnowledgeEvaluationRun(userId, candidateRunId, { includeAnswers: false })
    ]);
    if (!base || !candidate) return null;
    const metricKeys = ['recallAt1', 'recallAt3', 'recallAt5', 'precisionAt1', 'precisionAt3', 'precisionAt5', 'mrr', 'ndcgAt5',
        'citationPrecision', 'citationRecall', 'citationF1', 'answerPointCoverage', 'abstentionAccuracy', 'retrievalAbstentionAccuracy', 'groundingAcceptanceRate', 'factSupportRate'];
    const comparable = result => {
        const snapshot = result?.caseSnapshot;
        return snapshot && JSON.stringify([snapshot.query, snapshot.collectionId, snapshot.expectedNoAnswer, snapshot.expectedDocumentIds,
            snapshot.expectedChunkIds, snapshot.expectedCitationKeys, snapshot.expectedAnswerPoints]);
    };
    const baseByCase = new Map((base.results || []).map(result => [Number(result.caseId), result]));
    const pairs = candidate.results.map(result => [baseByCase.get(result.caseId), result]).filter(([left, right]) =>
        left?.status === 'completed' && right.status === 'completed' && comparable(left) && comparable(left) === comparable(right));
    const beforeMetrics = aggregateMetrics(pairs.map(([before, after]) => ({ metrics: before.metrics.citationMetricSource === after.metrics.citationMetricSource
        ? before.metrics : { ...before.metrics, citationPrecision: null, citationRecall: null, citationF1: null } })));
    const afterMetrics = aggregateMetrics(pairs.map(([before, after]) => ({ metrics: before.metrics.citationMetricSource === after.metrics.citationMetricSource
        ? after.metrics : { ...after.metrics, citationPrecision: null, citationRecall: null, citationF1: null } })));
    const delta = Object.fromEntries(metricKeys.map(key => {
        const before = beforeMetrics[key];
        const after = afterMetrics[key];
        return [key, Number.isFinite(before) && Number.isFinite(after) ? Number((after - before).toFixed(4)) : null];
    }));
    const regressions = pairs.map(([previous, result]) => {
        const before = previous?.metrics?.recallAt3;
        const after = result.metrics?.recallAt3;
        return previous && Number.isFinite(before) && Number.isFinite(after) && after < before
            ? { caseId: result.caseId, name: result.name, before, after }
            : null;
    }).filter(Boolean);
    return {
        base: { id: base.id, name: base.name, summary: base.summary },
        candidate: { id: candidate.id, name: candidate.name, summary: candidate.summary },
        comparableCaseCount: pairs.length,
        delta,
        regressions
    };
}

async function getKnowledgeGapReport(userId, { limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number.parseInt(limit, 10) || 30, 200));
    const latest = await queryOne(`
        SELECT id FROM knowledge_eval_runs
        WHERE user_id = ? AND status = 'completed' ORDER BY completed_at DESC, id DESC LIMIT 1
    `, [userId]);
    const evaluationGaps = latest ? await query(`
        SELECT c.id AS case_id, COALESCE(r.case_snapshot->>'name', c.name) AS name,
               COALESCE(r.case_snapshot->>'query', c.query) AS query, r.metrics_json
        FROM knowledge_eval_results r
        JOIN knowledge_eval_cases c ON c.id = r.case_id
        WHERE r.run_id = ? AND r.status = 'completed'
        ORDER BY r.id ASC
    `, [latest.id]) : [];
    const missedCases = evaluationGaps.map(row => {
        const metrics = (() => { try { return JSON.parse(row.metrics_json || '{}'); } catch (_) { return {}; } })();
        return metrics.recallAt3 === 0 || metrics.citationRecall === 0 || metrics.answerAbstentionCorrect === false
            || metrics.retrievalAbstentionCorrect === false || metrics.factsSupported === false
            || (metrics.groundingAccepted === false && !['answer_not_generated', 'semantic_verification_unavailable'].includes(metrics.groundingStatus))
            ? { caseId: Number(row.case_id), name: row.name, query: row.query, metrics }
            : null;
    }).filter(Boolean).slice(0, safeLimit);
    const negativeFeedback = await query(`
        SELECT doc_name, query, COUNT(*) AS count
        FROM rag_feedback
        WHERE user_id = ? AND helpful = 0
        GROUP BY doc_name, query
        ORDER BY count DESC, MAX(created_at) DESC
        LIMIT ?
    `, [userId, safeLimit]);
    return { latestRunId: latest?.id ? Number(latest.id) : null, missedCases, negativeFeedback };
}

let activeEvaluationPoll = null;

function recoverKnowledgeEvaluationRuns() {
    const controller = new AbortController();
    const poll = createDatabasePoll(
        () => controller.signal.aborted ? null : executeKnowledgeEvaluationRun(null, { signal: controller.signal }),
        (error, info) => require('../logger').logger.warn({ code: error.code, ...info }, '知识库评测队列读取失败'),
        undefined,
        { idleBackoff: { baseMs: 1500, maxMs: 15000, idleThreshold: 2, isIdle: result => !result } }
    );
    activeEvaluationPoll = poll;
    const timer = setInterval(poll.tick, 1500);
    timer.unref?.();
    void poll.tick();
    return { async stop() { clearInterval(timer); if (activeEvaluationPoll === poll) activeEvaluationPoll = null; controller.abort(); await poll.pending(); } };
}

module.exports = {
    aggregateMetrics,
    compareKnowledgeEvaluationRuns,
    computeAnswerPointCoverage,
    computeCitationMetrics,
    computeRetrievalMetrics,
    createKnowledgeEvaluationCase,
    deleteKnowledgeEvaluationCase,
    getKnowledgeEvaluationRun,
    executeKnowledgeEvaluationRun,
    getKnowledgeGapReport,
    listKnowledgeEvaluationCases,
    listKnowledgeEvaluationRuns,
    recoverKnowledgeEvaluationRuns,
    startKnowledgeEvaluation,
    updateKnowledgeEvaluationCase
};
