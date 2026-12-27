'use strict';

const { normalizePolicyIdentifier, baseIdentifier } = require('./connection-policy');

const SQL_CLAUSE_STOP_WORDS = new Set([
    'where', 'group', 'order', 'having', 'limit', 'offset', 'fetch',
    'union', 'intersect', 'except', 'for', 'window', 'qualify', 'into'
]);

const TABLE_ALIAS_STOP_WORDS = new Set([
    'on', 'using', 'where', 'group', 'order', 'having', 'limit', 'offset', 'fetch',
    'union', 'intersect', 'except', 'join', 'inner', 'left', 'right', 'full', 'cross',
    'natural', 'outer', 'lateral', 'set', 'values', 'select', 'from', 'as', 'for', 'window'
]);

const NON_COLUMN_KEYWORDS = new Set([
    'all', 'and', 'any', 'as', 'asc', 'between', 'by', 'case', 'cast', 'collate',
    'cross', 'current_date', 'current_time', 'current_timestamp', 'current_user',
    'default', 'desc', 'distinct', 'else', 'end', 'escape', 'except', 'exists',
    'extract', 'false', 'fetch', 'filter', 'first', 'following', 'for', 'from',
    'full', 'group', 'having', 'ilike', 'in', 'inner', 'intersect', 'interval',
    'is', 'join', 'last', 'lateral', 'leading', 'left', 'like', 'limit', 'natural',
    'next', 'not', 'null', 'nulls', 'offset', 'on', 'only', 'or', 'order', 'outer',
    'over', 'partition', 'preceding', 'range', 'recursive', 'regexp', 'right',
    'rlike', 'row', 'rows', 'select', 'similar', 'some', 'then', 'to', 'top',
    'trailing', 'true', 'unbounded', 'union', 'using', 'when', 'where', 'window',
    'with', 'within', 'year', 'month', 'day', 'hour', 'minute', 'second', 'epoch',
    'int', 'integer', 'bigint', 'smallint', 'tinyint', 'numeric', 'decimal',
    'float', 'double', 'real', 'boolean', 'bool', 'text', 'varchar', 'char',
    'character', 'varying', 'date', 'time', 'timestamp', 'timestamptz', 'json',
    'jsonb', 'uuid', 'bytea', 'nvarchar', 'nchar', 'datetime', 'datetime2',
    'signed', 'unsigned', 'binary'
]);

function sqlSyntaxError(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    return err;
}

function matchDollarTag(source, start) {
    if (source[start] !== '$') return '';
    const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(source.slice(start));
    return match ? match[0] : '';
}

function unquoteIdentifierToken(raw) {
    if (!raw) return '';
    const first = raw[0];
    const last = raw[raw.length - 1];
    if (first === '"' && last === '"') return raw.slice(1, -1).replace(/""/g, '"');
    if (first === '`' && last === '`') return raw.slice(1, -1).replace(/``/g, '`');
    if (first === '[' && last === ']') return raw.slice(1, -1).replace(/\]\]/g, ']');
    return raw;
}

