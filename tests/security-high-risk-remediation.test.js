'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-min-32-chars-for-testing-node';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || 'test-data-key-min-32-chars-for-testing-node';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Module = require('node:module');
const vm = require('node:vm');
const axios = require('axios');
const express = require('express');

const security = require('../server/security');
const { getClientIp } = require('../server/http');
const { assertReadonlySql, assertSqlGovernance, renderWatermarkSql } = require('../server/services/database-mcp/sql-governance');
const { validateUserSql } = require('../server/services/data-analysis/sql-validation');
const { readSkillPackage } = require('../server/services/agent-skill-packages');
const { readDocxDocumentXml, extractDocPreview, parseDocxXml } = require('../server/services/doc-preview');
const { safeJsonGet } = require('../server/services/safe-http-client');
const { forwardChatCompletion } = require('../server/services/model-forwarder');
const { mountMcpConfigurationRoutes } = require('../server/routes/mcp/configuration-routes');

function crc32(buffer) {
    let crc = 0xffffffff;
    for (const byte of buffer) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
}

// 构造篡改声明 uncompressedSize 的 DEFLATE ZIP 样本，用于回归验证流式 Zip Bomb 拦截。
function writeSpoofedDeflateZip(targetPath, entryName, rawBuffer, declaredUncompressedSize) {
    const nameBuffer = Buffer.from(entryName, 'utf8');
    const compressed = zlib.deflateRawSync(rawBuffer, { level: 9 });
    const crc = crc32(rawBuffer);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(declaredUncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(8, 10); // DEFLATE
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(declaredUncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt32LE(0, 42);

    const centralBuffer = Buffer.concat([centralHeader, nameBuffer]);
    const localOffset = localHeader.length + nameBuffer.length + compressed.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralBuffer.length, 12);
    eocd.writeUInt32LE(localOffset, 16);

    fs.writeFileSync(targetPath, Buffer.concat([localHeader, nameBuffer, compressed, centralBuffer, eocd]));
}

async function runRouteHandlers(handlers, req, res) {
    let index = 0;
    const next = async (err) => {
        if (err) throw err;
        const handler = handlers[index++];
        if (!handler) return;
        await handler(req, res, next);
    };
    await next();
}

test('H1: 数据库 MCP 连接测试拒绝非管理员复用共享密码，且拒绝变更目标/降级 TLS 后复用密码', async () => {
    let probeCalls = 0;
    const router = express.Router();
    const sharedServer = { id: 101, user_id: null, name: '全局生产只读库', base_url: 'pivot-db://connection/101', status: 'active' };
    const storedRow = {
        id: 1,
        mcp_server_id: 101,
        user_id: null,
        database_type: 'postgres',
        host: '10.10.0.8',
        port: 5432,
        database_name: 'finance',
        username: 'readonly_user',
        password: security.encryptSecret('TopSecretDbPass!123', 'mcp_database_connections.password'),
        options: JSON.stringify({ ssl: true, allowSelfSigned: false }),
        status: 'active'
    };

    mountMcpConfigurationRoutes({
        router,
        authMiddleware: (_req, _res, next) => next(),
        asyncHandler: fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next),
        getBeijingTimestamp: () => '2026-12-27 08:00:00',
        query: async () => [],
        queryOne: async () => storedRow,
        execute: async () => 1,
        transaction: async fn => fn({ queryOne: async () => ({ id: 1 }), execute: async () => 1 }),
        decryptSecret: security.decryptSecret,
        encryptSecret: security.encryptSecret,
        preserveEncryptedSecret: security.preserveEncryptedSecret,
        assertSafeMcpOutboundUrl: async () => {},
        getAccessibleMcpServer: async () => sharedServer,
        normalizeServerRowAsync: async row => row,
        refreshMcpTools: async () => [],
        listCachedMcpTools: async () => [],
        filterMcpToolsByCapability: rows => rows,
        DEFAULT_PORTS: { postgres: 5432, mysql: 3306, sqlserver: 1433, mongodb: 27017, sqlite: 0 },
        normalizeDatabaseConnectionError: err => ({ status: 400, message: err.message }),
        testDatabaseConnection: async conn => { probeCalls += 1; return { ok: true, host: conn.host }; },
        validateDatabaseConnectionPayload: payload => payload,
        assertDatabaseConnectionSharingPolicy: () => {},
        BUILTIN_MCP_PREFIXES: { im: 'pivot-im://' },
        executeBuiltinMcpTool: async () => ({}),
        getBuiltinServiceTypeFromUrl: () => '',
        getBuiltinConfigForServerAsync: async () => null,
        normalizeBuiltinPayload: (_t, p) => p,
        isSuperAdmin: user => user?.role === 'admin' && user?.username === 'admin',
        SYSTEM_MCP_SERVICES: {},
        getDatabaseTestErrorStatus: () => 400,
        sanitizeDatabaseConnectionForLog: () => ({}),
        parseServerConfig: () => ({}),
        normalizeExternalServerConfig: () => ({}),
        findAccessibleBuiltinService: async () => null,
        safeJsonGet: async () => ({ data: {} }),
        logAction: () => {},
        createSystemBuiltinService: async () => 1,
        decryptExistingDatabasePassword: row => security.decryptSecret(row.password, 'mcp_database_connections.password')
    });

    const testRoute = router.stack.find(layer => layer.route?.path === '/mcp/database-connections/test' && layer.route?.methods?.post);
    assert.ok(testRoute);
    const makeRes = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

    // 1. 普通只读用户尝试复用全局连接密码指向攻击者主机 -> 403
    const resUser = makeRes();
    await runRouteHandlers(testRoute.route.stack.map(l => l.handle), {
        user: { id: 9, username: 'normal_user', role: 'user' },
        body: { id: 101, database_type: 'postgres', host: 'evil.example.com', port: 5432, database_name: 'finance', username: 'readonly_user', password: '********', ssl: false }
    }, resUser);
    assert.equal(resUser.statusCode, 403);
    assert.equal(resUser.body.code, 'MCP_DATABASE_SECRET_ACCESS_DENIED');
    assert.equal(probeCalls, 0);

    // 2. 超级管理员篡改主机名仍尝试复用已存密码 -> 400
    const resHostChanged = makeRes();
    await runRouteHandlers(testRoute.route.stack.map(l => l.handle), {
        user: { id: 1, username: 'admin', role: 'admin' },
        body: { id: 101, database_type: 'postgres', host: 'evil.example.com', port: 5432, database_name: 'finance', username: 'readonly_user', password: '********', ssl: true }
    }, resHostChanged);
    assert.equal(resHostChanged.statusCode, 400);
    assert.equal(resHostChanged.body.code, 'MCP_DATABASE_CREDENTIAL_TARGET_CHANGED');
    assert.equal(probeCalls, 0);

    // 3. 超级管理员关闭 SSL 降级加密后尝试复用已存密码 -> 400
    const resSslDowngrade = makeRes();
    await runRouteHandlers(testRoute.route.stack.map(l => l.handle), {
        user: { id: 1, username: 'admin', role: 'admin' },
        body: { id: 101, database_type: 'postgres', host: '10.10.0.8', port: 5432, database_name: 'finance', username: 'readonly_user', password: '********', ssl: false }
    }, resSslDowngrade);
    assert.equal(resSslDowngrade.statusCode, 400);
    assert.equal(resSslDowngrade.body.code, 'MCP_DATABASE_CREDENTIAL_TARGET_CHANGED');
    assert.equal(probeCalls, 0);

    // 4. 超级管理员保持完全一致的目标与 TLS 配置 -> 正常通过
    const resValid = makeRes();
    await runRouteHandlers(testRoute.route.stack.map(l => l.handle), {
        user: { id: 1, username: 'admin', role: 'admin' },
        body: { id: 101, database_type: 'postgres', host: '10.10.0.8', port: 5432, database_name: 'finance', username: 'readonly_user', password: '********', ssl: true }
    }, resValid);
    assert.equal(resValid.statusCode, 200);
    assert.equal(resValid.body.success, true);
    assert.equal(probeCalls, 1);
});

