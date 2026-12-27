const Database = require('better-sqlite3');
const path = require('path');
const { isPrivateHost } = require('../../security');
const { isAdmin } = require('../../permissions');

const {
    DEFAULT_PORTS,
    resolveSafeDatabaseHost,
    getConnectionOwnerAsync,
    createDatabaseMcpError,
    databaseConnectionDiagnostics,
    normalizeDatabaseConnectionError,
    normalizeDatabaseType,
    normalizePolicyList,
    normalizeFieldAllowlist,
    clampTimeoutMs,
    normalizeDatabaseConnection
} = require('./connection-policy');
const { SQL_TOOL_DEFINITIONS, MONGO_TOOL_DEFINITIONS } = require('./tool-definitions');
const {
    clampLimit,
    assertReadonlySql,
    buildGroupCountSql,
    applySqlLimit,
    quoteIdentifier,
    assertTableAllowed,
    assertFieldAllowed,
    hasTableAllowlist,
    hasFieldAllowlist,
    allowedFieldsForTable,
    filterTableRows,
    summarizeTableRows,
    filterDescribeRows,
    maskSensitiveRows,
    assertSqlGovernance,
    buildDatabaseCost
} = require('./sql-governance');
const {
    resolveSafeSqlitePath,
    buildRelationalConnectionConfig,
    getConnectionTimeoutMs,
    getDatabaseTestTimeoutMs,
    buildDatabaseTestConnectionConfig
} = require('./connection-builders');


async function getDatabaseConnectionForServerAsync(serverId, { includeSecret = false } = {}) {
    const { queryOne } = require('../../db/client');
    const row = await queryOne(`
        SELECT * FROM mcp_database_connections
        WHERE mcp_server_id = ? AND status != 'deleted'
    `, [serverId]);
    return normalizeDatabaseConnection(row, { includeSecret });
}

async function listDatabaseMcpTools(server) {
    const connection = server?.database_connection || await getDatabaseConnectionForServerAsync(server.id);
    if (!connection) throw new Error('未找到指定的数据库 MCP 连接配置。');
    return listDatabaseConnectionMcpTools(connection);
}

function listDatabaseConnectionMcpTools(connection) {
    return connection.database_type === 'mongodb' ? MONGO_TOOL_DEFINITIONS : SQL_TOOL_DEFINITIONS;
}

function optionalRequire(packageName, installHint) {
    try {
        return require(packageName);
    } catch (e) {
        if (e.code === 'MODULE_NOT_FOUND') {
            throw new Error(`${packageName} 驱动程序未安装。${installHint}`);
        }
        throw e;
    }
}

function createTimeoutError(connection, timeoutMs, phase = 'database connection test') {
    const err = new Error(`${phase}执行超时（${timeoutMs}毫秒）`);
    err.code = 'DB_CONNECTION_TEST_TIMEOUT';
    err.status = 504;
    err.connection = databaseConnectionDiagnostics(connection);
    return err;
}

function throwIfAborted(signal) {
    if (!signal?.aborted) return;
    if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
    const err = new Error('数据库操作已取消。');
    err.name = 'AbortError';
    throw err;
}

function getDatabaseProbeOutboundOptions(connection) {
    return { allowExplicitLoopbackForAdmin: connection?._allowLoopbackForAdminProbe === true };
}

