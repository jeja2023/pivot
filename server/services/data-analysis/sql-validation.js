'use strict';

const MAX_SQL_LEN = 5000;

const SQL_BLOCKLIST = /\b(ATTACH|DETACH|COPY|INSTALL|LOAD|PRAGMA|SET|RESET|EXPORT|IMPORT|CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CALL|EXECUTE|PREPARE|DEALLOCATE|VACUUM|CHECKPOINT|read_csv|read_csv_auto|read_parquet|read_json|read_json_auto|read_text|read_blob|read_ndjson|read_ndjson_auto|parquet_scan|parquet_metadata|parquet_schema|parquet_kv_metadata|parquet_file_metadata|glob|system|getenv|duckdb_settings|current_setting|duckdb_extensions|duckdb_databases|duckdb_memory|duckdb_tables|duckdb_views|duckdb_functions|duckdb_secrets|duckdb_temporary_files|duckdb_columns|duckdb_constraints|duckdb_indexes|duckdb_schemas|duckdb_types|duckdb_keywords|duckdb_optimizers|duckdb_logs|which_secret|pragma_[a-z0-9_]+|pg_catalog|information_schema|sqlite_master|sqlite_temp_master)\b/i;

function validationError(message) {
    const err = new Error(message);
    err.status = 400;
    return err;
}

function matchDollarQuoteTag(source, start) {
    if (source[start] !== '$') return '';
    const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(source.slice(start));
    return match ? match[0] : '';
}

// 对用户 SQL 做词法级校验：剥离字符串/标识符/注释，检查括号严格平衡与单语句约束，
// 彻底防止通过未配对右括号和行注释逃逸外层子查询 LIMIT 包装。
function stripAndCheckDuckSql(source) {
    let codeOnly = '';
    let parenDepth = 0;
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        const next = source[i + 1] || '';

        // 单行注释 --
        if (ch === '-' && next === '-') {
            const end = source.indexOf('\n', i + 2);
            const stop = end < 0 ? source.length : end;
            codeOnly += ' '.repeat(stop - i);
            i = stop;
            continue;
        }

        // DuckDB 支持嵌套块注释 /* ... */
        if (ch === '/' && next === '*') {
            let depth = 1;
            let cursor = i + 2;
            while (cursor < source.length && depth > 0) {
                if (source[cursor] === '/' && source[cursor + 1] === '*') {
                    depth += 1;
                    cursor += 2;
                } else if (source[cursor] === '*' && source[cursor + 1] === '/') {
                    depth -= 1;
                    cursor += 2;
                } else {
                    cursor += 1;
                }
            }
            if (depth !== 0) {
                throw validationError('查询语句包含未闭合的块注释，请检查注释语法。');
            }
            codeOnly += source.slice(i, cursor).replace(/[^\n]/g, ' ');
            i = cursor;
            continue;
        }

        // Dollar-Quoting 字面量
        if (ch === '$') {
            const tag = matchDollarQuoteTag(source, i);
            if (tag) {
                const closeAt = source.indexOf(tag, i + tag.length);
                if (closeAt < 0) {
                    throw validationError('查询语句包含未闭合的字符串字面量。');
                }
                const stop = closeAt + tag.length;
                codeOnly += source.slice(i, stop).replace(/[^\n]/g, ' ');
                i = stop;
                continue;
            }
        }

        // 单引号字符串字面量
        if (ch === "'") {
            let cursor = i + 1;
            let closed = false;
            while (cursor < source.length) {
                if (source[cursor] === "'") {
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
                throw validationError('查询语句包含未闭合的字符串字面量。');
            }
            codeOnly += ' '.repeat(cursor - i);
            i = cursor;
            continue;
        }

        // 双引号标识符
        if (ch === '"') {
            let cursor = i + 1;
            let closed = false;
            while (cursor < source.length) {
                if (source[cursor] === '"') {
                    if (source[cursor + 1] === '"') {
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
                throw validationError('查询语句包含未闭合的引号标识符。');
            }
            codeOnly += source.slice(i, cursor);
            i = cursor;
            continue;
        }

        if (ch === '(') {
            parenDepth += 1;
        } else if (ch === ')') {
            parenDepth -= 1;
            if (parenDepth < 0) {
                throw validationError('查询语句括号不匹配，禁止提前闭合子查询括号。');
            }
        } else if (ch === ';') {
            throw validationError('仅支持单条查询语句。');
        }

        codeOnly += ch;
        i += 1;
    }

    if (parenDepth !== 0) {
        throw validationError('查询语句括号未成对闭合，请检查语法后重试。');
    }

    return codeOnly;
}

function validateUserSql(sql, { maxLength = MAX_SQL_LEN } = {}) {
    const raw = String(sql || '').trim();
    if (!raw) {
        throw validationError('请输入查询语句。');
    }
    if (raw.length > maxLength) {
        throw validationError(`查询语句过长（上限 ${maxLength} 字符）。`);
    }
    // 去掉单个尾部分号后，再由词法器检查是否仍含多语句分号。
    const stripped = raw.replace(/;\s*$/, '');
    const codeOnly = stripAndCheckDuckSql(stripped);
    if (!/^\s*(SELECT|WITH)\b/i.test(codeOnly)) {
        throw validationError('仅支持以 SELECT 或 WITH 开头的只读查询。');
    }
    if (SQL_BLOCKLIST.test(codeOnly)) {
        throw validationError('查询包含不允许的关键字或系统函数，仅支持对当前数据集的只读查询。');
    }
    return stripped;
}

module.exports = { validateUserSql, MAX_SQL_LEN };