// 统一 SQL 词法扫描器：严格拦截条件注释、未闭合注释/字面量与反斜杠引号转义歧义，
// 确保关键字拦截、表/字段白名单和脱敏校验基于同一套无注释 token 视图运行。
function lexSql(sql) {
    const source = String(sql || '');
    const tokens = [];
    let codeOnly = '';
    let withoutComments = '';
    let i = 0;

    while (i < source.length) {
        const ch = source[i];
        const next = source[i + 1] || '';

        if (/\s/.test(ch)) {
            codeOnly += ch;
            withoutComments += ch;
            i += 1;
            continue;
        }

        // 单行注释 -- 或 MySQL # 注释
        if ((ch === '-' && next === '-') || ch === '#') {
            const end = source.indexOf('\n', i + (ch === '#' ? 1 : 2));
            const stop = end < 0 ? source.length : end;
            const spaces = ' '.repeat(stop - i);
            codeOnly += spaces;
            withoutComments += spaces;
            i = stop;
            continue;
        }

        // 块注释 /* ... */；明确禁止 MySQL 可执行条件注释 /*! 与优化器提示 /*+
        if (ch === '/' && next === '*') {
            const third = source[i + 2] || '';
            if (third === '!' || third === '+') {
                throw sqlSyntaxError('SQL 包含被禁止的条件注释或执行提示注释。');
            }
            const end = source.indexOf('*/', i + 2);
            if (end < 0) {
                throw sqlSyntaxError('SQL 包含未闭合的块注释。');
            }
            const stop = end + 2;
            const masked = source.slice(i, stop).replace(/[^\n]/g, ' ');
            codeOnly += masked;
            withoutComments += masked;
            i = stop;
            continue;
        }

        // PostgreSQL Dollar-Quoting 字符串：$$...$$ 或 $tag$...$tag$
        if (ch === '$') {
            const tag = matchDollarTag(source, i);
            if (tag) {
                const closeAt = source.indexOf(tag, i + tag.length);
                if (closeAt < 0) {
                    throw sqlSyntaxError('SQL 包含未闭合的美元符号字符串字面量。');
                }
                const stop = closeAt + tag.length;
                const raw = source.slice(i, stop);
                tokens.push({ type: 'string', value: raw, raw, start: i, end: stop });
                codeOnly += raw.replace(/[^\n]/g, ' ');
                withoutComments += raw;
                i = stop;
                continue;
            }
        }

        // 单引号字符串字面量（含 E'...' / N'...' / X'...'）
        if (ch === "'" || ((ch === 'E' || ch === 'e' || ch === 'N' || ch === 'n' || ch === 'B' || ch === 'b' || ch === 'X' || ch === 'x') && next === "'")) {
            const prefixLen = ch === "'" ? 0 : 1;
            let cursor = i + prefixLen + 1;
            let closed = false;
            while (cursor < source.length) {
                const cur = source[cursor];
                // 禁止单引号字符串内使用反斜杠转义引号，消除 MySQL 与标准 SQL 的词法解析差异。
                if (cur === '\\' && source[cursor + 1] === "'") {
                    throw sqlSyntaxError("SQL 字符串字面量不允许使用反斜杠转义引号，请改用标准双单引号（''）。");
                }
                if (cur === '\\' && source[cursor + 1] === '\\') {
                    cursor += 2;
                    continue;
                }
                if (cur === "'") {
                    if (source[cursor + 1] === "'") {
                        cursor += 2;
                        continue;
                    }
                    cursor += 1;
                    closed = true;
                    break;
                }
                cursor += 1;
            }
            if (!closed) {
                throw sqlSyntaxError('SQL 包含未闭合的字符串字面量。');
            }
            const raw = source.slice(i, cursor);
            tokens.push({ type: 'string', value: raw, raw, start: i, end: cursor });
            codeOnly += raw.replace(/[^\n]/g, ' ');
            withoutComments += raw;
            i = cursor;
            continue;
        }

        // 引号标识符："..."、`...`、[...]
        if (ch === '"' || ch === '`' || ch === '[') {
            const closeChar = ch === '[' ? ']' : ch;
            let cursor = i + 1;
            let closed = false;
            while (cursor < source.length) {
                if (source[cursor] === closeChar) {
                    if (source[cursor + 1] === closeChar) {
                        cursor += 2;
                        continue;
                    }
                    cursor += 1;
                    closed = true;
                    break;
                }
                cursor += 1;
            }
            if (!closed) {
                throw sqlSyntaxError('SQL 包含未闭合的引号标识符。');
            }
            const raw = source.slice(i, cursor);
            const unquoted = unquoteIdentifierToken(raw);
            tokens.push({ type: 'ident', quoted: true, value: unquoted, lower: unquoted.toLowerCase(), raw, start: i, end: cursor });
            codeOnly += raw;
            withoutComments += raw;
            i = cursor;
            continue;
        }

        // 数字字面量
        if (/[0-9]/.test(ch)) {
            let cursor = i + 1;
            while (cursor < source.length && /[0-9._eE+-]/.test(source[cursor])) {
                if ((source[cursor] === '+' || source[cursor] === '-') && !/[eE]/.test(source[cursor - 1])) break;
                cursor += 1;
            }
            const raw = source.slice(i, cursor);
            tokens.push({ type: 'number', value: raw, raw, start: i, end: cursor });
            codeOnly += raw;
            withoutComments += raw;
            i = cursor;
            continue;
        }

        // 裸标识符或关键字
        if (/[A-Za-z_]/.test(ch)) {
            let cursor = i + 1;
            while (cursor < source.length && /[A-Za-z0-9_$]/.test(source[cursor])) cursor += 1;
            const raw = source.slice(i, cursor);
            tokens.push({ type: 'word', quoted: false, value: raw, lower: raw.toLowerCase(), raw, start: i, end: cursor });
            codeOnly += raw;
            withoutComments += raw;
            i = cursor;
            continue;
        }

        // 符号
        const tokenTypeMap = {
            '(': 'lparen',
            ')': 'rparen',
            ',': 'comma',
            '.': 'dot',
            '*': 'star',
            ';': 'semicolon'
        };
        const type = tokenTypeMap[ch] || 'punct';
        tokens.push({ type, value: ch, lower: ch, raw: ch, start: i, end: i + 1 });
        codeOnly += ch;
        withoutComments += ch;
        i += 1;
    }

    return { tokens, codeOnly, withoutComments };
}