function withOperationTimeout(promise, timeoutMs, connection, phase, options = {}) {
    let timer;
    // 外层超时是统一的请求边界；超时同时触发 AbortSignal，不能只拒绝外层 Promise。
    const outerTimeoutMs = Math.max(1000, Number(timeoutMs) || 20000);
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            try { options.onTimeout?.(); } catch (e) { /* cancellation is best effort */ }
            reject(createTimeoutError(connection, timeoutMs, phase));
        }, outerTimeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function withPostgres(connection, handler, signal) {
    const { Client } = optionalRequire('pg', '当前运行包缺少 PostgreSQL 驱动，请检查服务镜像完整性。');
    const timeoutMs = getConnectionTimeoutMs(connection);
    const owner = await getConnectionOwnerAsync(connection);
    // 连接前再次解析校验，缓解配置入库后 DNS 被改写（rebinding）的 SSRF。
    const outboundOptions = getDatabaseProbeOutboundOptions(connection);
    const safeHost = await resolveSafeDatabaseHost(connection.host, owner, outboundOptions);
    const client = new Client({
        host: safeHost,
        port: connection.port || DEFAULT_PORTS.postgres,
        database: connection.database_name,
        user: connection.username,
        password: connection.password,
        // 默认校验证书防止 MITM；仅当用户显式信任自签名时才放行
        ssl: connection.ssl ? { rejectUnauthorized: !connection.ssl_allow_self_signed } : false,
        connectionTimeoutMillis: timeoutMs,
        statement_timeout: timeoutMs,
        // 连接前已将 DNS 解析结果固定为已校验 IP，避免驱动忽略 lookup 钩子。
    });
    let connected = false;
    const abort = () => {
        // pg query receives the signal; ending the client also covers connect/driver versions
        // that do not implement AbortSignal on Client#query.
        client.end().catch(() => {});
    };
    try {
        await client.connect();
        // 只读查询不能只依赖应用层关键字过滤；把每个连接的默认事务设为只读并强制标准字符串语义，
        // 让 PostgreSQL 在引擎层拒绝 SELECT INTO、DDL、DML 与反斜杠引号转义歧义。
        await client.query('SET default_transaction_read_only = on');
        await client.query('SET standard_conforming_strings = on');
        connected = true;
        throwIfAborted(signal);
        signal?.addEventListener('abort', abort, { once: true });
        return await handler(client);
    } finally {
        signal?.removeEventListener('abort', abort);
        // 即使超时先于 connect 完成（race 失败），也确保底层连接被关闭，避免句柄泄漏。
        try {
            await client.end();
        } catch (e) {
            if (connected && !signal?.aborted) throw e;
        }
    }
}

async function withMysql(connection, handler, signal) {
    const mysql = optionalRequire('mysql2/promise', '当前运行包未包含 MySQL 驱动。请由管理员以 PIVOT_DB_CONNECTORS=mysql 重新构建服务镜像。');
    const timeoutMs = getConnectionTimeoutMs(connection);
    const owner = await getConnectionOwnerAsync(connection);
    // mysql2 不支持自定义 dns lookup 钩子，连接前再次解析校验以缓解 DNS rebinding。
    const safeHost = await resolveSafeDatabaseHost(connection.host, owner, getDatabaseProbeOutboundOptions(connection));
    const client = await mysql.createConnection({
        host: safeHost,
        port: connection.port || DEFAULT_PORTS.mysql,
        database: connection.database_name,
        user: connection.username,
        password: connection.password,
        // 默认校验证书防 MITM；仅当用户显式信任自签名时才放行
        ssl: connection.ssl ? { rejectUnauthorized: !connection.ssl_allow_self_signed } : undefined,
        connectTimeout: timeoutMs
    });
    let abort;
    try {
        // 该设置会令后续事务以 READ ONLY 启动，并禁用反斜杠转义以与静态 SQL 词法校验保持一致。
        await client.query('SET SESSION TRANSACTION READ ONLY');
        await client.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')");
        abort = () => { try { client.destroy(); } catch (e) { /* best effort */ } };
        throwIfAborted(signal);
        signal?.addEventListener('abort', abort, { once: true });
        return await handler(client);
    } finally {
        signal?.removeEventListener('abort', abort);
        // 确保连接句柄在超时胜出时也被释放。
        try {
            await client.end();
        } catch (e) {
            // 忽略关闭阶段的异常，避免掩盖原始（如超时）错误。
        }
    }
}

