const { normalizePolicyIdentifier, baseIdentifier } = require('./connection-policy');

function clampLimit(value, fallback = 100, max = 1000) {
    const limit = parseInt(value || fallback, 10);
    return Math.max(1, Math.min(Number.isFinite(limit) ? limit : fallback, max));
}

function assertReadonlySql(sql) {
    const text = String(sql || '').trim();
    if (!text) throw new Error('SQL 语句不能为空。');
    const withoutTrailingSemicolon = text.replace(/;\s*$/, '');
    if (withoutTrailingSemicolon.includes(';')) throw new Error('仅允许执行单条 SQL 语句。');
    if (!/^(select|with|show|describe|desc|explain)\b/i.test(withoutTrailingSemicolon)) {
        throw new Error('仅允许执行只读 SQL 查询语句。');
    }
    const scanText = maskSqlLiteralsAndComments(withoutTrailingSemicolon);
    if (/\b(insert|update|delete|drop|alter|create|truncate|merge|grant|revoke|replace|vacuum|attach|detach|copy|call|execute|into|outfile|dumpfile|load_file|for\s+(?:update|share)|lock\s+table)\b/i.test(scanText)
        || /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_export|lo_import|setval|nextval|dblink_exec|dblink_connect|pg_terminate_backend|pg_cancel_backend|pg_sleep)\s*\(/i.test(scanText)) {
        throw new Error('SQL 包含被禁止的写入或管理操作关键字。');
    }
    return withoutTrailingSemicolon;
}

// 只在 SQL 代码区检查危险词，避免字符串内容或注释中的普通文本触发误报。
// 这不是 SQL 解析器；数据库会话级只读设置仍是纵深防御的主控制。
function maskSqlLiteralsAndComments(sql) {
    const source = String(sql || '');
    let output = '';
    let quote = '';
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        const next = source[i + 1] || '';
        if (quote) {
            if (ch === quote && source[i + 1] === quote) {
                output += '  ';
                i += 2;
                continue;
            }
            if (ch === quote) quote = '';
            output += ' ';
            i += 1;
            continue;
        }
        if ((ch === '-' && next === '-') || (ch === '/' && next === '*')) {
            const end = ch === '-' ? source.indexOf('\n', i + 2) : source.indexOf('*/', i + 2);
            const stop = end < 0 ? source.length : (ch === '-' ? end : end + 2);
            output += source.slice(i, stop).replace(/[^\n]/g, ' ');
            i = stop;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
            output += ' ';
            i += 1;
            continue;
        }
        output += ch;
        i += 1;
    }
    return output;
}

// 标识符合法性校验：阻断控制字符（换行、回车、制表、null 字节等）进入 SQL，
// 作为引号转义之外的防御纵深，降低标识符拼接被滥用的风险。
function assertSafeIdentifier(value) {
    if (/[\u0000-\u001F\u007F]/.test(value)) {
        const err = new Error('数据表或字段名包含非法字符。');
        err.status = 400;
        throw err;
    }
    if (value.length > 256) {
        const err = new Error('数据表或字段名超出长度限制。');
        err.status = 400;
        throw err;
    }
    return value;
}

function quoteIdentifier(identifier, quote = '"') {
    const value = String(identifier || '').trim();
    if (!value) throw new Error('标识符不能为空。');
    assertSafeIdentifier(value);
    return `${quote}${value.replace(new RegExp(quote, 'g'), quote + quote)}${quote}`;
}

function quoteSqlIdentifierPart(identifier, dialect) {
    const value = String(identifier || '').trim();
    if (!value) throw new Error('标识符不能为空。');
    assertSafeIdentifier(value);
    if (dialect === 'mysql') return `\`${value.replace(/`/g, '``')}\``;
    if (dialect === 'sqlserver') return `[${value.replace(/]/g, ']]')}]`;
    return quoteIdentifier(value, '"');
}

function quoteSqlIdentifier(identifier, dialect) {
    return String(identifier || '')
        .split('.')
        .map(part => quoteSqlIdentifierPart(part, dialect))
        .join('.');
}

function buildQualifiedTableName({ schema = '', table = '', dialect = 'postgres' }) {
    const cleanTable = String(table || '').trim();
    const cleanSchema = String(schema || '').trim();
    if (!cleanTable) throw new Error('数据表名称不能为空。');
    if (!cleanSchema || dialect === 'sqlite') return quoteSqlIdentifier(cleanTable, dialect);
    return `${quoteSqlIdentifier(cleanSchema, dialect)}.${quoteSqlIdentifier(cleanTable, dialect)}`;
}

