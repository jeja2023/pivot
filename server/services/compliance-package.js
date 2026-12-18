const { Buffer } = require('node:buffer');
const { transaction } = require('../db/client');
const { normalizePriceCurrency } = require('./model-costs');

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let j = 0; j < 8; j += 1) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let crc = 0xffffffff;
    for (const byte of buffer) {
        crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
    const year = Math.max(date.getFullYear(), 1980);
    const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
    const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    return { dosDate, dosTime };
}

function archiveWriter() {
    const centralParts = [];
    let offset = 0;
    const { dosDate, dosTime } = dosDateTime();

    function entryParts(entry) {
        const name = Buffer.from(String(entry.name || '').replace(/\\/g, '/'), 'utf8');
        const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content || ''), 'utf8');
        const checksum = crc32(content);

        const local = Buffer.alloc(30 + name.length);
        let p = 0;
        local.writeUInt32LE(0x04034b50, p); p += 4;
        local.writeUInt16LE(20, p); p += 2;
        local.writeUInt16LE(0x0800, p); p += 2;
        local.writeUInt16LE(0, p); p += 2;
        local.writeUInt16LE(dosTime, p); p += 2;
        local.writeUInt16LE(dosDate, p); p += 2;
        local.writeUInt32LE(checksum, p); p += 4;
        local.writeUInt32LE(content.length, p); p += 4;
        local.writeUInt32LE(content.length, p); p += 4;
        local.writeUInt16LE(name.length, p); p += 2;
        local.writeUInt16LE(0, p); p += 2;
        name.copy(local, p);


        const central = Buffer.alloc(46 + name.length);
        p = 0;
        central.writeUInt32LE(0x02014b50, p); p += 4;
        central.writeUInt16LE(20, p); p += 2;
        central.writeUInt16LE(20, p); p += 2;
        central.writeUInt16LE(0x0800, p); p += 2;
        central.writeUInt16LE(0, p); p += 2;
        central.writeUInt16LE(dosTime, p); p += 2;
        central.writeUInt16LE(dosDate, p); p += 2;
        central.writeUInt32LE(checksum, p); p += 4;
        central.writeUInt32LE(content.length, p); p += 4;
        central.writeUInt32LE(content.length, p); p += 4;
        central.writeUInt16LE(name.length, p); p += 2;
        central.writeUInt16LE(0, p); p += 2;
        central.writeUInt16LE(0, p); p += 2;
        central.writeUInt16LE(0, p); p += 2;
        central.writeUInt16LE(0, p); p += 2;
        central.writeUInt32LE(0, p); p += 4;
        central.writeUInt32LE(offset, p); p += 4;
        name.copy(central, p);
        centralParts.push(central);

        offset += local.length + content.length;
        if (offset >= 0xffffffff || centralParts.length >= 65535) throw Object.assign(new Error('导出包过大，请缩小日期范围后重试。'), { status: 413, code: 'EXPORT_TOO_LARGE' });
        return [local, content];
    }
    function finish() {
        const centralSize = centralParts.reduce((sum, item) => sum + item.length, 0);
        const eocd = Buffer.alloc(22);
        let p = 0;
        eocd.writeUInt32LE(0x06054b50, p); p += 4;
        eocd.writeUInt16LE(0, p); p += 2;
        eocd.writeUInt16LE(0, p); p += 2;
        eocd.writeUInt16LE(centralParts.length, p); p += 2;
        eocd.writeUInt16LE(centralParts.length, p); p += 2;
        eocd.writeUInt32LE(centralSize, p); p += 4;
        eocd.writeUInt32LE(offset, p);
        return Buffer.concat([...centralParts, eocd]);
    }
    return { entryParts, finish };
}

function buildZipArchive(entries) {
    const writer = archiveWriter();
    return Buffer.concat([...entries.flatMap(writer.entryParts), writer.finish()]);
}