async function withSqlServer(connection, handler, signal) {
    const sql = optionalRequire('mssql', '当前运行包未包含 SQL Server 驱动。请由管理员以 PIVOT_DB_CONNECTORS=mssql 重新构建服务镜像。');
    const timeoutMs = getConnectionTimeoutMs(connection);
    const owner = await getConnectionOwnerAsync(connection);
    // mssql/tedious 不便注入 dns lookup 钩子，连接前再次解析校验以缓解 DNS rebinding。
    const safeHost = await resolveSafeDatabaseHost(connection.host, owner, getDatabaseProbeOutboundOptions(connection));
    const pool = new sql.ConnectionPool({
        server: safeHost,
        port: connection.port || DEFAULT_PORTS.sqlserver,
        database: connection.database_name,
        user: connection.username,
        password: connection.password,
        options: {
            encrypt: Boolean(connection.ssl),
            // 默认校验证书防止 MITM；仅当用户显式信任自签名时才放行
            trustServerCertificate: Boolean(connection.ssl_allow_self_signed)
        },
        connectionTimeout: timeoutMs,
        requestTimeout: timeoutMs
    });
    let connected = false;
    let abort;
    try {
        await pool.connect();
        connected = true;
        throwIfAborted(signal);
        abort = () => { pool.close().catch(() => {}); };
        signal?.addEventListener('abort', abort, { once: true });
        return await handler(pool);
    } finally {
        signal?.removeEventListener('abort', abort);
        // 即使超时先于 connect 完成（race 失败），也确保连接池被关闭，避免句柄泄漏。
        try {
            await pool.close();
        } catch (e) {
            if (connected && !signal?.aborted) throw e;
        }
    }
}

async function withSqlite(connection, handler) {
    const sqlitePath = connection.trusted_local_authorization === true
        ? path.resolve(String(connection.database_name || ''))
        : resolveSafeSqlitePath(connection.database_name);
    const client = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    try {
        // better-sqlite3 为同步驱动，但统一 await 句柄以便共享分发器（runRelationalTool）
        // 在异步处理完成后再关闭连接，避免在结果落地前提前 close。
        return await handler(client);
    } finally {
        client.close();
    }
}

// 关系型方言适配器：把四种数据库（sqlite/postgres/mysql/sqlserver）的差异收敛为
//  - withConnection：连接包装器（含 SSRF 复核、超时、句柄清理）
//  - timeoutPhase：用于 withOperationTimeout 的阶段名；sqlite 为本地同步驱动，无需外层超时
//  - dialect：传给 applySqlLimit / buildGroupCountSql 的方言串
//  - runQuery(client, sql, params)：执行 SQL 并归一化为「行数组」
//  - listTablesSql(schema) / describeTableSql(table, schema)：元数据查询的 { sql, params }
// 这样 5 个工具（list_tables/count_tables/describe_table/run_readonly_query/group_count）
// 的治理（allowlist/只读校验/SQL 治理）与脱敏逻辑只需在 runRelationalTool 里写一份。
const RELATIONAL_DIALECTS = {
    sqlite: {
        dialect: 'sqlite',
        timeoutPhase: null,
        withConnection: withSqlite,
        runQuery: (client, sql, params = []) => client.prepare(sql).all(...params),
        listTablesSql: () => ({
            sql: "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
            params: []
        }),
        describeTableSql: (table) => ({
            sql: `PRAGMA table_info(${quoteIdentifier(table)})`,
            params: []
        })
    },
    postgres: {
        dialect: 'postgres',
        timeoutPhase: 'PostgreSQL database query',
        withConnection: withPostgres,
        runQuery: async (client, sql, params = [], signal) => (await client.query({ text: sql, values: params, signal })).rows,
        listTablesSql: (schema) => ({
            sql: `
                SELECT table_schema, table_name, table_type
                FROM information_schema.tables
                WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
                  AND ($1::text = '' OR table_schema = $1)
                ORDER BY table_schema, table_name
            `,
            params: [schema]
        }),
        describeTableSql: (table, schema) => ({
            sql: `
                SELECT column_name, data_type, is_nullable, column_default
                FROM information_schema.columns
                WHERE table_name = $1 AND ($2::text = '' OR table_schema = $2)
                ORDER BY ordinal_position
            `,
            params: [table, schema]
        })
    },
    mysql: {
        dialect: 'mysql',
        timeoutPhase: 'MySQL database query',
        withConnection: withMysql,
        runQuery: async (client, sql, params = [], signal, timeoutMs) => {
            const [rows] = await client.query({ sql, values: params, timeout: timeoutMs });
            return rows;
        },
        listTablesSql: (schema) => ({
            sql: `
                SELECT table_schema, table_name, table_type
                FROM information_schema.tables
                WHERE table_schema = COALESCE(NULLIF(?, ''), DATABASE())
                ORDER BY table_schema, table_name
            `,
            params: [schema]
        }),
        describeTableSql: (table, schema) => ({
            sql: `
                SELECT column_name, data_type, is_nullable, column_default
                FROM information_schema.columns
                WHERE table_name = ? AND table_schema = COALESCE(NULLIF(?, ''), DATABASE())
                ORDER BY ordinal_position
            `,
            params: [table, schema]
        })
    },
    sqlserver: {
        dialect: 'sqlserver',
        timeoutPhase: 'SQL Server database query',
        withConnection: withSqlServer,
        // sqlserver 使用具名参数 @name，params 形如 [{ name, value }]。
        // 自定义只读查询在独立事务内执行并无条件回滚，补齐 SQL Server 缺少会话级只读模式的引擎层兜底。
        runQuery: async (pool, sql, params = [], _signal, _timeoutMs, options = {}) => {
            if (options.readonlyRollback) {
                const tx = pool.transaction();
                await tx.begin();
                try {
                    const request = tx.request();
                    for (const { name: paramName, value } of params) request.input(paramName, value);
                    const result = await request.query(sql);
                    return result.recordset;
                } finally {
                    await tx.rollback().catch(() => {});
                }
            }
            const request = pool.request();
            for (const { name: paramName, value } of params) request.input(paramName, value);
            return (await request.query(sql)).recordset;
        },
        listTablesSql: (schema) => ({
            sql: `
                SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, TABLE_TYPE AS table_type
                FROM INFORMATION_SCHEMA.TABLES
                WHERE (@schema = '' OR TABLE_SCHEMA = @schema)
                ORDER BY TABLE_SCHEMA, TABLE_NAME
            `,
            params: [{ name: 'schema', value: schema }]
        }),
        describeTableSql: (table, schema) => ({
            sql: `
                SELECT COLUMN_NAME AS column_name, DATA_TYPE AS data_type, IS_NULLABLE AS is_nullable, COLUMN_DEFAULT AS column_default
                FROM INFORMATION_SCHEMA.COLUMNS
                WHERE TABLE_NAME = @table AND (@schema = '' OR TABLE_SCHEMA = @schema)
                ORDER BY ORDINAL_POSITION
            `,
            params: [{ name: 'table', value: table }, { name: 'schema', value: schema }]
        })
    }
};