function normalizeSqlAlias(value, fallback) {
    const alias = String(value || fallback || '').trim();
    if (!alias) throw new Error('别名不能为空。');
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(alias)) {
        const err = new Error('别名必须以字母或下划线开头，且仅包含字母、数字和下划线。');
        err.status = 400;
        throw err;
    }
    return alias;
}

function defaultSqlAlias(value, fallback) {
    const alias = String(value || '').trim().replace(/[^\w]/g, '_').replace(/^_+/, '').slice(0, 64);
    return /^[A-Za-z_]/.test(alias) ? alias : fallback;
}

function buildGroupCountSql(input = {}, dialect = 'postgres', fallbackSchema = '') {
    const table = String(input.table || '').trim();
    const groupBy = String(input.groupBy || input.group_by || '').trim();
    if (!table) throw new Error('数据表名称不能为空。');
    if (!groupBy) throw new Error('分组字段 groupBy 不能为空。');
    const limit = clampLimit(input.limit, 100);
    const schema = String(input.schema || fallbackSchema || '').trim();
    const countAlias = normalizeSqlAlias(input.countAlias || input.count_alias, 'count');
    const groupAlias = normalizeSqlAlias(input.groupAlias || input.group_alias, defaultSqlAlias(groupBy, 'group_value'));
    const order = String(input.sortOrder || input.sort_order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const tableName = buildQualifiedTableName({ schema, table, dialect });
    const groupIdentifier = quoteSqlIdentifier(groupBy, dialect);
    const groupAliasIdentifier = quoteSqlIdentifier(groupAlias, dialect);
    const countAliasIdentifier = quoteSqlIdentifier(countAlias, dialect);
    const selectPrefix = dialect === 'sqlserver' ? `SELECT TOP (${limit})` : 'SELECT';
    const limitClause = dialect === 'sqlserver' ? '' : `\nLIMIT ${limit}`;
    const sql = [
        `${selectPrefix} ${groupIdentifier} AS ${groupAliasIdentifier}, COUNT(*) AS ${countAliasIdentifier}`,
        `FROM ${tableName}`,
        `GROUP BY ${groupIdentifier}`,
        `ORDER BY ${countAliasIdentifier} ${order}, ${groupAliasIdentifier} ASC${limitClause}`
    ].join('\n');
    return { sql, limit, groupAlias, countAlias, table, groupBy, schema };
}

function applySqlLimit(sql, limit, dialect) {
    const text = String(sql || '').trim();
    // 调用方可多读取一行，用于确认已达到用户配置的返回上限。
    const boundedLimit = clampLimit(limit, 100, 1001);
    if (/^\s*(show|describe|desc|explain)\b/i.test(text)) return text;
    const mysqlLimit = text.match(/\blimit\s+(\d+)\s*,\s*(\d+)\s*$/i);
    if (mysqlLimit && dialect !== 'sqlserver') {
        const bounded = Math.min(Number(mysqlLimit[2]), boundedLimit);
        return `${text.slice(0, mysqlLimit.index)}LIMIT ${mysqlLimit[1]}, ${bounded}`;
    }
    const limitMatch = text.match(/\blimit\s+(\d+)(\s+offset\s+\d+)?\s*$/i);
    if (limitMatch && dialect !== 'sqlserver') {
        const bounded = Math.min(Number(limitMatch[1]), boundedLimit);
        return `${text.slice(0, limitMatch.index)}LIMIT ${bounded}${limitMatch[2] || ''}`.trim();
    }
    const topMatch = text.match(/^(\s*select\s+top\s*)(?:\(\s*(\d+)\s*\)|(\d+\b))/i);
    if (topMatch && dialect === 'sqlserver') {
        const bounded = Math.min(Number(topMatch[2] || topMatch[3]), boundedLimit);
        return `${topMatch[1]}(${bounded})${text.slice(topMatch[0].length)}`;
    }
    if (dialect === 'sqlserver') {
        // SQL Server CTE 必须以分号/;WITH 开始，TOP 需要注入到 CTE 最终 SELECT。
        // 无法可靠定位最终 SELECT 时拒绝执行，避免绕过 max_rows。
        if (/^with\b/i.test(text)) {
            const selectIndex = findTopLevelSelectAfterWith(text);
            if (selectIndex < 0) {
                const err = new Error('SQL Server CTE 查询无法安全应用行数限制，请改写为明确的 SELECT。');
                err.status = 400;
                throw err;
            }
            return `${text.slice(0, selectIndex)}SELECT TOP (${boundedLimit}) ${text.slice(selectIndex + 6).trimStart()}`;
        }
        return text.replace(/^\s*select\s+/i, `SELECT TOP (${boundedLimit}) `);
    }
    return `${text}\nLIMIT ${boundedLimit}`;
}

function findTopLevelSelectAfterWith(sql) {
    let depth = 0;
    let quote = '';
    let lineComment = false;
    let blockComment = false;
    for (let index = 0; index < sql.length; index += 1) {
        const ch = sql[index];
        const next = sql[index + 1];
        if (lineComment) {
            if (ch === '\n' || ch === '\r') lineComment = false;
            continue;
        }
        if (blockComment) {
            if (ch === '*' && next === '/') { blockComment = false; index += 1; }
            continue;
        }
        if (quote) {
            if (ch === quote && sql[index + 1] === quote) { index += 1; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '-' && next === '-') { lineComment = true; index += 1; continue; }
        if (ch === '/' && next === '*') { blockComment = true; index += 1; continue; }
        if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === '(') { depth += 1; continue; }
        if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
        if (depth === 0 && /^select\b/i.test(sql.slice(index))) return index;
    }
    return -1;
}

function hasTableAllowlist(cfg = {}) {
    return Array.isArray(cfg.table_allowlist) && cfg.table_allowlist.length > 0;
}

function hasFieldAllowlist(cfg = {}) {
    return cfg.field_allowlist && typeof cfg.field_allowlist === 'object' && Object.keys(cfg.field_allowlist).length > 0;
}

function defaultPolicySchema(cfg = {}) {
    const configured = normalizePolicyIdentifier(cfg.schema || '');
    if (configured) return configured;
    return String(cfg.database_type || '').toLowerCase() === 'postgres' ? 'public' : '';
}

function isTableAllowed(cfg = {}, table = '') {
    if (!hasTableAllowlist(cfg)) return true;
    const target = normalizePolicyIdentifier(table);
    if (!target) return false;
    return cfg.table_allowlist.some(item => {
        const allowed = normalizePolicyIdentifier(item);
        if (!allowed) return false;
        // A qualified reference must match a qualified policy exactly. This prevents
        // public.users from authorizing private.users with the same base name.
        if (target.includes('.') || allowed.includes('.')) {
            if (target === allowed) return true;
            const defaultSchema = defaultPolicySchema(cfg);
            if (!defaultSchema) return false;
            if (!target.includes('.') && allowed === `${defaultSchema}.${target}`) return true;
            if (!allowed.includes('.') && target === `${defaultSchema}.${allowed}`) return true;
            return false;
        }
        return target === allowed;
    });
}

function assertTableAllowed(cfg = {}, table = '') {
    if (!String(table || '').trim()) return;
    if (!isTableAllowed(cfg, table)) {
        const err = new Error(`数据表 ${table} 不在允许访问的表白名单内。`);
        err.status = 403;
        throw err;
    }
}

function allowedFieldsForTable(cfg = {}, table = '') {
    if (!hasFieldAllowlist(cfg)) return [];
    const fields = cfg.field_allowlist || {};
    const key = normalizePolicyIdentifier(table);
    const base = baseIdentifier(table);
    const values = [
        ...(fields['*'] || []),
        ...(fields[key] || [])
    ];
    if (!key.includes('.')) {
        values.push(...(fields[base] || []));
    } else {
        const defaultSchema = defaultPolicySchema(cfg);
        const [schemaName] = key.split('.');
        if (defaultSchema && schemaName === defaultSchema) values.push(...(fields[base] || []));
    }
    return Array.from(new Set(values.map(normalizePolicyIdentifier).filter(Boolean)));
}

function assertFieldAllowed(cfg = {}, table = '', field = '') {
    if (!hasFieldAllowlist(cfg)) return;
    const allowed = allowedFieldsForTable(cfg, table);
    const target = normalizePolicyIdentifier(field);
    if (!allowed.includes(target) && !allowed.includes(baseIdentifier(field))) {
        const err = new Error(`字段 ${field} 不在 ${table || '当前表'} 的字段白名单内。`);
        err.status = 403;
        throw err;
    }
}

function getTableNameFromRow(row = {}) {
    const schema = row.table_schema || row.schema || row.TABLE_SCHEMA || '';
    const table = row.table_name || row.name || row.TABLE_NAME || row.table || '';
    return schema && table ? `${schema}.${table}` : table;
}

function getColumnNameFromRow(row = {}) {
    return row.column_name || row.name || row.COLUMN_NAME || '';
}

function filterTableRows(rows = [], cfg = {}) {
    const list = Array.isArray(rows) ? rows : [];
    if (!hasTableAllowlist(cfg)) return list;
    return list.filter(row => isTableAllowed(cfg, getTableNameFromRow(row)));
}

function summarizeTableRows(rows = []) {
    const grouped = new Map();
    rows.forEach(row => {
        const type = String(row.table_type || row.type || row.TABLE_TYPE || 'table');
        grouped.set(type, (grouped.get(type) || 0) + 1);
    });
    const resultRows = Array.from(grouped.entries()).map(([type, total]) => ({ type, total }));
    return { total: rows.length, rows: resultRows };
}

function filterDescribeRows(rows = [], cfg = {}, table = '') {
    const list = Array.isArray(rows) ? rows : [];
    if (!hasFieldAllowlist(cfg)) return list;
    const allowed = allowedFieldsForTable(cfg, table);
    return list.filter(row => {
        const column = normalizePolicyIdentifier(getColumnNameFromRow(row));
        return allowed.includes(column) || allowed.includes(baseIdentifier(column));
    });
}

function isSensitiveField(cfg = {}, key = '') {
    const fields = Array.isArray(cfg.sensitive_fields) ? cfg.sensitive_fields : [];
    if (!fields.length) return false;
    const target = normalizePolicyIdentifier(key);
    const targetBase = baseIdentifier(key);
    return fields.some(field => field === target || baseIdentifier(field) === targetBase);
}

function maskSensitiveRows(rows, cfg = {}) {
    if (!Array.isArray(rows) || !(cfg.sensitive_fields || []).length) return rows;
    return rows.map(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
        const masked = {};
        Object.entries(row).forEach(([key, value]) => {
            masked[key] = isSensitiveField(cfg, key) ? '[已脱敏]' : value;
        });
        return masked;
    });
}