function sources(filters) {
    const { dates, auditActorSql } = require('../repositories/audit-records');
    const actor = auditActorSql('al');
    const { tokenUsageSubquery, balancedInputSql, balancedOutputSql, usageCostSql } = require('./admin-stats-service');
    const { start, end } = dates(filters);
    const params = [start, end].filter(Boolean);
    function range(column) {
        return [start && `${column} >= (?::date::timestamp AT TIME ZONE 'Asia/Shanghai')`,
            end && `${column} < ((?::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')`].filter(Boolean).join(' AND ') || 'TRUE';
    }
    const usage = tokenUsageSubquery(range('created_at'));
    return [
        {
            name: 'sessions',
            headers: ['Session ID','User','Nickname','Title','Tags','Messages','Attachments','Is Pinned','Is Archived','Deleted At','Created At','Updated At'],
            sql: `SELECT s.id,COALESCE(NULLIF(u.deleted_username,''),u.username) AS username,u.nickname,s.title,s.tags,
                (SELECT COUNT(*) FROM messages m WHERE m.session_id=s.id) AS messages,
                (SELECT COUNT(*) FROM attachments a WHERE a.session_id=s.id) AS attachments,
                s.is_pinned,s.is_archived,s.deleted_at,s.created_at,s.updated_at FROM sessions s
                LEFT JOIN users u ON u.id=s.user_id WHERE ${range('s.created_at')}
                ${filters.includeDeleted === true ? '' : 'AND s.deleted_at IS NULL'} ORDER BY COALESCE(s.updated_at,s.created_at) DESC,s.id DESC`
        },
        {
            name: 'audit_logs',
            headers: ['ID','Timestamp','User','IP','Action','Details','Module','Source','Result','Request ID','Operation ID','Run ID','Object Type','Object ID','Reason','Duration Ms','Actor Type','Initiator ID','Unit','Code','Settings Visit ID','Changes','Time Source'],
            sql: `SELECT al.id,al.timestamp,COALESCE(NULLIF(u.deleted_username,''),u.username) AS username,al.ip_address,al.action,${actor.details} AS details,
                al.audit_meta->>'module' AS module,al.audit_meta->>'source' AS source,al.audit_meta->>'result' AS result,
                al.audit_meta->>'requestId' AS request_id,al.audit_meta->>'operationId' AS operation_id,al.audit_meta->>'runId' AS run_id,
                al.audit_meta->>'objectType' AS object_type,al.audit_meta->>'objectId' AS object_id,al.audit_meta->>'reason' AS reason,
                al.audit_meta->>'durationMs' AS duration_ms,al.audit_meta->>'actorType' AS actor_type,al.audit_meta->>'initiatorId' AS initiator_id,
                COALESCE(NULLIF((${actor.meta})->>'unit',''),u.unit) AS unit,al.audit_meta->>'code' AS code,
                al.audit_meta->>'visitId' AS visit_id,al.audit_meta->>'changes' AS changes,
                CASE WHEN al.timestamp IS NULL THEN 'unknown' ELSE al.audit_meta->>'timeSource' END AS time_source
                FROM audit_logs al ${actor.join} WHERE ${range('al.timestamp')}
                ORDER BY al.timestamp DESC NULLS LAST, al.id DESC`
        },
        {
            name: 'usage_details',
            headers: ['Time','User','Nickname','Model','Role','Input Tokens','Output Tokens','Total Tokens','Source'],
            sql: `SELECT usage.created_at,COALESCE(NULLIF(u.deleted_username,''),u.username) AS username,u.nickname,md.name AS model_name,
                usage.role,${balancedInputSql('usage')} AS input_tokens,${balancedOutputSql('usage')} AS output_tokens,
                usage.token_count,usage.usage_source FROM (${usage}) usage JOIN users u ON u.id=usage.user_id
                LEFT JOIN models md ON md.id=usage.model_id ORDER BY usage.created_at DESC,usage.usage_source DESC,usage.id DESC`
        },
        {
            name: 'model_costs',
            headers: ['Model ID','Model Name','Upstream Model','计价币种','Input Price / 1M','Output Price / 1M','Input Tokens','Output Tokens','Total Tokens','Estimated Cost'],
            sql: `SELECT md.id,md.name,md.model_name,md.price_currency,COALESCE(md.input_price_per_million,0) AS input_price,
                COALESCE(md.output_price_per_million,0) AS output_price,COALESCE(SUM(${balancedInputSql('usage')}),0) AS input_tokens,
                COALESCE(SUM(${balancedOutputSql('usage')}),0) AS output_tokens,COALESCE(SUM(usage.token_count),0) AS total_tokens,
                COALESCE(SUM(${usageCostSql('usage','md')}),0) AS estimated_cost
                FROM models md LEFT JOIN (${usage}) usage ON usage.model_id=md.id GROUP BY md.id ORDER BY estimated_cost DESC,md.id`
        }
    ].map(item => ({ ...item, params: item.name === 'usage_details' || item.name === 'model_costs' ? [...params, ...params] : params }));
}

// 每一分卷都保留表头和独立摘要。完成游标后才写入清单和目录，异常不能交付半个有效压缩包。
async function writeCompliancePackage(trx, { escapeCsvCell, generatedAt, filters = {} }, consume) {
    const { createHash } = require('node:crypto');
    const { readCursor, dates } = require('../repositories/audit-records');
    const writer = archiveWriter();
    const manifest = { generatedAt, filters: { ...dates(filters), includeDeleted: filters.includeDeleted === true },
        files: [], datasets: [], complete: false };
    async function appendZipEntry(name, content) {
        for (const part of writer.entryParts({ name, content })) await consume(part);
    }
    for (const source of sources(filters)) {
        const headline = '\uFEFF' + source.headers.map(escapeCsvCell).join(',') + '\n';
        let buffers = [headline], bytes = Buffer.byteLength(headline), part = 0, rows = 0, written = 0;
        async function finishCsvPart() {
            const name = source.name + (part ? '-' + (part + 1) : '') + '.csv';
            const content = Buffer.from(buffers.join(''));
            await appendZipEntry(name, content);
            manifest.files.push({ name, bytes: content.length, rows, part: ++part, sha256: createHash('sha256').update(content).digest('hex') });
            written += rows;
            buffers = [headline]; bytes = Buffer.byteLength(headline); rows = 0;
        }
        const matched = await readCursor(trx, source.sql, source.params, async batch => {
            for (const row of batch) {
                if (source.name === 'model_costs') row.price_currency = normalizePriceCurrency(row.price_currency);
                const line = Object.values(row).map(value => escapeCsvCell(value ?? '')).join(',') + '\n';
                const length = Buffer.byteLength(line);
                if (rows && (bytes + length > 8 * 1024 * 1024 || rows >= 100000)) await finishCsvPart();
                buffers.push(line); bytes += length; rows++;
            }
        });
        await finishCsvPart();
        if (matched !== written) throw new Error('导出条数核对不一致。');
        manifest.datasets.push({ name: source.name, matched, written, parts: part });
    }
    manifest.complete = true;
    await appendZipEntry('manifest.json', JSON.stringify(manifest, null, 2));
    await consume(writer.finish());
    return manifest;
}

async function buildComplianceAuditPackage(options) {
    const parts = [];
    await transaction(async trx => {
        await trx.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await writeCompliancePackage(trx, options, part => parts.push(part));
    });
    return Buffer.concat(parts);
}

module.exports = { buildComplianceAuditPackage, writeCompliancePackage, buildZipArchive, crc32 };