// 5 个关系型工具的统一分发：治理 + 取行 + 脱敏 + 成本装饰只写一份，方言差异全部走 adapter。
async function runRelationalTool(adapter, client, name, ctx) {
    const { cfg, schema, table, limit, input, decorate, signal } = ctx;
    const runQuery = (sql, params = [], options = {}) => adapter.runQuery(client, sql, params, signal, cfg.query_timeout_ms, options);

    if (name === 'db.list_tables') {
        const { sql, params } = adapter.listTablesSql(schema);
        return filterTableRows(await runQuery(sql, params), cfg);
    }
    if (name === 'db.count_tables') {
        const { sql, params } = adapter.listTablesSql(schema);
        return summarizeTableRows(filterTableRows(await runQuery(sql, params), cfg));
    }
    if (name === 'db.describe_table') {
        assertTableAllowed(cfg, table);
        const { sql, params } = adapter.describeTableSql(table, schema);
        return filterDescribeRows(await runQuery(sql, params), cfg, table);
    }
    if (name === 'db.run_readonly_query') {
        const readonly = assertReadonlySql(input.sql);
        const governance = assertSqlGovernance(readonly, cfg);
        // 多取一行用于准确标记导入/分析结果是否触达上限，返回给调用方时仍严格限制为 limit 行。
        const sql = applySqlLimit(readonly, limit + 1, adapter.dialect);
        const rawRows = maskSensitiveRows(await runQuery(sql, [], { readonlyRollback: true }), cfg);
        const truncated = rawRows.length > limit;
        return decorate({ rows: truncated ? rawRows.slice(0, limit) : rawRows, limit, truncated }, {
            operation: 'readonly_sql',
            tables: governance.tables
        });
    }
    if (name === 'db.group_count') {
        assertTableAllowed(cfg, table);
        assertFieldAllowed(cfg, table, input.groupBy || input.group_by);
        const query = buildGroupCountSql({ ...input, limit }, adapter.dialect, schema);
        return decorate({ ...query, rows: maskSensitiveRows(await runQuery(query.sql), cfg) }, {
            operation: 'group_count',
            tables: [table],
            fields: [input.groupBy || input.group_by]
        });
    }
    throw new Error(`不支持的数据库 MCP 工具操作: ${name}`);
}