function splitTopLevelCsv(text = '') {
    const parts = [];
    let current = '';
    let depth = 0;
    let quote = '';
    String(text || '').split('').forEach(ch => {
        if (quote) {
            current += ch;
            if (ch === quote) quote = '';
            return;
        }
        if (['"', "'", '`'].includes(ch)) {
            quote = ch;
            current += ch;
            return;
        }
        if (ch === '(') depth += 1;
        if (ch === ')') depth = Math.max(0, depth - 1);
        if (ch === ',' && depth === 0) {
            parts.push(current.trim());
            current = '';
            return;
        }
        current += ch;
    });
    if (current.trim()) parts.push(current.trim());
    return parts;
}

const SQL_EXPRESSION_KEYWORDS = new Set([
    'all', 'and', 'any', 'as', 'asc', 'between', 'by', 'case', 'desc', 'distinct',
    'else', 'end', 'false', 'filter', 'from', 'group', 'having', 'in', 'is', 'like',
    'not', 'null', 'on', 'or', 'over', 'partition', 'select', 'then', 'true', 'when',
    'where', 'window', 'with'
]);

function extractExpressionFieldRefs(expression = '') {
    const text = String(expression || '')
        .replace(/'([^']|'')*'/g, ' ')
        .replace(/["`]/g, '');
    const refs = [];
    const pattern = /\b[A-Za-z_][\w$]*(?:\s*\.\s*[A-Za-z_][\w$]*){0,2}\b/g;
    let match;
    while ((match = pattern.exec(text))) {
        const compact = match[0].replace(/\s+/g, '');
        const next = text.slice(pattern.lastIndex).match(/^\s*(.)/)?.[1] || '';
        const parts = compact.split('.');
        if (SQL_EXPRESSION_KEYWORDS.has(compact.toLowerCase()) || next === '(') continue;
        const field = parts[parts.length - 1];
        const qualifier = parts.length > 1 ? parts[parts.length - 2] : '';
        if (!refs.some(ref => ref.field === field && ref.qualifier === qualifier)) refs.push({ field, qualifier });
    }
    return refs;
}

function extractSqlTables(sql = '') {
    const tables = [];
    const text = String(sql || '').replace(/["'`]/g, '');
    const pattern = /\b(?:from|join|describe|desc)\s+([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)/ig;
    let match;
    while ((match = pattern.exec(text))) {
        const value = normalizePolicyIdentifier(match[1]);
        if (value && !tables.includes(value)) tables.push(value);
    }
    const fromBody = text.match(/\bfrom\b([\s\S]*?)(?=\bwhere\b|\bgroup\s+by\b|\border\s+by\b|\bhaving\b|\blimit\b|\boffset\b|\bunion\b|$)/i)?.[1] || '';
    splitTopLevelCsv(fromBody).forEach(source => {
        const candidate = source.trim().match(/^(?:lateral\s+)?([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)/i)?.[1];
        const value = normalizePolicyIdentifier(candidate || '');
        if (value && !tables.includes(value)) tables.push(value);
    });
    return tables;
}

function extractSelectFieldRefs(sql = '') {
    const text = String(sql || '').trim();
    const match = text.match(/^\s*select\s+(.+?)\s+from\s+/is);
    if (!match) return [];
    return splitTopLevelCsv(match[1]).map(item => {
        let withoutAlias = item.replace(/\s+as\s+[A-Za-z_][\w$]*$/i, '').trim();
        // 仅对函数闭合括号后的隐式别名做兼容处理；表达式末尾的真实字段
        // （例如 amount + secret）必须保留并继续经过字段白名单校验。
        const implicitAlias = withoutAlias.match(/^(.*\))\s+[A-Za-z_][\w$]*$/s);
        if (implicitAlias) withoutAlias = implicitAlias[1].trim();
        if (withoutAlias === '*') return { field: '*', qualifier: '', expression: false };
        const wildcardMatch = withoutAlias.match(/^([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)\.\*$/);
        if (wildcardMatch) return { field: '*', qualifier: normalizePolicyIdentifier(wildcardMatch[1]), expression: false };
        const identifierMatch = withoutAlias.match(/^[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*){0,2}$/);
        if (!identifierMatch) return { field: '__expression__', qualifier: '', expression: true, refs: extractExpressionFieldRefs(withoutAlias) };
        const normalized = normalizePolicyIdentifier(identifierMatch[0]);
        const parts = normalized.split('.');
        if (parts[parts.length - 1] === '*') return { field: '*', qualifier: parts[parts.length - 2] || '', expression: false };
        return { field: parts[parts.length - 1], qualifier: parts.length > 1 ? parts[parts.length - 2] : '', expression: false };
    }).filter(Boolean);
}

function extractSelectFields(sql = '') {
    return extractSelectFieldRefs(sql).map(item => item.field);
}

function extractSqlTableRefs(sql = '') {
    const text = String(sql || '').replace(/["'`]/g, '');
    const refs = [];
    const reserved = new Set(['join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'where', 'group', 'order', 'having', 'limit', 'on', 'union']);
    const pattern = /\b(?:from|join)\s+([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)(?:\s+(?:as\s+)?([A-Za-z_][\w$]*))?/ig;
    let match;
    while ((match = pattern.exec(text))) {
        const table = normalizePolicyIdentifier(match[1]);
        const candidateAlias = normalizePolicyIdentifier(match[2] || '');
        const alias = candidateAlias && !reserved.has(candidateAlias) ? candidateAlias : baseIdentifier(table);
        if (table && !refs.some(item => item.table === table && item.alias === alias)) refs.push({ table, alias });
    }
    const fromBody = text.match(/\bfrom\b([\s\S]*?)(?=\bwhere\b|\bgroup\s+by\b|\border\s+by\b|\bhaving\b|\blimit\b|\boffset\b|\bunion\b|$)/i)?.[1] || '';
    splitTopLevelCsv(fromBody).forEach(source => {
        const sourceMatch = source.trim().match(/^(?:lateral\s+)?([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)(?:\s+(?:as\s+)?([A-Za-z_][\w$]*))?/i);
        if (!sourceMatch) return;
        const table = normalizePolicyIdentifier(sourceMatch[1]);
        const candidateAlias = normalizePolicyIdentifier(sourceMatch[2] || '');
        const alias = candidateAlias && !reserved.has(candidateAlias) ? candidateAlias : baseIdentifier(table);
        if (table && !refs.some(item => item.table === table && item.alias === alias)) refs.push({ table, alias });
    });
    return refs;
}

function assertSqlGovernance(sql = '', cfg = {}) {
    const tables = extractSqlTables(sql);
    const refs = extractSqlTableRefs(sql);
    if (hasTableAllowlist(cfg) && /^\s*select\b/i.test(sql) && (tables.length === 0 || /\bfrom\s*\(/i.test(sql))) {
        const err = new Error('表白名单已启用，复杂 SQL 需要改写为能明确识别 FROM/JOIN 表名的查询。');
        err.status = 403;
        throw err;
    }
    tables.forEach(table => assertTableAllowed(cfg, table));
    if (hasFieldAllowlist(cfg)) {
        const fields = extractSelectFieldRefs(sql);
        if (fields.some(item => item.field === '*')) {
            const err = new Error('字段白名单已启用，请使用明确字段名，不能 SELECT *。');
            err.status = 403;
            throw err;
        }
        if (/^\s*select\b/i.test(sql) && fields.length === 0) {
            const err = new Error('字段白名单已启用，复杂 SQL 需要改写为明确列名的 SELECT。');
            err.status = 403;
            throw err;
        }
        fields.forEach(fieldRef => {
            const expressionRefs = fieldRef.expression ? fieldRef.refs : [fieldRef];
            // COUNT(*) and constant-only expressions do not expose a source field.
            if (!expressionRefs.length) return;
            expressionRefs.forEach(expressionRef => {
                const field = expressionRef.field;
                if (/^\d+$/.test(field)) return;
                const matchingRefs = expressionRef.qualifier
                    ? refs.filter(ref => ref.alias === expressionRef.qualifier || baseIdentifier(ref.table) === expressionRef.qualifier)
                    : refs;
                // Unqualified fields are ambiguous in joins. Require them to be allowed
                // by every referenced table; qualified fields must resolve to one table.
                const candidates = matchingRefs.length ? matchingRefs : (expressionRef.qualifier ? [] : refs);
                const allowed = candidates.length
                    ? candidates.every(ref => {
                        try { assertFieldAllowed(cfg, ref.table, field); return true; } catch (e) { return false; }
                    })
                    : allowedFieldsForTable(cfg, '*').includes(normalizePolicyIdentifier(field));
                if (!allowed) {
                    const err = new Error(`字段 ${field} 不在字段白名单内。`);
                    err.status = 403;
                    throw err;
                }
            });
        });
    }
    return { tables };
}

function buildDatabaseCost(cfg = {}, details = {}) {
    const governance = {
        tableAllowlistActive: hasTableAllowlist(cfg),
        fieldAllowlistActive: hasFieldAllowlist(cfg),
        sensitiveMaskingActive: Array.isArray(cfg.sensitive_fields) && cfg.sensitive_fields.length > 0,
        rowPolicyHint: cfg.row_policy_hint || '',
        queryTimeoutMs: cfg.query_timeout_ms || 20000
    };
    if (cfg.sql_cost_estimate === false) return { governance };
    return {
        governance,
        cost: {
            operation: details.operation || 'query',
            databaseType: cfg.database_type,
            tables: details.tables || [],
            fields: details.fields || [],
            limit: details.limit || cfg.max_rows || 100,
            boundedByLimit: true,
            estimate: '轻量估算：实际扫描成本取决于数据库执行计划、索引和过滤条件。'
        }
    };
}

module.exports = {
    clampLimit,
    assertReadonlySql,
    assertSafeIdentifier,
    quoteIdentifier,
    quoteSqlIdentifierPart,
    quoteSqlIdentifier,
    buildQualifiedTableName,
    normalizeSqlAlias,
    defaultSqlAlias,
    buildGroupCountSql,
    applySqlLimit,
    hasTableAllowlist,
    hasFieldAllowlist,
    isTableAllowed,
    assertTableAllowed,
    allowedFieldsForTable,
    assertFieldAllowed,
    getTableNameFromRow,
    getColumnNameFromRow,
    filterTableRows,
    summarizeTableRows,
    filterDescribeRows,
    isSensitiveField,
    maskSensitiveRows,
    splitTopLevelCsv,
    extractSqlTables,
    extractSqlTableRefs,
    extractSelectFieldRefs,
    extractSelectFields,
    assertSqlGovernance,
    buildDatabaseCost
};