function isIdentToken(token) {
    return Boolean(token && (token.type === 'word' || token.type === 'ident'));
}

function readQualifiedName(tokens, startIndex) {
    if (!isIdentToken(tokens[startIndex])) return null;
    const parts = [tokens[startIndex].value];
    let nextIndex = startIndex + 1;
    while (tokens[nextIndex]?.type === 'dot' && (isIdentToken(tokens[nextIndex + 1]) || tokens[nextIndex + 1]?.type === 'star')) {
        if (tokens[nextIndex + 1].type === 'star') {
            parts.push('*');
            nextIndex += 2;
            break;
        }
        parts.push(tokens[nextIndex + 1].value);
        nextIndex += 2;
    }
    return {
        parts,
        normalized: parts.map(part => (part === '*' ? '*' : normalizePolicyIdentifier(part))).join('.'),
        endIndex: nextIndex
    };
}

function collectCteDefinitions(tokens) {
    const cteNames = new Set();
    for (let i = 0; i < tokens.length; i += 1) {
        if (tokens[i].type !== 'word' || tokens[i].lower !== 'with') continue;
        let cursor = i + 1;
        if (tokens[cursor]?.type === 'word' && tokens[cursor].lower === 'recursive') cursor += 1;
        while (cursor < tokens.length && isIdentToken(tokens[cursor])) {
            const cteName = normalizePolicyIdentifier(tokens[cursor].value);
            cursor += 1;
            // 可选的 CTE 列名列表：WITH cte(a, b) AS (...)
            if (tokens[cursor]?.type === 'lparen') {
                let depth = 1;
                cursor += 1;
                while (cursor < tokens.length && depth > 0) {
                    if (tokens[cursor].type === 'lparen') depth += 1;
                    else if (tokens[cursor].type === 'rparen') depth -= 1;
                    cursor += 1;
                }
            }
            if (tokens[cursor]?.type !== 'word' || tokens[cursor].lower !== 'as') break;
            cursor += 1;
            if (tokens[cursor]?.type === 'word' && ['materialized', 'not'].includes(tokens[cursor].lower)) {
                cursor += tokens[cursor].lower === 'not' && tokens[cursor + 1]?.lower === 'materialized' ? 2 : 1;
            }
            if (tokens[cursor]?.type !== 'lparen') break;
            if (cteName) cteNames.add(cteName);
            let depth = 1;
            cursor += 1;
            while (cursor < tokens.length && depth > 0) {
                if (tokens[cursor].type === 'lparen') depth += 1;
                else if (tokens[cursor].type === 'rparen') depth -= 1;
                cursor += 1;
            }
            if (tokens[cursor]?.type === 'comma') {
                cursor += 1;
                continue;
            }
            break;
        }
    }
    return cteNames;
}