async function executeSqlTool(connection, name, input = {}) {
    const cfg = buildRelationalConnectionConfig(connection);
    const adapter = RELATIONAL_DIALECTS[cfg.database_type];
    if (!adapter) throw new Error(`不支持的数据库类型: ${cfg.database_type}`);

    const schema = String(input.schema || cfg.schema || '').trim();
    const table = String(input.table || '').trim();
    const maxRows = clampLimit(cfg.max_rows);
    const limit = clampLimit(input.limit, maxRows, maxRows);
    const decorate = (result, details = {}) => ({
        ...result,
        ...buildDatabaseCost(cfg, { limit, ...details })
    });
    const controller = new AbortController();
    const ctx = { cfg, schema, table, limit, input, decorate, signal: controller.signal };

    const run = adapter.withConnection(cfg, client => runRelationalTool(adapter, client, name, ctx), controller.signal);
    return adapter.timeoutPhase
        ? withOperationTimeout(run, cfg.query_timeout_ms, cfg, adapter.timeoutPhase, { onTimeout: () => controller.abort() })
        : run;
}

const GOVERNED_MONGO_STAGES = new Set([
    '$addFields', '$bucket', '$bucketAuto', '$count', '$group', '$limit', '$match', '$project',
    '$replaceRoot', '$replaceWith', '$set', '$skip', '$sort', '$sortByCount', '$unset', '$unwind'
]);

function mongoFieldProjection(cfg, collection) {
    if (!hasFieldAllowlist(cfg)) return null;
    const allowed = new Set(allowedFieldsForTable(cfg, collection).filter(field => /^[^.$\0]+(?:\.[^.$\0]+)*$/u.test(field)));
    const fields = [...allowed].filter(field => {
        const parts = field.split('.');
        while (parts.length > 1) {
            parts.pop();
            if (allowed.has(parts.join('.'))) return false;
        }
        return true;
    });
    if (!fields.length) throw createDatabaseMcpError('集合没有配置可读取字段。', 'DB_FIELD_SCOPE_DENIED', 403);
    return Object.fromEntries([['_id', 0], ...fields.map(field => [field, 1])]);
}

function mongoReadPipeline(cfg, collection, stages) {
    const projection = mongoFieldProjection(cfg, collection);
    const governed = projection || hasTableAllowlist(cfg);
    for (const stage of stages) {
        const keys = Object.keys(stage || {});
        if (keys.length !== 1 || ['$out', '$merge'].includes(keys[0]) || (governed && !GOVERNED_MONGO_STAGES.has(keys[0]))) {
            throw createDatabaseMcpError('聚合阶段超出当前数据库连接的只读范围。', 'DB_AGGREGATION_SCOPE_DENIED', 403);
        }
    }
    return projection ? [{ $project: projection }, ...stages] : stages;
}