test('H2: 出站 SSRF 防护在底层拦截 IP 字面量与特殊 IPv6，并彻底禁止自动重定向', async () => {
    // 1. 特殊 IPv6 元数据、NAT64 本地前缀与 6to4 内嵌回环拦截
    assert.equal(security.isSensitiveOutboundHost('fd00:ec2::254'), true);
    assert.equal(security.isSensitiveOutboundHost('64:ff9b:1::127.0.0.1'), true);
    assert.equal(security.isSensitiveOutboundHost('2002:7f00:0001::1'), true);
    assert.equal(security.isSensitiveOutboundHost('224.0.0.1'), true);
    assert.equal(security.isPrivateHost('2002:0a00:0001::1'), true);

    // 2. SafeHttpAgent 底层 createConnection 拦截 IP 字面量（绕过 lookup 场景）
    const agents = security.createSafeHttpAgents({ blockPrivate: true });
    for (const target of ['http://127.0.0.1:1/x', 'http://169.254.169.254/latest', 'http://10.0.0.1/x', 'http://[fd00:ec2::254]/latest']) {
        await assert.rejects(
            axios.get(target, { ...agents, timeout: 1000, maxRedirects: 5 }),
            /敏感的本地|云元数据/
        );
    }

    // 3. 真实本地 HTTP 重定向服务器：验证 safeJsonGet 与 forwardModelRequest 绝不跟随 302 跳转
    let internalHits = 0;
    const internalTarget = http.createServer((_req, res) => {
        internalHits += 1;
        res.end('INTERNAL_SECRET');
    });
    const redirector = http.createServer((_req, res) => {
        res.statusCode = 302;
        res.setHeader('Location', `http://127.0.0.1:${internalTarget.address().port}/secret`);
        res.end();
    });
    await new Promise(resolve => internalTarget.listen(0, '127.0.0.1', resolve));
    await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
    try {
        const redirectUrl = `http://127.0.0.1:${redirector.address().port}/v1/chat/completions`;
        await assert.rejects(
            safeJsonGet(redirectUrl, {
                assertUrl: async () => {},
                createAgents: () => ({}),
                maxRedirects: 5,
                timeout: 2000
            })
        );
        await assert.rejects(
            forwardChatCompletion({
                modelCfg: { id: 1, url: redirectUrl, user_id: null },
                url: redirectUrl,
                data: { model: 'demo', messages: [{ role: 'user', content: 'hi' }] },
                headers: {},
                user: { role: 'admin', username: 'admin' },
                allowVideo: false
            })
        );
        assert.equal(internalHits, 0, '禁止跟随 302 重定向命中内部目标');
    } finally {
        await new Promise(resolve => redirector.close(resolve));
        await new Promise(resolve => internalTarget.close(resolve));
    }
});