function extractTableSourcesFromTokens(tokens) {
    const cteNames = collectCteDefinitions(tokens);
    const refs = [];
    const tableAliases = new Set(cteNames);

    const registerTable = (name, alias = '') => {
        const normalized = normalizePolicyIdentifier(name);
        if (!normalized || cteNames.has(normalized)) return;
        const cleanAlias = alias && !TABLE_ALIAS_STOP_WORDS.has(alias.toLowerCase())
            ? normalizePolicyIdentifier(alias)
            : baseIdentifier(normalized);
        if (cleanAlias) tableAliases.add(cleanAlias);
        tableAliases.add(baseIdentifier(normalized));
        tableAliases.add(normalized);
        if (!refs.some(item => item.table === normalized && item.alias === cleanAlias)) {
            refs.push({ table: normalized, alias: cleanAlias });
        }
    };

    const readOptionalAlias = (index) => {
        let cursor = index;
        if (tokens[cursor]?.type === 'word' && tokens[cursor].lower === 'as') {
            cursor += 1;
            if (isIdentToken(tokens[cursor])) return { alias: tokens[cursor].value, nextIndex: cursor + 1 };
            return { alias: '', nextIndex: index };
        }
        if (isIdentToken(tokens[cursor]) && !TABLE_ALIAS_STOP_WORDS.has(tokens[cursor].lower)) {
            return { alias: tokens[cursor].value, nextIndex: cursor + 1 };
        }
        return { alias: '', nextIndex: index };
    };

    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok.type !== 'word') continue;

        if (tok.lower === 'describe' || tok.lower === 'desc') {
            // 跳过 ORDER BY col DESC 中的 DESC
            if (i === 0 || (tokens[i - 1]?.type === 'word' && tokens[i - 1].lower === 'explain')) {
                const qualified = readQualifiedName(tokens, i + 1);
                if (qualified && !qualified.normalized.endsWith('*')) {
                    registerTable(qualified.normalized);
                }
            }
            continue;
        }

        if (tok.lower === 'join') {
            let cursor = i + 1;
            if (tokens[cursor]?.type === 'word' && tokens[cursor].lower === 'lateral') cursor += 1;
            if (tokens[cursor]?.type === 'lparen') continue;
            const qualified = readQualifiedName(tokens, cursor);
            if (qualified && !qualified.normalized.endsWith('*')) {
                const { alias } = readOptionalAlias(qualified.endIndex);
                registerTable(qualified.normalized, alias);
            }
            continue;
        }

        if (tok.lower === 'from') {
            // 排除 EXTRACT(field FROM expr) 与 TRIM(... FROM expr) 中的 FROM
            if (i > 0) {
                let lookback = i - 1;
                let depth = 0;
                let insideExtract = false;
                while (lookback >= 0) {
                    if (tokens[lookback].type === 'rparen') depth += 1;
                    else if (tokens[lookback].type === 'lparen') {
                        if (depth === 0) {
                            const fn = tokens[lookback - 1];
                            if (fn?.type === 'word' && ['extract', 'trim', 'substring', 'overlay'].includes(fn.lower)) {
                                insideExtract = true;
                            }
                            break;
                        }
                        depth -= 1;
                    }
                    lookback -= 1;
                }
                if (insideExtract) continue;
            }

            let cursor = i + 1;
            let depth = 0;
            while (cursor < tokens.length) {
                const cur = tokens[cursor];
                if (depth === 0) {
                    if (cur.type === 'rparen' || cur.type === 'semicolon') break;
                    if (cur.type === 'word' && SQL_CLAUSE_STOP_WORDS.has(cur.lower)) break;
                    if (cur.type === 'word' && ['join', 'inner', 'left', 'right', 'full', 'cross', 'natural', 'outer', 'on', 'using'].includes(cur.lower)) {
                        // JOIN 项交由主循环处理，但仍允许后续逗号项（若无嵌套）停止在 JOIN 处
                        break;
                    }
                    if (cur.type === 'word' && cur.lower === 'lateral') {
                        cursor += 1;
                        continue;
                    }
                    if (cur.type === 'lparen') {
                        depth += 1;
                        cursor += 1;
                        continue;
                    }
                    if (isIdentToken(cur)) {
                        const qualified = readQualifiedName(tokens, cursor);
                        if (qualified && tokens[qualified.endIndex]?.type !== 'lparen' && !qualified.normalized.endsWith('*')) {
                            const { alias, nextIndex } = readOptionalAlias(qualified.endIndex);
                            registerTable(qualified.normalized, alias);
                            cursor = nextIndex;
                            if (tokens[cursor]?.type === 'comma') cursor += 1;
                            continue;
                        }
                    }
                } else {
                    if (cur.type === 'lparen') depth += 1;
                    else if (cur.type === 'rparen') {
                        depth -= 1;
                        if (depth === 0) {
                            const { alias, nextIndex } = readOptionalAlias(cursor + 1);
                            if (alias) tableAliases.add(normalizePolicyIdentifier(alias));
                            cursor = nextIndex;
                            if (tokens[cursor]?.type === 'comma') cursor += 1;
                            continue;
                        }
                    }
                }
                cursor += 1;
            }
        }
    }

    return { refs, tables: [...new Set(refs.map(item => item.table))], cteNames, tableAliases };
}