async function executeMongoTool(connection, name, input = {}) {
    const { MongoClient } = optionalRequire('mongodb', '当前运行包未包含 MongoDB 驱动。请由管理员以 PIVOT_DB_CONNECTORS=mongodb 重新构建服务镜像。');
    const cfg = buildRelationalConnectionConfig(connection);
    // 连接前再次解析校验，拦截内网/loopback/云元数据 SSRF 与 DNS rebinding。
    const safeHost = await resolveSafeDatabaseHost(connection.host, await getConnectionOwnerAsync(connection), getDatabaseProbeOutboundOptions(connection));
    const auth = connection.username
        ? `${encodeURIComponent(connection.username)}:${encodeURIComponent(connection.password || '')}@`
        : '';
    const uri = `mongodb://${auth}${safeHost}:${connection.port || DEFAULT_PORTS.mongodb}`;
    const timeoutMs = getConnectionTimeoutMs(connection);
    const client = new MongoClient(uri, {
        // 默认校验证书防 MITM；仅当用户显式信任自签名时才放行
        tls: Boolean(connection.ssl),
        ...(connection.ssl && connection.ssl_allow_self_signed ? { tlsAllowInvalidCertificates: true } : {}),
        serverSelectionTimeoutMS: timeoutMs,
        connectTimeoutMS: timeoutMs,
        socketTimeoutMS: timeoutMs
    });
    return withOperationTimeout((async () => {
        await client.connect();
        try {
        const database = client.db(connection.database_name);
        if (name === 'db.list_collections') {
            return filterTableRows(await database.listCollections({}, { nameOnly: true }).toArray(), cfg);
        }
        if (name === 'db.count_collections') {
            const collections = filterTableRows(await database.listCollections({}, { nameOnly: true }).toArray(), cfg);
            return { total: collections.length, rows: collections };
        }
        if (name === 'db.sample_collection') {
            assertTableAllowed(cfg, input.collection);
            const limit = clampLimit(input.limit, 20, clampLimit(cfg.max_rows, 100, 100));
            const projection = mongoFieldProjection(cfg, input.collection);
            const rows = await database.collection(String(input.collection || '')).find({}, projection ? { projection } : {}).limit(limit).toArray();
            return {
                rows: maskSensitiveRows(rows, cfg),
                limit,
                ...buildDatabaseCost(cfg, {
                    operation: 'sample_collection',
                    tables: [String(input.collection || '')],
                    limit
                })
            };
        }
        if (name === 'db.aggregate') {
            assertTableAllowed(cfg, input.collection);
            const limit = clampLimit(input.limit, 100, clampLimit(cfg.max_rows));
            const pipeline = Array.isArray(input.pipeline) ? input.pipeline : [];
            const authorizedPipeline = mongoReadPipeline(cfg, input.collection, pipeline);
            const rows = await database.collection(String(input.collection || '')).aggregate([...authorizedPipeline, { $limit: limit }]).toArray();
            return {
                rows: maskSensitiveRows(rows, cfg),
                limit,
                ...buildDatabaseCost(cfg, {
                    operation: 'aggregate',
                    tables: [String(input.collection || '')],
                    limit
                })
            };
        }
        throw new Error(`不支持的数据库 MCP 工具操作: ${name}`);
        } finally {
            await client.close();
        }
    })(), cfg.query_timeout_ms || timeoutMs, cfg, 'MongoDB database query', { onTimeout: () => client.close().catch(() => {}) });
}