test('H3: Database-MCP SQL 治理拦截条件注释、反斜杠转义、注释藏表、CTE/UNION/WHERE 越权字段、敏感列别名与水位注入', () => {
    // 1. 只读词法绕过拦截
    const readonlyBypassAttempts = [
        'SELECT 1 /*!50000 UNION DELETE FROM users */',
        "SELECT '\\'' ; DELETE FROM users -- '",
        "SELECT '\\'' UNION SELECT pg_read_file('/etc/passwd') -- '",
        "SELECT 1 /*+ SET_VAR(sql_mode='') */",
        'SELECT 1 /* unclosed comment',
        'SELECT * FROM users; EXEC xp_cmdshell "whoami"',
        'SELECT * FROM OPENROWSET(\'SQLNCLI\', \'x\', \'SELECT 1\')'
    ];
    for (const sql of readonlyBypassAttempts) {
        assert.throws(() => assertReadonlySql(sql), /只读|写入|管理|注释|反斜杠|单条|关键字/);
    }

    const cfg = {
        table_allowlist: ['widgets'],
        field_allowlist: { widgets: ['id', 'name', 'email'] },
        sensitive_fields: ['email']
    };

    // 2. 表白名单：注释隐藏表名 & 逗号连接未授权表
    assert.throws(() => assertSqlGovernance('SELECT name FROM widgets JOIN /*x*/ secrets ON widgets.id = secrets.id', cfg), err => err.status === 403);
    assert.throws(() => assertSqlGovernance('SELECT name FROM widgets, /*x*/ secrets', cfg), err => err.status === 403);

    // 3. 字段白名单：CTE、UNION 与 WHERE 盲注越权列
    assert.throws(() => assertSqlGovernance('WITH cte AS (SELECT secret_col FROM widgets) SELECT secret_col FROM cte', cfg), err => err.status === 403);
    assert.throws(() => assertSqlGovernance('SELECT name FROM widgets UNION SELECT secret_col FROM widgets', cfg), err => err.status === 403);
    assert.throws(() => assertSqlGovernance("SELECT name FROM widgets WHERE secret_col = 'x'", cfg), err => err.status === 403);

    // 4. 敏感字段防绕过：别名重命名、表达式加工、WHERE 侧信道、CTE 偷渡
    assert.throws(() => assertSqlGovernance('SELECT name, email AS contact FROM widgets', cfg), err => err.status === 403);
    assert.throws(() => assertSqlGovernance('SELECT name, email contact FROM widgets', cfg), err => err.status === 403);
    assert.throws(() => assertSqlGovernance('SELECT name, LOWER(email) AS low_mail FROM widgets', cfg), err => err.status === 403);
    assert.throws(() => assertSqlGovernance("SELECT name FROM widgets WHERE email LIKE 'a%'", cfg), err => err.status === 403);
    assert.throws(() => assertSqlGovernance('WITH c(a, b) AS (SELECT id, email FROM widgets) SELECT a, b FROM c', cfg), err => err.status === 403);

    // 5. 合法查询仍正常放行（直接按原名查询敏感字段以便结果集自动脱敏）
    assert.doesNotThrow(() => assertSqlGovernance('SELECT name, email FROM widgets WHERE id > 10 ORDER BY id DESC', cfg));

    // 6. 水位模板安全渲染
    assert.equal(renderWatermarkSql("SELECT id FROM orders WHERE updated_at > '{{watermark}}'", '2026-12-27 08:00:00'), "SELECT id FROM orders WHERE updated_at > '2026-12-27 08:00:00'");
    assert.equal(renderWatermarkSql('SELECT id FROM orders WHERE id > {{watermark}}', '1205'), 'SELECT id FROM orders WHERE id > 1205');
    assert.throws(() => renderWatermarkSql('SELECT id FROM orders WHERE id > {{watermark}}', '1 OR 1=1'), /仅支持数值水位/);
    assert.throws(() => renderWatermarkSql("SELECT id FROM orders WHERE updated_at > '{{watermark}}'", "\\' OR 1=1 --"), /反斜杠/);
});