function splitTokensByTopLevelComma(slice) {
    const items = [];
    let current = [];
    let depth = 0;
    for (const token of slice) {
        if (token.type === 'lparen') depth += 1;
        else if (token.type === 'rparen') depth = Math.max(0, depth - 1);
        if (token.type === 'comma' && depth === 0) {
            if (current.length) items.push(current);
            current = [];
            continue;
        }
        current.push(token);
    }
    if (current.length) items.push(current);
    return items;
}

function extractColumnRefsFromTokenSlice(slice, { tableAliases = new Set(), outputAliases = new Set(), allowCastTypes = true } = {}) {
    const refs = [];
    for (let i = 0; i < slice.length; i += 1) {
        const tok = slice[i];
        if (!isIdentToken(tok)) continue;
        // 跳过类型转换语法 `::type` 后的类型名
        if (allowCastTypes && i >= 2 && slice[i - 1]?.value === ':' && slice[i - 2]?.value === ':') continue;
        // 跳过 CAST(x AS type) 中 AS 后的类型名
        if (i >= 1 && slice[i - 1]?.type === 'word' && slice[i - 1].lower === 'as') continue;
        // 跳过点号右侧被前序限定名已消费的部分
        if (i >= 1 && slice[i - 1]?.type === 'dot') continue;

        const qualified = readQualifiedName(slice, i);
        if (!qualified) continue;
        const nextTok = slice[qualified.endIndex];
        // 函数调用名（如 SUM(...), COUNT(...), pg_schema.fn(...)）不作为列引用
        if (nextTok?.type === 'lparen') {
            i = qualified.endIndex - 1;
            continue;
        }
        if (qualified.parts.includes('*')) {
            i = qualified.endIndex - 1;
            continue;
        }
        if (qualified.parts.length === 1) {
            const lower = qualified.parts[0].toLowerCase();
            if (!tok.quoted && NON_COLUMN_KEYWORDS.has(lower)) continue;
            if (outputAliases.has(lower) || tableAliases.has(lower)) continue;
            const field = normalizePolicyIdentifier(qualified.parts[0]);
            if (field && !refs.some(item => item.field === field && item.qualifier === '')) {
                refs.push({ field, qualifier: '' });
            }
        } else {
            const field = normalizePolicyIdentifier(qualified.parts[qualified.parts.length - 1]);
            const qualifier = normalizePolicyIdentifier(qualified.parts.slice(0, -1).join('.'));
            if (field && !refs.some(item => item.field === field && item.qualifier === qualifier)) {
                refs.push({ field, qualifier });
            }
            i = qualified.endIndex - 1;
        }
    }
    return refs;
}

function parseSelectProjectionItem(itemTokens, { tableAliases = new Set() } = {}) {
    if (!itemTokens.length) return null;
    let working = itemTokens;
    let alias = '';
    // 检查末尾显式 `AS alias`
    if (working.length >= 3 && working[working.length - 2]?.type === 'word' && working[working.length - 2].lower === 'as' && isIdentToken(working[working.length - 1])) {
        alias = normalizePolicyIdentifier(working[working.length - 1].value);
        working = working.slice(0, -2);
    } else if (working.length >= 2 && isIdentToken(working[working.length - 1]) && !NON_COLUMN_KEYWORDS.has(working[working.length - 1].lower)) {
        const prev = working[working.length - 2];
        // 识别 `col alias`、`t.col alias` 或 `expr) alias` 形式的隐式别名
        const prevEndsExpr = prev.type === 'rparen' || prev.type === 'string' || prev.type === 'number' || isIdentToken(prev);
        if (prevEndsExpr && prev.type !== 'dot' && !(prev.type === 'word' && NON_COLUMN_KEYWORDS.has(prev.lower))) {
            alias = normalizePolicyIdentifier(working[working.length - 1].value);
            working = working.slice(0, -1);
        }
    }

    if (working.length === 1 && working[0].type === 'star') {
        return { wildcard: true, qualifier: '', simpleColumn: null, alias: '', refs: [] };
    }
    const qualified = readQualifiedName(working, 0);
    if (qualified && qualified.endIndex === working.length) {
        if (qualified.parts[qualified.parts.length - 1] === '*') {
            return {
                wildcard: true,
                qualifier: normalizePolicyIdentifier(qualified.parts.slice(0, -1).join('.')),
                simpleColumn: null,
                alias: '',
                refs: []
            };
        }
        const field = normalizePolicyIdentifier(qualified.parts[qualified.parts.length - 1]);
        const qualifier = qualified.parts.length > 1
            ? normalizePolicyIdentifier(qualified.parts.slice(0, -1).join('.'))
            : '';
        return {
            wildcard: false,
            qualifier,
            simpleColumn: { field, qualifier },
            alias: alias || field,
            explicitAlias: alias,
            refs: [{ field, qualifier }]
        };
    }

    // 表达式投影项：提取表达式中全部真实列引用
    const refs = extractColumnRefsFromTokenSlice(working, { tableAliases });
    return {
        wildcard: false,
        qualifier: '',
        simpleColumn: null,
        alias,
        explicitAlias: alias,
        expression: true,
        refs
    };
}

