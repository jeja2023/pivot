'use strict';

const { query } = require('../db/client');

async function readPage(standard, native, drafts, page, limit) {
    const masterKeys = drafts.map(({ id, favorite, updatedAt }) => ({ id, favorite, updated_at: updatedAt }));
    return query(`
        WITH matches AS (
            SELECT 'standard' AS kind, d.client_id AS id, d.id AS row_id, d.updated_at,
                (pf.presentation_id IS NOT NULL) AS favorite,
                jsonb_build_object('owner_username',owner.username,'owner_nickname',owner.nickname,
                    'collaborator_role',pc.role,'is_owner',d.owner_user_id=?) AS details
            ${standard.sql}
            ${native ? `UNION ALL
                SELECT 'native',n.id::text,NULL,n.updated_at,false,to_jsonb(n) FROM (${native.sql}) n` : ''}
            UNION ALL
            SELECT 'master',m.id,NULL,m.updated_at,m.favorite,NULL
            FROM jsonb_to_recordset(?::jsonb) AS m(id text, updated_at timestamptz, favorite boolean)
        ), bounds AS (
            SELECT count(*)::int AS total, LEAST(?::bigint,GREATEST(1,ceil(count(*)::numeric/?::int)))::int AS page
            FROM matches
        ), selected AS (
            SELECT * FROM matches ORDER BY favorite DESC,updated_at DESC,kind,row_id DESC NULLS LAST,id DESC
            LIMIT ? OFFSET (SELECT (page::bigint-1)*? FROM bounds)
        )
        SELECT bounds.total,bounds.page,s.kind,s.id,
            CASE WHEN d.id IS NULL THEN s.details ELSE to_jsonb(d)||s.details||jsonb_build_object('favorite',s.favorite) END AS row
        FROM bounds LEFT JOIN selected s ON true LEFT JOIN presentation_documents d ON d.id=s.row_id
        ORDER BY s.favorite DESC,s.updated_at DESC,s.kind,s.row_id DESC NULLS LAST,s.id DESC
    `, [standard.userId, ...standard.params, ...(native?.params || []), JSON.stringify(masterKeys), page, limit, limit, limit]);
}

module.exports = { readPage };