async function testDatabaseConnection(connection, { allowLoopbackForAdminProbe = false } = {}) {
    const timeoutMs = getDatabaseTestTimeoutMs();
    const testConnection = buildDatabaseTestConnectionConfig(connection);
    // 外部链路体检只对数据库内已保存、经过管理员读取的连接启用本机回环探针。
    // 该内部标记不会来自请求载荷、不会入库，也不会流入实际 MCP 工具执行。
    testConnection._allowLoopbackForAdminProbe = Boolean(allowLoopbackForAdminProbe);
    if (testConnection.database_type === 'sqlite') {
        // better-sqlite3 为同步驱动，仍包一层超时以与其他方言保持一致并防止极端阻塞。
        return withOperationTimeout(Promise.resolve().then(() => withSqlite(testConnection, client => {
            client.prepare('SELECT 1 AS ok').get();
            return { database_type: testConnection.database_type };
        })), timeoutMs, testConnection, 'SQLite connection test');
    }
    if (testConnection.database_type === 'postgres') {
        const controller = new AbortController();
        const run = withPostgres(testConnection, async client => {
            await client.query('SELECT 1 AS ok');
            return { database_type: testConnection.database_type };
        }, controller.signal);
        return withOperationTimeout(run, timeoutMs, testConnection, 'PostgreSQL connection test', { onTimeout: () => controller.abort() });
    }
    if (testConnection.database_type === 'mysql') {
        const controller = new AbortController();
        const run = withMysql(testConnection, async client => {
            await client.query({ sql: 'SELECT 1 AS ok', timeout: timeoutMs });
            return { database_type: testConnection.database_type };
        }, controller.signal);
        return withOperationTimeout(run, timeoutMs, testConnection, 'MySQL connection test', { onTimeout: () => controller.abort() });
    }
    if (testConnection.database_type === 'sqlserver') {
        const controller = new AbortController();
        const run = withSqlServer(testConnection, async pool => {
            await pool.request().query('SELECT 1 AS ok');
            return { database_type: testConnection.database_type };
        }, controller.signal);
        return withOperationTimeout(run, timeoutMs, testConnection, 'SQL Server connection test', { onTimeout: () => controller.abort() });
    }
    if (testConnection.database_type === 'mongodb') {
        const { MongoClient } = optionalRequire('mongodb', '当前运行包未包含 MongoDB 驱动。请由管理员以 PIVOT_DB_CONNECTORS=mongodb 重新构建服务镜像。');
        // 连接前再次解析校验，拦截内网/loopback/云元数据 SSRF 与 DNS rebinding。
        const safeHost = await resolveSafeDatabaseHost(
            testConnection.host,
            await getConnectionOwnerAsync(testConnection),
            getDatabaseProbeOutboundOptions(testConnection)
        );
        const auth = testConnection.username
            ? `${encodeURIComponent(testConnection.username)}:${encodeURIComponent(testConnection.password || '')}@`
            : '';
        const uri = `mongodb://${auth}${safeHost}:${testConnection.port || DEFAULT_PORTS.mongodb}`;
        const client = new MongoClient(uri, {
            // 默认校验证书防 MITM；仅当用户显式信任自签名时才放行
            tls: Boolean(testConnection.ssl),
            ...(testConnection.ssl && testConnection.ssl_allow_self_signed ? { tlsAllowInvalidCertificates: true } : {}),
            serverSelectionTimeoutMS: timeoutMs,
            connectTimeoutMS: timeoutMs,
            socketTimeoutMS: timeoutMs
        });
        return withOperationTimeout((async () => {
            await client.connect();
            try {
                await client.db(testConnection.database_name).command({ ping: 1 });
                return { database_type: testConnection.database_type };
            } finally {
                await client.close();
            }
        })(), timeoutMs, testConnection, 'MongoDB connection test', { onTimeout: () => client.close().catch(() => {}) });
    }
    throw new Error(`不支持的数据库类型: ${testConnection.database_type}`);
}

async function executeDatabaseMcpTool(server, name, input = {}) {
    const connection = server?.database_connection || await getDatabaseConnectionForServerAsync(server.id, { includeSecret: true });
    if (!connection) throw new Error('未找到指定的数据库 MCP 连接配置。');
    return executeDatabaseConnectionTool(connection, name, input);
}

async function executeDatabaseConnectionTool(connection, name, input = {}) {
    if (connection.database_type === 'mongodb') {
        return executeMongoTool(connection, name, input);
    }
    return executeSqlTool(connection, name, input);
}

