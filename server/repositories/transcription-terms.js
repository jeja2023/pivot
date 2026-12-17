'use strict';

const { execute, query, transaction } = require('../db/client');

function applicable(userId, language, project, originalTexts = null) {
    // 先排除同一原词的歧义，再按用途去重。只限制引擎热词数，复核按当前页的原文匹配。
    const forReview = Array.isArray(originalTexts);
    if (forReview && !originalTexts.length) return [];
    const params = [userId, userId, language, project, userId];
    if (forReview) params.push(originalTexts.join('\n'));
    return query(`WITH scoped AS (
        SELECT id,project,wrong,correct,status,updated_at,(user_id=?) AS own,
            CASE WHEN user_id=? THEN source_job_id END AS source_job_id,source_ordinal,
            min(correct) OVER (PARTITION BY wrong)=max(correct) OVER (PARTITION BY wrong) AS consistent
        FROM transcription_terms WHERE language=? AND (project='' OR project=?)
            AND (status='shared' OR (user_id=? AND status IN ('personal','pending','rejected')))
            ${forReview ? 'AND strpos(?,wrong)>0' : ''}
        ), ranked AS (
            SELECT *,row_number() OVER (PARTITION BY ${forReview ? 'wrong' : 'correct'}
                ORDER BY (project<>'') DESC,own DESC,updated_at DESC,id DESC) AS priority
            FROM scoped WHERE consistent
        ) SELECT project,wrong,correct,status,source_job_id,source_ordinal FROM ranked WHERE priority=1
        ORDER BY (project<>'') DESC,own DESC,updated_at DESC,id DESC ${forReview ? '' : 'LIMIT 100'}`, params);
}

function list(userId, reviewStatus, { offset, limit, search, language }) {
    const filter = `FROM transcription_terms WHERE ${reviewStatus ? 'status=?' : "user_id=? AND status<>'disabled'"}
        AND (?='' OR language=?) AND (?='' OR strpos(lower(project),lower(?))>0
        OR strpos(lower(wrong),lower(?))>0 OR strpos(lower(correct),lower(?))>0)`;
    const params = [reviewStatus || userId, language, language, search, search, search, search];
    return transaction(async trx => {
        await trx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const { total } = await trx.queryOne(`SELECT count(*)::int AS total ${filter}`, params);
        const terms = await trx.query(`SELECT id,project,language,wrong,correct,status,source_job_id,source_ordinal,updated_at
            ${filter} ORDER BY updated_at DESC,id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
        return { terms, total };
    });
}

function disable(userId, id) {
    return execute(`UPDATE transcription_terms SET status='disabled',updated_at=NOW()
        WHERE id=? AND user_id=? AND status<>'disabled'`, [id, userId]);
}

function decide(reviewerId, id, status) {
    return execute(`UPDATE transcription_terms SET status=?,reviewer_id=?,updated_at=NOW()
        WHERE id=? AND status=?`, [status, reviewerId, id, status === 'disabled' ? 'shared' : 'pending']);
}

function revisions(userId, jobId, ordinal) {
    return query(`SELECT r.revision,r.text,r.created_at FROM transcription_revisions r
        JOIN transcription_jobs j ON j.id=r.job_id AND j.user_id=? AND j.deleted_at IS NULL
        WHERE r.job_id=? AND r.ordinal=? ORDER BY r.revision DESC LIMIT 50`, [userId, jobId, ordinal]);
}

function edit(userId, jobId, ordinal, expected, nextText, selectTerm) {
    return transaction(async trx => {
        const current = await trx.queryOne(`SELECT s.*,j.language,j.project FROM transcription_segments s
            JOIN transcription_jobs j ON j.id=s.job_id AND j.user_id=? AND j.deleted_at IS NULL
            WHERE s.job_id=? AND s.ordinal=? AND s.state='ready' FOR UPDATE OF j,s`, [userId, jobId, ordinal]);
        if (!current) return { missing: true };
        if (current.revision !== expected) return { conflict: true };
        const term = selectTerm(current);
        if (term) {
            await trx.queryOne('SELECT pg_advisory_xact_lock(hashtext(?))', [`transcription-terms:${userId}`]);
            const existing = await trx.queryOne(`SELECT status FROM transcription_terms
                WHERE user_id=? AND project=? AND language=? AND wrong=? AND correct=? FOR UPDATE`,
            [userId, term.project, current.language, term.wrong, term.correct]);
            if (!existing || existing.status === 'disabled') {
                const total = await trx.queryOne("SELECT count(*)::int AS n FROM transcription_terms WHERE user_id=? AND status<>'disabled'", [userId]);
                if (total.n >= 250) return { full: true };
            }
            await trx.execute(`INSERT INTO transcription_terms(user_id,project,language,wrong,correct,status,source_job_id,source_ordinal)
                VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(user_id,project,language,wrong,correct)
                DO UPDATE SET status=CASE WHEN transcription_terms.status='shared' THEN 'shared'
                    WHEN EXCLUDED.status='pending' THEN 'pending' WHEN transcription_terms.status='disabled' THEN 'personal'
                    ELSE transcription_terms.status END, source_job_id=EXCLUDED.source_job_id,source_ordinal=EXCLUDED.source_ordinal,updated_at=NOW()`,
            [userId, term.project, current.language, term.wrong, term.correct, term.status, jobId, ordinal]);
        }
        const updated = await trx.queryOne(`UPDATE transcription_segments SET text=?,revision=revision+1,review_needed=FALSE
            WHERE job_id=? AND ordinal=? RETURNING *`, [nextText, jobId, ordinal]);
        await trx.execute('INSERT INTO transcription_revisions(job_id,ordinal,revision,text) VALUES (?,?,?,?)',
            [jobId, ordinal, updated.revision, nextText]);
        await trx.execute('UPDATE transcription_jobs SET updated_at=NOW() WHERE id=?', [jobId]);
        return { updated };
    });
}

module.exports = { applicable, list, disable, decide, edit, revisions };