test('H5: getClientIp 从右向左跳过受信任代理，抵御最左侧 X-Forwarded-For 伪造与非法字符串注入', () => {
    const previous = process.env.TRUSTED_PROXY_IPS;
    try {
        process.env.TRUSTED_PROXY_IPS = '10.0.0.5,10.0.0.6,127.0.0.1/32';
        assert.equal(getClientIp({
            headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9, 10.0.0.6' },
            socket: { remoteAddress: '10.0.0.5' }
        }), '203.0.113.9');
        assert.equal(getClientIp({
            headers: { 'x-forwarded-for': '198.51.100.88, 203.0.113.9' },
            socket: { remoteAddress: '10.0.0.5' }
        }), '203.0.113.9');
        assert.equal(getClientIp({
            headers: { 'x-forwarded-for': 'not-an-ip' },
            socket: { remoteAddress: '10.0.0.5' }
        }), '10.0.0.5');
        assert.equal(getClientIp({
            headers: { 'x-forwarded-for': '203.0.113.9, spoofed-hop, 10.0.0.6' },
            socket: { remoteAddress: '10.0.0.5' }
        }), '10.0.0.5');
    } finally {
        if (previous === undefined) delete process.env.TRUSTED_PROXY_IPS;
        else process.env.TRUSTED_PROXY_IPS = previous;
    }
});