function validateDatabaseConnectionPayload(payload, user) {
    const type = normalizeDatabaseType(payload.database_type || payload.databaseType);
    if (!type) throw createDatabaseMcpError('请选择数据库类型。', 'DB_TYPE_REQUIRED', 400);
    const host = String(payload.host || '').trim();
    const databaseName = String(payload.database_name || payload.databaseName || '').trim();
    const username = String(payload.username || '').trim();
    const port = parseInt(payload.port || DEFAULT_PORTS[type] || 0, 10) || DEFAULT_PORTS[type] || 0;
    const schema = String(payload.schema || '').trim();
    const maxRows = clampLimit(payload.max_rows || payload.maxRows, 100);
    const tableAllowlist = normalizePolicyList(payload.table_allowlist || payload.tableAllowlist || payload.allowed_tables || payload.allowedTables);
    const fieldAllowlist = normalizeFieldAllowlist(payload.field_allowlist || payload.fieldAllowlist || payload.allowed_fields || payload.allowedFields);
    const sensitiveFields = normalizePolicyList(payload.sensitive_fields || payload.sensitiveFields);
    const rowPolicyHint = String(payload.row_policy_hint || payload.rowPolicyHint || '').trim().slice(0, 500);
    const queryTimeoutMs = clampTimeoutMs(payload.query_timeout_ms || payload.queryTimeoutMs || 20000);
    const sqlCostEstimate = payload.sql_cost_estimate === false || payload.sql_cost_estimate === 'false'
        || payload.sqlCostEstimate === false || payload.sqlCostEstimate === 'false'
        ? false
        : true;
    const ssl = payload.ssl === true || payload.ssl === 'true';
    // 显式「信任自签名证书」开关，默认关闭（即校验证书防 MITM）
    const allowSelfSigned = payload.allow_self_signed === true || payload.allow_self_signed === 'true'
        || payload.allowSelfSigned === true || payload.allowSelfSigned === 'true';

    if (type === 'sqlite') {
        if (!databaseName) throw createDatabaseMcpError('请填写 SQLite 文件路径。', 'DB_SQLITE_PATH_REQUIRED', 400);
        resolveSafeSqlitePath(databaseName);
    } else {
        if (!host || !databaseName) throw createDatabaseMcpError('请填写数据库主机和数据库名。', 'DB_HOST_OR_NAME_REQUIRED', 400);
        if (!username && type !== 'mongodb') throw createDatabaseMcpError('请填写数据库用户名。', 'DB_USERNAME_REQUIRED', 400);
        // 数据库驱动的 host 字段只接受主机名或裸 IP。拒绝 Unix socket 路径、
        // [IPv6] 形式、host:port 和空白，避免绕过出站主机策略。
        if (/[\s\[\]\\/]/.test(host) || (host.includes(':') && require('net').isIP(host) !== 6)) {
            throw createDatabaseMcpError('数据库主机必须是合法主机名或裸 IP 地址，不能包含端口、方括号、路径或空白。', 'DB_HOST_INVALID', 400);
        }
        const restrictPrivateHostsToAdmin = process.env.MCP_RESTRICT_PRIVATE_DATABASE_HOSTS_TO_ADMIN !== 'false';
        // 字面量主机名的快速拦截（无需 DNS、同步）：普通用户禁配内网/本机地址。
        // 真正的 DNS 解析后 IP 校验（防把内网/loopback/云元数据藏在域名背后的 SSRF，并防 TOCTOU/DNS-rebinding）
        // 在连接时由各驱动助手统一执行已校验主机解析，此处保持同步契约。
        if (restrictPrivateHostsToAdmin && isPrivateHost(host) && !isAdmin(user)) {
            throw createDatabaseMcpError('普通用户不能配置内网或本机数据库地址。', 'MCP_PRIVATE_HOST_RESTRICTED', 403);
        }
    }

    return {
        database_type: type,
        host,
        port,
        database_name: databaseName,
        username,
        password: String(payload.password || ''),
        // 携带已校验的请求用户，供测试连接（testDatabaseConnection）阶段沿用同一内网放行策略；
        // 该字段不会被持久化（入库仅取明确字段），仅在内存对象中传递。
        _owner: user || null,
        options: {
            schema,
            ssl,
            maxRows,
            allowSelfSigned,
            tableAllowlist,
            fieldAllowlist,
            sensitiveFields,
            rowPolicyHint,
            queryTimeoutMs,
            sqlCostEstimate
        }
    };
}

function assertDatabaseConnectionSharingPolicy(connection, { shared = false } = {}) {
    if (!shared) return connection;
    const tableAllowlist = Array.isArray(connection?.options?.tableAllowlist)
        ? connection.options.tableAllowlist
        : [];
    if (tableAllowlist.length === 0) {
        throw createDatabaseMcpError('共享数据库连接必须配置表白名单，不能使用完全开放的默认治理范围。', 'DB_SHARED_TABLE_ALLOWLIST_REQUIRED', 400);
    }
    return connection;
}

module.exports = {
    mongoReadPipeline,
    DEFAULT_PORTS,
    executeDatabaseMcpTool,
    executeDatabaseConnectionTool,
    buildDatabaseTestConnectionConfig,
    getDatabaseConnectionForServerAsync,
    listDatabaseConnectionMcpTools,
    listDatabaseMcpTools,
    normalizeDatabaseConnection,
    normalizeDatabaseType,
    normalizeDatabaseConnectionError,
    testDatabaseConnection,
    validateDatabaseConnectionPayload,
    assertDatabaseConnectionSharingPolicy
};