// 遍历整条 SQL 中的全部 SELECT 语句（包括顶层、CTE、子查询与 UNION 各分支），
// 分别收集投影项、输出别名和非投影子句（WHERE/ON/GROUP BY/HAVING/ORDER BY）中的列引用。
function inspectSqlClauses(tokens, { tableAliases = new Set() } = {}) {
    const selects = [];
    const nonProjectionRefs = [];
    const allOutputAliases = new Set();

    // 1. 解析全部 SELECT 投影列表（记录其所处括号深度，depth === 0 为顶层输出 SELECT）
    let depth = 0;
    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok.type === 'lparen') { depth += 1; continue; }
        if (tok.type === 'rparen') { depth = Math.max(0, depth - 1); continue; }
        if (tok.type !== 'word' || tok.lower !== 'select') continue;

        const selectDepth = depth;
        let cursor = i + 1;
        // 跳过 DISTINCT / ALL / TOP (N) / TOP N
        if (tokens[cursor]?.type === 'word' && ['distinct', 'all'].includes(tokens[cursor].lower)) {
            cursor += 1;
            if (tokens[cursor]?.type === 'word' && tokens[cursor].lower === 'on' && tokens[cursor + 1]?.type === 'lparen') {
                let d = 1;
                cursor += 2;
                while (cursor < tokens.length && d > 0) {
                    if (tokens[cursor].type === 'lparen') d += 1;
                    else if (tokens[cursor].type === 'rparen') d -= 1;
                    cursor += 1;
                }
            }
        }
        if (tokens[cursor]?.type === 'word' && tokens[cursor].lower === 'top') {
            cursor += 1;
            if (tokens[cursor]?.type === 'lparen') {
                let d = 1;
                cursor += 1;
                while (cursor < tokens.length && d > 0) {
                    if (tokens[cursor].type === 'lparen') d += 1;
                    else if (tokens[cursor].type === 'rparen') d -= 1;
                    cursor += 1;
                }
            } else if (tokens[cursor]?.type === 'number') {
                cursor += 1;
            }
        }

        const projStart = cursor;
        let innerDepth = 0;
        while (cursor < tokens.length) {
            const cur = tokens[cursor];
            if (cur.type === 'lparen') innerDepth += 1;
            else if (cur.type === 'rparen') {
                if (innerDepth === 0) break;
                innerDepth -= 1;
            } else if (innerDepth === 0 && (cur.type === 'semicolon' || (cur.type === 'word' && (cur.lower === 'from' || SQL_CLAUSE_STOP_WORDS.has(cur.lower))))) {
                break;
            }
            cursor += 1;
        }
        const projectionSlice = tokens.slice(projStart, cursor);
        const items = splitTokensByTopLevelComma(projectionSlice)
            .map(part => parseSelectProjectionItem(part, { tableAliases }))
            .filter(Boolean);
        items.forEach(item => {
            if (item.explicitAlias) allOutputAliases.add(item.explicitAlias);
        });
        selects.push({ depth: selectDepth, items });
    }

    // 2. 收集全部非投影子句（WHERE / ON / USING / GROUP BY / HAVING / ORDER BY）的列引用
    const clauseStarts = new Set(['where', 'on', 'using', 'having']);
    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok.type !== 'word') continue;
        const isGroupOrOrder = (tok.lower === 'group' || tok.lower === 'order') && tokens[i + 1]?.type === 'word' && tokens[i + 1].lower === 'by';
        if (!clauseStarts.has(tok.lower) && !isGroupOrOrder) continue;
        let cursor = isGroupOrOrder ? i + 2 : i + 1;
        let innerDepth = 0;
        const clauseTokens = [];
        while (cursor < tokens.length) {
            const cur = tokens[cursor];
            if (cur.type === 'lparen') {
                // 跳过内嵌子查询，子查询内部的 SELECT/WHERE 会被主循环独立检查，避免误把子查询关键字当外层列
                if (tokens[cursor + 1]?.type === 'word' && ['select', 'with'].includes(tokens[cursor + 1].lower)) {
                    let subDepth = 1;
                    cursor += 1;
                    while (cursor < tokens.length && subDepth > 0) {
                        if (tokens[cursor].type === 'lparen') subDepth += 1;
                        else if (tokens[cursor].type === 'rparen') subDepth -= 1;
                        cursor += 1;
                    }
                    continue;
                }
                innerDepth += 1;
            } else if (cur.type === 'rparen') {
                if (innerDepth === 0) break;
                innerDepth -= 1;
            } else if (innerDepth === 0) {
                if (cur.type === 'semicolon') break;
                if (cur.type === 'word' && (SQL_CLAUSE_STOP_WORDS.has(cur.lower) || ['join', 'inner', 'left', 'right', 'full', 'cross', 'natural', 'outer', 'from', 'select'].includes(cur.lower))) {
                    break;
                }
            }
            clauseTokens.push(cur);
            cursor += 1;
        }
        const extracted = extractColumnRefsFromTokenSlice(clauseTokens, {
            tableAliases,
            outputAliases: isGroupOrOrder || tok.lower === 'having' ? allOutputAliases : new Set()
        });
        extracted.forEach(ref => nonProjectionRefs.push(ref));
    }

    return { selects, nonProjectionRefs, outputAliases: allOutputAliases };
}