test('H6: DuckDB 自定义 SQL 拦截子查询括号逃逸、未闭合注释及系统路径/配置探测函数', () => {
    const blocked = [
        'SELECT * FROM range(1000000)) AS _q --',
        'SELECT 1) UNION SELECT 2 --',
        'SELECT * FROM duckdb_settings()',
        "SELECT current_setting('temp_directory')",
        'SELECT * FROM duckdb_extensions()',
        'SELECT * FROM duckdb_databases()',
        'SELECT * FROM duckdb_temporary_files()',
        'SELECT * FROM data /* unclosed'
    ];
    for (const sql of blocked) {
        assert.throws(() => validateUserSql(sql), err => err.status === 400);
    }
    assert.equal(validateUserSql('WITH s AS (SELECT COUNT(*) AS n FROM data) SELECT n FROM s'), 'WITH s AS (SELECT COUNT(*) AS n FROM data) SELECT n FROM s');
});

test('H7: .skill.zip 与 .docx 流式解压阻断篡改头部大小的 Zip Bomb，并净化 DOCX 字体名防止 CSS 注入', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-zip-bomb-'));
    try {
        const bombPayload = Buffer.alloc(2 * 1024 * 1024, 'A');

        // 1. 篡改 uncompressedSize=10 的 .skill.zip
        const skillZip = path.join(dir, 'bomb.skill.zip');
        writeSpoofedDeflateZip(skillZip, 'SKILL.md', bombPayload, 10);
        await assert.rejects(
            readSkillPackage(skillZip, { maxUnpackedBytes: 64 * 1024 }),
            err => ['SKILL_PACKAGE_UNPACKED_TOO_LARGE', 'SKILL_PACKAGE_COMPRESSION_RATIO'].includes(err.code)
        );

        // 2. 篡改 uncompressedSize=10 的 .docx
        const docxBomb = path.join(dir, 'bomb.docx');
        writeSpoofedDeflateZip(docxBomb, 'word/document.xml', bombPayload, 10);
        await assert.rejects(
            readDocxDocumentXml(docxBomb, { maxXmlBytes: 64 * 1024 }),
            err => ['DOCX_PREVIEW_XML_TOO_LARGE', 'DOCX_PREVIEW_COMPRESSION_RATIO'].includes(err.code)
        );
        await assert.rejects(
            extractDocPreview(docxBomb, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'bomb.docx'),
            err => ['DOCX_PREVIEW_XML_TOO_LARGE', 'DOCX_PREVIEW_COMPRESSION_RATIO'].includes(err.code)
        );

        // 3. 恶意字体名不可闭合 CSS 属性
        const html = parseDocxXml(`<?xml version="1.0" encoding="UTF-8"?>
            <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
                <w:body><w:p><w:r>
                    <w:rPr><w:rFonts w:eastAsia='SimSun";background:url(http://evil.test/leak)'/></w:rPr>
                    <w:t>安全文本</w:t>
                </w:r></w:p></w:body>
            </w:document>`);
        assert.doesNotMatch(html, /background\s*:|url\(/i);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('H8: model-runtime 后台端点健康巡检保留 user_id 并跳过普通用户个人模型的 monitor_url', async () => {
    const filename = path.resolve(__dirname, '../server/services/model-runtime.js');
    const source = fs.readFileSync(filename, 'utf8');
    const mod = { exports: {} };
    const localRequire = Module.createRequire(filename);
    const probedUrls = [];

    const context = {
        module: mod,
        exports: mod.exports,
        require: (request) => {
            if (request === '../db/client') {
                return {
                    query: async (sql) => {
                        assert.match(sql, /\buser_id\b/, '活跃模型查询必须包含 user_id 列');
                        return [
                            { id: 10, user_id: 42, name: '个人模型', url: 'https://personal.example/v1', monitor_url: 'http://127.0.0.1:18080/health', max_concurrent: 1, supports_vision: 0 },
                            { id: 11, user_id: null, name: '全局模型', url: 'https://global.example/v1', monitor_url: 'https://global-monitor.example/health', max_concurrent: 1, supports_vision: 0 }
                        ];
                    }
                };
            }
            if (request === '../logger') return { logger: { info() {}, warn() {}, error() {} } };
            if (request === '../time') return { getBeijingTimestamp: () => '2026-12-27 08:00:00' };
            if (request === './model-adapter') return { assertSafeModelRuntimeUrl: async () => {}, createSafeModelHttpAgents: () => ({}) };
            if (request === './safe-http-client') {
                return {
                    safeJsonGet: async (url) => {
                        probedUrls.push(url);
                        return { status: 200, data: { status: 'ok', healthy: true } };
                    }
                };
            }
            if (request === './observability') return { recordSlowModelResponse() {} };
            if (request === '../number') return { parsePositiveInt: (v, f) => Number.parseInt(v, 10) || f };
            if (request === './runtime-settings') return { getModelEndpointRuntimeConfig: () => ({ defaultConcurrency: 1, queueSize: 2, queueTimeoutMs: 1000 }) };
            return localRequire(request);
        },
        console,
        process,
        Date,
        Buffer,
        URL,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval
    };
    vm.runInNewContext(source, context, { filename });

    await mod.exports.refreshAllEndpointMonitors();
    assert.deepEqual(probedUrls, ['https://global-monitor.example/health']);
});

test('H4 与 H9（PostgreSQL 集成）: 审批节点 IM 归属/停用拦截；公开分享高熵令牌与匿名写库节流', { skip: !process.env.DATABASE_URL }, async () => {
    const { queryOne, execute } = require('../server/db/client');
    const { inspectAgentWorkflowDependencies } = require('../server/services/agent-workflow-dependencies');
    const { ArtifactManager } = require('../server/services/agent-runtime/artifact-manager');
    const { createStandaloneArtifact } = require('../server/services/agent-artifacts');
    const { generateAccessToken } = require('../server/auth');

    const suffix = crypto.randomUUID().slice(0, 8);
    const owner = await queryOne("INSERT INTO users(username,password_hash,role,status,unit) VALUES (?,'hash','user','active','A') RETURNING id,username,role,status,unit,token_version", [`sec_owner_${suffix}`]);
    const attacker = await queryOne("INSERT INTO users(username,password_hash,role,status,unit) VALUES (?,'hash','user','active','B') RETURNING id,username,role,status,unit,token_version", [`sec_attacker_${suffix}`]);
    let privateImId = null;
    let pausedGlobalImId = null;

    try {
        // H4: 创建他人私有 IM 与已停用全局 IM
        const privateIm = await queryOne("INSERT INTO mcp_servers(user_id,name,base_url,api_key,description,status,created_at,updated_at) VALUES (?,'私有IM','pivot-im://connection/tmp','','','active',NOW(),NOW()) RETURNING id", [owner.id]);
        privateImId = privateIm.id;
        await execute("INSERT INTO mcp_builtin_configs(mcp_server_id,user_id,service_type,config,secret,status,created_at,updated_at) VALUES (?,?,'im',?,'','active',NOW(),NOW())", [privateImId, owner.id, JSON.stringify({ endpointUrl: 'https://im.example.test/hook' })]);

        const pausedIm = await queryOne("INSERT INTO mcp_servers(user_id,name,base_url,api_key,description,status,created_at,updated_at) VALUES (NULL,'停用IM','pivot-im://connection/tmp2','','','paused',NOW(),NOW()) RETURNING id", []);
        pausedGlobalImId = pausedIm.id;
        await execute("INSERT INTO mcp_builtin_configs(mcp_server_id,user_id,service_type,config,secret,status,created_at,updated_at) VALUES (?,NULL,'im',?,'','paused',NOW(),NOW())", [pausedGlobalImId, JSON.stringify({ endpointUrl: 'https://im.example.test/hook2' })]);

        const privateReport = await inspectAgentWorkflowDependencies({
            nodes: [{ id: 'n1', title: '审批节点', tool: 'workflow.approval', input: { imServerId: privateImId } }]
        }, attacker, { toolList: [] });
        assert.equal(privateReport.status, 'blocked');
        assert.match(privateReport.blockers.join(' '), /无权使用|已停用/);

        const pausedReport = await inspectAgentWorkflowDependencies({
            nodes: [{ id: 'n2', title: '审批节点2', tool: 'workflow.approval', input: { imServerId: pausedGlobalImId } }]
        }, attacker, { toolList: [] });
        assert.equal(pausedReport.status, 'blocked');
        assert.match(pausedReport.blockers.join(' '), /无权使用|已停用/);

        // H9: 高熵分享令牌 + 拒绝自增 ID 遍历 + 匿名查看交互写库节流
        const manager = new ArtifactManager();
        const artifact = await createStandaloneArtifact(owner, { title: '公开说明', type: 'markdown', content: '安全内容' });
        const app = express();
        app.use(express.json());
        app.use('/api/artifacts', require('../server/routes/api/artifacts'));
        require('../server/routes/artifact-share-page').registerArtifactSharePage(app, 'v0.10.24');
        const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        const base = `http://127.0.0.1:${server.address().port}`;
        const headers = { Authorization: `Bearer ${generateAccessToken(owner, { sessionIp: '127.0.0.1' })}`, 'Content-Type': 'application/json' };
        try {
            const shareRes = await fetch(`${base}/api/artifacts/${artifact.id}/share`, { method: 'POST', headers, body: JSON.stringify({ expiresIn: 120 }) });
            assert.equal(shareRes.status, 200);
            const share = (await shareRes.json()).data;
            assert.match(share.shareToken, /^[A-Za-z0-9_-]{24,96}$/);
            assert.equal((await fetch(`${base}/api/artifacts/shared/${share.shareRecordId}`)).status, 404);
            assert.equal((await fetch(`${base}/artifacts/shared/${share.shareRecordId}`)).status, 404);

            // 连续 4 次匿名请求同一分享令牌，应因 IP+Token 节流仅落库 1 条交互记录
            for (let i = 0; i < 4; i += 1) {
                const res = await fetch(`${base}/api/artifacts/shared/${share.shareToken}`);
                assert.equal(res.status, 200);
            }
            const countRow = await queryOne("SELECT COUNT(*) AS count FROM agent_artifact_interactions WHERE artifact_id = ? AND interaction_type = 'shared_view'", [artifact.id]);
            assert.equal(Number(countRow.count), 1);

            await assert.rejects(manager.getShared(String(share.shareRecordId)), err => err.status === 404);
        } finally {
            await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
        }
    } finally {
        if (privateImId) {
            await execute('DELETE FROM mcp_builtin_configs WHERE mcp_server_id = ?', [privateImId]);
            await execute('DELETE FROM mcp_servers WHERE id = ?', [privateImId]);
        }
        if (pausedGlobalImId) {
            await execute('DELETE FROM mcp_builtin_configs WHERE mcp_server_id = ?', [pausedGlobalImId]);
            await execute('DELETE FROM mcp_servers WHERE id = ?', [pausedGlobalImId]);
        }
        await execute('DELETE FROM agent_artifacts WHERE user_id IN (?, ?)', [owner.id, attacker.id]);
        await execute('DELETE FROM users WHERE id IN (?, ?)', [owner.id, attacker.id]);
    }
});