// 安全渲染数据库增量查询中的 {{watermark}} 占位符：
// - 单引号上下文内禁止控制字符与反斜杠并执行标准 SQL 双单引号转义；
// - 无引号上下文仅允许合法有限数字，彻底阻断水位 SQL 注入。
function renderWatermarkSql(queryTemplate, watermarkValue = '') {
    const template = String(queryTemplate || '');
    const raw = String(watermarkValue ?? '');
    if (raw.length > 128 || /[\u0000-\u001F\u007F]/.test(raw)) {
        throw sqlSyntaxError('增量查询水位值包含非法控制字符或超出长度限制。');
    }
    if (!template.includes('{{watermark}}')) return template;

    // 逐处定位 {{watermark}} 是否位于单引号字面量内
    let result = '';
    let inSingleQuote = false;
    let i = 0;
    const placeholder = '{{watermark}}';
    while (i < template.length) {
        if (template.startsWith(placeholder, i)) {
            if (inSingleQuote) {
                if (raw.includes('\\')) {
                    throw sqlSyntaxError('增量查询水位值不允许包含反斜杠字符。');
                }
                result += raw.replace(/'/g, "''");
            } else {
                const trimmed = raw.trim();
                if (trimmed === '') {
                    result += "''";
                } else if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
                    result += trimmed;
                } else if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
                    result += `'${trimmed}'`;
                } else {
                    throw sqlSyntaxError('未加引号的 {{watermark}} 占位符仅支持数值水位，字符串或时间水位请在 SQL 模板中使用单引号包裹（\'{{watermark}}\'）。');
                }
            }
            i += placeholder.length;
            continue;
        }
        const ch = template[i];
        if (ch === "'") {
            if (inSingleQuote && template[i + 1] === "'") {
                result += "''";
                i += 2;
                continue;
            }
            inSingleQuote = !inSingleQuote;
        }
        result += ch;
        i += 1;
    }
    return result;
}

module.exports = {
    lexSql,
    extractTableSourcesFromTokens,
    inspectSqlClauses,
    renderWatermarkSql
};
