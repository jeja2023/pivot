/* Security Utilities */
const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const { logger, scrubUrl } = require('./logger');
const { isAdmin } = require('./permissions');
const { clearDirSizeCache } = require('./services/dir-size-cache');
const dnsPromises = dns.promises;

const projectRoot = path.resolve(__dirname, '..');
const encryptedPrefix = 'enc:v1:';
const encryptedV2Prefix = 'enc:v2:';
const uploadRoot = process.env.PIVOT_UPLOAD_DIR || process.env.UPLOAD_DIR
    ? path.resolve(process.env.PIVOT_UPLOAD_DIR || process.env.UPLOAD_DIR)
    : path.join(projectRoot, 'uploads');

function getEncryptionKey() {
    const source = process.env.DATA_ENCRYPTION_KEY;
    if (!String(source || '').trim()) throw new Error('DATA_ENCRYPTION_KEY 未配置，拒绝使用 JWT_SECRET 作为数据加密密钥。');
    return crypto.createHash('sha256').update(source || '').digest();
}

function assertPlainSecretInput(value) {
    if (String(value || '').startsWith(encryptedPrefix) || String(value || '').startsWith(encryptedV2Prefix)) {
        const error = new Error('凭据字段不得直接提交已加密密文。');
        error.status = 400;
        error.code = 'ENCRYPTED_SECRET_INPUT_REJECTED';
        throw error;
    }
}

function encryptSecret(value, context = 'pivot.secret') {
    if (!value) return '';
    assertPlainSecretInput(value);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
    cipher.setAAD(Buffer.from(String(context || 'pivot.secret'), 'utf8'));
    const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${encryptedV2Prefix}${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function preserveEncryptedSecret(value, context = 'pivot.secret') {
    if (!value) return '';
    if (String(value).startsWith(encryptedPrefix) || String(value).startsWith(encryptedV2Prefix)) return String(value);
    return encryptSecret(value, context);
}

function decryptSecret(value, context = 'pivot.secret') {
    if (!value || (!String(value).startsWith(encryptedPrefix) && !String(value).startsWith(encryptedV2Prefix))) return value || '';
    try {
        const raw = String(value);
        const isV2 = raw.startsWith(encryptedV2Prefix);
        const payload = raw.slice(isV2 ? encryptedV2Prefix.length : encryptedPrefix.length);
        const [ivText, tagText, encryptedText] = payload.split('.');
        const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(ivText, 'base64url'));
        if (isV2) decipher.setAAD(Buffer.from(String(context || 'pivot.secret'), 'utf8'));
        decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
        return Buffer.concat([
            decipher.update(Buffer.from(encryptedText, 'base64url')),
            decipher.final()
        ]).toString('utf8');
    } catch (e) {
        // 兼容早期调用方用默认上下文生成的 v2 密文；明确绑定到业务字段
        // 的密文不会匹配此回退，因此仍不能跨字段复制。
        if (String(value).startsWith(encryptedV2Prefix) && String(context || 'pivot.secret') !== 'pivot.secret') {
            try {
                const [ivText, tagText, encryptedText] = String(value).slice(encryptedV2Prefix.length).split('.');
                const fallback = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(ivText, 'base64url'));
                fallback.setAAD(Buffer.from('pivot.secret', 'utf8'));
                fallback.setAuthTag(Buffer.from(tagText, 'base64url'));
                const plain = Buffer.concat([fallback.update(Buffer.from(encryptedText, 'base64url')), fallback.final()]).toString('utf8');
                logger.warn({ context: String(context || '') }, '检测到历史默认上下文加密凭据，建议尽快重新保存以升级为字段绑定上下文');
                return plain;
            } catch (_) {}
        }
        throw new Error('密钥解密失败，请检查 DATA_ENCRYPTION_KEY 配置是否一致。');
    }
}

function mappedIpv4Address(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const bytes = parseIpv6Bytes(host);
    if (bytes && bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
        return Array.from(bytes.slice(12)).join('.');
    }
    return '';
}

// Node 的 net.isIP() 只告诉我们输入是 IPv6，不会把压缩、全展开和 IPv4
// 映射形式归一化。安全策略必须按地址的数值网段判断，不能依赖字符串前缀。
function parseIpv6Bytes(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (net.isIP(host) !== 6) return null;
    const sections = host.split('::');
    if (sections.length > 2) return null;

    const expand = value => {
        if (!value) return [];
        const tokens = value.split(':');
        if (tokens.some(token => token === '')) return null;
        const result = [];
        tokens.forEach((token, index) => {
            if (token.includes('.')) {
                if (index !== tokens.length - 1 || net.isIP(token) !== 4) return;
                const octets = token.split('.').map(Number);
                result.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
                return;
            }
            if (!/^[0-9a-f]{1,4}$/.test(token)) return;
            result.push(parseInt(token, 16));
        });
        return result;
    };

    const left = expand(sections[0]);
    const right = expand(sections.length === 2 ? sections[1] : '');
    if (!left || !right) return null;
    const missing = sections.length === 2 ? 8 - left.length - right.length : 0;
    if ((sections.length === 2 && missing < 1) || (sections.length === 1 && left.length !== 8)) return null;
    const hextets = sections.length === 2
        ? [...left, ...Array(missing).fill(0), ...right]
        : left;
    if (hextets.length !== 8) return null;
    const bytes = Buffer.alloc(16);
    hextets.forEach((value, index) => {
        bytes[index * 2] = value >> 8;
        bytes[index * 2 + 1] = value & 0xff;
    });
    return bytes;
}

function isIpv6LoopbackOrUnspecified(bytes) {
    if (!bytes) return false;
    const unspecified = bytes.every(byte => byte === 0);
    const loopback = bytes.slice(0, 15).every(byte => byte === 0) && bytes[15] === 1;
    return unspecified || loopback;
}

function isIpv6PrivateOrLinkLocal(bytes) {
    if (!bytes) return false;
    const uniqueLocal = (bytes[0] & 0xfe) === 0xfc; // fc00::/7
    const linkLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80; // fe80::/10
    return uniqueLocal || linkLocal;
}

function normalizeHostForPolicy(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const bytes = parseIpv6Bytes(host);
    // IPv4 兼容的 IPv6 地址可以访问与 IPv4 相同的目标。
    if (bytes && bytes.slice(0, 12).every(byte => byte === 0) && !isIpv6LoopbackOrUnspecified(bytes)) {
        return Array.from(bytes.slice(12)).join('.');
    }
    return mappedIpv4Address(host) || host;
}

function isNat64WellKnownPrefix(bytes) {
    return Boolean(bytes && bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes.slice(4, 12).every(byte => byte === 0));
}

function isNat64LocalPrefix(bytes) {
    return Boolean(bytes && bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes[4] === 0 && bytes[5] === 1);
}

function isAwsIpv6Metadata(bytes) {
    return Boolean(
        bytes
        && bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2
        && bytes.slice(4, 14).every(byte => byte === 0)
        && bytes[14] === 0x02 && bytes[15] === 0x54
    );
}

function isIpv6Multicast(bytes) {
    return Boolean(bytes && bytes[0] === 0xff);
}

function extract6to4Ipv4(bytes) {
    if (!bytes || bytes[0] !== 0x20 || bytes[1] !== 0x02) return '';
    return `${bytes[2]}.${bytes[3]}.${bytes[4]}.${bytes[5]}`;
}

function extractTeredoIpv4Addresses(bytes) {
    if (!bytes || bytes[0] !== 0x20 || bytes[1] !== 0x01 || bytes[2] !== 0 || bytes[3] !== 0) return [];
    const serverIpv4 = `${bytes[4]}.${bytes[5]}.${bytes[6]}.${bytes[7]}`;
    const clientIpv4 = `${bytes[12] ^ 0xff}.${bytes[13] ^ 0xff}.${bytes[14] ^ 0xff}.${bytes[15] ^ 0xff}`;
    return [serverIpv4, clientIpv4];
}

function isPrivateHost(hostname) {
    const host = normalizeHostForPolicy(hostname);
    if (['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host)) return true;
    if (host.endsWith('.local') || host.endsWith('.internal')) return true;

    const ipType = net.isIP(host);
    if (ipType === 4) {
        const parts = host.split('.').map(Number);
        return parts[0] === 10 ||
            parts[0] === 127 ||
            (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
            (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
            (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) ||
            (parts[0] === 192 && parts[1] === 168) ||
            (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) ||
            (parts[0] === 169 && parts[1] === 254) ||
            parts[0] >= 224 ||
            parts[0] === 0;
    }
    if (ipType === 6) {
        const bytes = parseIpv6Bytes(host);
        if (isIpv6LoopbackOrUnspecified(bytes) || isIpv6PrivateOrLinkLocal(bytes)
            || isNat64WellKnownPrefix(bytes) || isNat64LocalPrefix(bytes) || isIpv6Multicast(bytes)) {
            return true;
        }
        const embedded6to4 = extract6to4Ipv4(bytes);
        if (embedded6to4 && isPrivateHost(embedded6to4)) return true;
        const teredoAddresses = extractTeredoIpv4Addresses(bytes);
        if (teredoAddresses.some(addr => isPrivateHost(addr))) return true;
        return false;
    }
    return false;
}

function isSensitiveOutboundHost(hostname) {
    const host = normalizeHostForPolicy(hostname);
    if (['localhost', 'metadata.google.internal'].includes(host)) return true;

    const ipType = net.isIP(host);
    if (ipType === 4) {
        const parts = host.split('.').map(Number);
        return parts[0] === 0 ||
            parts[0] === 127 ||
            (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
            (parts[0] === 169 && parts[1] === 254) ||
            parts[0] >= 224;
    }
    if (ipType === 6) {
        const bytes = parseIpv6Bytes(host);
        if (isIpv6LoopbackOrUnspecified(bytes) || isAwsIpv6Metadata(bytes)
            || isNat64WellKnownPrefix(bytes) || isNat64LocalPrefix(bytes) || isIpv6Multicast(bytes)
            || Boolean(bytes && bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80)) {
            return true;
        }
        const embedded6to4 = extract6to4Ipv4(bytes);
        if (embedded6to4 && isSensitiveOutboundHost(embedded6to4)) return true;
        const teredoAddresses = extractTeredoIpv4Addresses(bytes);
        if (teredoAddresses.some(addr => isSensitiveOutboundHost(addr))) return true;
        return false;
    }
    return false;
}

function isLoopbackHost(hostname) {
    const host = normalizeHostForPolicy(hostname);
    if (host === 'localhost' || host === '::1') return true;
    if (net.isIP(host) === 4) {
        const parts = host.split('.').map(Number);
        return parts[0] === 127;
    }
    if (net.isIP(host) === 6) return isIpv6LoopbackOrUnspecified(parseIpv6Bytes(host));
    return false;
}

// 校验主机名（含 DNS 解析后的 IP）不指向 loopback / link-local / 云元数据等敏感目标。
// 不拦截普通局域网（RFC1918）地址，便于本机/内网模型与 MCP 服务接入。
function buildUnsafeOutboundError() {
    return new Error('出站 URL 指向敏感的本地、链路本地或云元数据地址。');
}

function assertSafeResolvedAddress(hostname, address, options = {}) {
    const blockPrivate = options.blockPrivate === true;
    const allowExplicitLoopback = options.allowExplicitLoopback === true &&
        isLoopbackHost(hostname) &&
        isLoopbackHost(address);

    if (
        (isSensitiveOutboundHost(address) && !allowExplicitLoopback) ||
        (blockPrivate && isPrivateHost(address) && !allowExplicitLoopback)
    ) {
        throw buildUnsafeOutboundError();
    }
}

function createSafeLookup(options = {}) {
    // 每个 Agent 使用独立的 pin 缓存：首次连接解析并校验通过后，后续 socket
    // 复用同一组地址，不再重新查询 DNS，从而消除校验与 TCP 连接之间的 rebinding 窗口。
    const pinnedAddresses = new Map();
    return (hostname, lookupOptions, callback) => {
        let cb = callback;
        let opts = lookupOptions;
        if (typeof lookupOptions === 'function') {
            cb = lookupOptions;
            opts = {};
        }

        const safeOptions = opts || {};
        const cacheKey = normalizeHostForPolicy(hostname);
        const family = Number(safeOptions.family) || 0;
        const fromCache = pinnedAddresses.get(cacheKey);
        const returnPinned = addresses => {
            const compatible = family
                ? addresses.filter(item => Number(item.family) === family)
                : addresses;
            if (!compatible.length) {
                const error = new Error(`无法为 ${hostname} 找到匹配 IPv${family} 的已固定地址。`);
                error.code = 'ENOTFOUND';
                return cb(error);
            }
            if (safeOptions.all) return cb(null, compatible.map(item => ({ ...item })));
            const selected = compatible[0];
            return cb(null, selected.address, selected.family);
        };
        if (fromCache?.length) return returnPinned(fromCache);

        dns.lookup(hostname, { ...safeOptions, all: true, verbatim: true }, (err, records) => {
            if (err) return cb(err);
            try {
                const addresses = (Array.isArray(records) ? records : [{ address: records, family: family || net.isIP(records) }])
                    .filter(item => item && item.address)
                    .map(item => ({ address: item.address, family: Number(item.family) || net.isIP(item.address) }));
                addresses.forEach(item => assertSafeResolvedAddress(hostname, item.address, options));
                if (!addresses.length) {
                    const error = new Error(`主机 ${hostname} 没有可用解析地址。`);
                    error.code = 'ENOTFOUND';
                    return cb(error);
                }
                pinnedAddresses.set(cacheKey, addresses);
                return returnPinned(addresses);
            } catch (safeErr) {
                return cb(safeErr);
            }
        });
    };
}

function hasSecretEncryptionKey() {
    return Boolean(String(process.env.DATA_ENCRYPTION_KEY || '').trim());
}

function deriveEncryptionKey(source) {
    return crypto.createHash('sha256').update(String(source || '')).digest();
}

function encryptSecretWithKey(value, source, context = 'pivot.encryption-rotation') {
    if (!value) return '';
    assertPlainSecretInput(value);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', deriveEncryptionKey(source), iv);
    cipher.setAAD(Buffer.from(String(context || 'pivot.encryption-rotation'), 'utf8'));
    const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${encryptedV2Prefix}${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptSecretWithKey(value, source, context = 'pivot.encryption-rotation') {
    if (!value || (!String(value).startsWith(encryptedPrefix) && !String(value).startsWith(encryptedV2Prefix))) return value || '';
    const raw = String(value);
    const isV2 = raw.startsWith(encryptedV2Prefix);
    const payload = raw.slice(isV2 ? encryptedV2Prefix.length : encryptedPrefix.length);
    const [ivText, tagText, encryptedText] = payload.split('.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveEncryptionKey(source), Buffer.from(ivText, 'base64url'));
    // 旧轮转密文为 v1；新轮转结果绑定固定的轮转用途 AAD。
    if (isV2) decipher.setAAD(Buffer.from(String(context || 'pivot.encryption-rotation'), 'utf8'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(encryptedText, 'base64url')), decipher.final()]).toString('utf8');
}

function createSafeAgentClass(BaseAgent) {
    return class SafeOutboundAgent extends BaseAgent {
        constructor(agentOptions, outboundPolicy) {
            super(agentOptions);
            this._pivotOutboundPolicy = outboundPolicy;
        }

        createConnection(connectOptions, callback) {
            if (process.env.ALLOW_SENSITIVE_OUTBOUND_URLS !== 'true') {
                const rawHost = String(connectOptions?.host || connectOptions?.hostname || connectOptions?.servername || '').trim();
                const normalizedHost = rawHost.replace(/^\[|\]$/g, '');
                if (normalizedHost) {
                    try {
                        // Node.js net.Socket.connect 对 IP 字面量会跳过自定义 lookup 回调，
                        // 必须在真正建立底层连接前强制按安全策略校验 IP 字面量与主机名。
                        if (net.isIP(normalizedHost) !== 0) {
                            assertSafeResolvedAddress(normalizedHost, normalizedHost, this._pivotOutboundPolicy);
                        } else {
                            assertSafeOutboundHostname(normalizedHost, this._pivotOutboundPolicy);
                        }
                    } catch (safeErr) {
                        if (typeof callback === 'function') {
                            process.nextTick(() => callback(safeErr));
                            return undefined;
                        }
                        throw safeErr;
                    }
                }
            }
            return super.createConnection(connectOptions, callback);
        }
    };
}

const SafeHttpAgent = createSafeAgentClass(http.Agent);
const SafeHttpsAgent = createSafeAgentClass(https.Agent);

function createSafeHttpAgents(options = {}) {
    const lookup = createSafeLookup(options);
    return {
        httpAgent: new SafeHttpAgent({ keepAlive: false, lookup }, options),
        httpsAgent: new SafeHttpsAgent({ keepAlive: false, lookup }, options)
    };
}

function assertSafeOutboundHostname(hostname, options = {}) {
    if (process.env.ALLOW_SENSITIVE_OUTBOUND_URLS === 'true') return;
    const blockPrivate = options.blockPrivate === true;
    const allowExplicitLoopback = options.allowExplicitLoopback === true && isLoopbackHost(hostname);

    if (
        (isSensitiveOutboundHost(hostname) && !allowExplicitLoopback) ||
        (blockPrivate && isPrivateHost(hostname) && !allowExplicitLoopback)
    ) {
        throw buildUnsafeOutboundError();
    }

}

async function assertSafeOutboundHost(hostname, options = {}) {
    assertSafeOutboundHostname(hostname, options);
    if (process.env.ALLOW_SENSITIVE_OUTBOUND_URLS === 'true' || net.isIP(hostname)) return;

    let records = [];
    try {
        records = await dnsPromises.lookup(hostname, { all: true, verbatim: true });
    } catch (e) {
        if (options.failClosedDns === true) {
            const error = new Error(`主机 ${hostname} 无法解析。`);
            error.code = e.code || 'ENOTFOUND';
            throw error;
        }
        return;
    }

    try {
        records.forEach(record => assertSafeResolvedAddress(hostname, record.address, options));
    } catch (e) {
        throw new Error('出站 URL 解析到敏感的本地、链路本地或云元数据地址。');
    }
}

function getSafeOutboundOptionsForUser(user, {
    allowPrivateEnv = 'ALLOW_PRIVATE_MODEL_URLS',
    allowExplicitLoopbackForAdmin = false
} = {}) {
    const allowPrivateForAdmin = process.env[allowPrivateEnv] !== 'false' && isAdmin(user);
    return {
        blockPrivate: !allowPrivateForAdmin,
        allowExplicitLoopback: allowExplicitLoopbackForAdmin && allowPrivateForAdmin
    };
}

function createSafeHttpAgentsForUser(user, options = {}) {
    return createSafeHttpAgents(getSafeOutboundOptionsForUser(user, options));
}

async function assertSafeOutboundUrl(rawUrl, user, options = {}) {
    const parsed = validateModelUrl(rawUrl, user);
    const allowPrivateForAdmin = process.env.ALLOW_PRIVATE_MODEL_URLS !== 'false' && isAdmin(user);
    const allowExplicitLoopback = options.allowExplicitLoopbackForAdmin === true
        && allowPrivateForAdmin
        && isLoopbackHost(parsed.hostname);
    await assertSafeOutboundHost(parsed.hostname, {
        blockPrivate: !allowPrivateForAdmin,
        allowExplicitLoopback
    });
    return parsed;
}

// MCP / IM webhook 出站守卫：复用协议与凭据校验，并在调用时（含 DNS 解析）拦截
// 敏感目标，关闭 DNS rebinding 与云元数据 SSRF；普通用户不能访问内网目标。
async function assertSafeMcpOutboundUrl(rawUrl, user = null) {
    const parsed = validateMcpEndpointUrl(rawUrl);
    const allowPrivateForAdmin = process.env.ALLOW_PRIVATE_MCP_URLS !== 'false' && isAdmin(user);
    const allowExplicitLoopback = allowPrivateForAdmin && isLoopbackHost(parsed.hostname);
    if (isPrivateHost(parsed.hostname) && !allowPrivateForAdmin) {
        throw new Error('非管理员用户不可配置私有或本地 MCP 服务端点。');
    }
    await assertSafeOutboundHost(parsed.hostname, {
        blockPrivate: !allowPrivateForAdmin,
        allowExplicitLoopback
    });
    return parsed;
}

function hostAllowedByList(hostname) {
    const allowList = (process.env.MODEL_URL_ALLOWLIST || '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
    if (allowList.length === 0) return true;
    const host = String(hostname || '').toLowerCase();
    return allowList.some(item => host === item || host.endsWith(`.${item}`));
}

function validateModelUrl(rawUrl, user) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch (e) {
        throw new Error('模型端点 URL 地址格式非法。');
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('模型端点 URL 必须使用 HTTP 或 HTTPS 协议。');
    }
    if (parsed.username || parsed.password) {
        throw new Error('模型端点 URL 不得包含用户名或密码凭据。');
    }
    if (!hostAllowedByList(parsed.hostname)) {
        throw new Error('模型端点主机未在允许白名单中。');
    }

    const allowPrivateForAdmin = process.env.ALLOW_PRIVATE_MODEL_URLS !== 'false' && isAdmin(user);
    if (isPrivateHost(parsed.hostname) && !allowPrivateForAdmin) {
        throw new Error('非管理员用户不可配置私有或本地模型端点。');
    }

    return parsed;
}

function validateMcpEndpointUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch (e) {
        const err = new Error('MCP 服务端点 URL 格式非法。');
        err.status = 400;
        throw err;
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
        const err = new Error('MCP 服务端点 URL 必须使用 HTTP 或 HTTPS 协议。');
        err.status = 400;
        throw err;
    }
    if (parsed.username || parsed.password) {
        const err = new Error('MCP 服务端点 URL 不得包含用户名或密码凭据。');
        err.status = 400;
        throw err;
    }
    return parsed;
}

const { escapeCsvCell } = require('./csv');

function parseCsvLine(line) {
    const cells = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const char = line[i];
        const next = line[i + 1];
        if (char === '"' && inQuotes && next === '"') {
            current += '"';
            i++;
        } else if (char === '"') {
            inQuotes = !inQuotes;
        } else if (char === ',' && !inQuotes) {
            cells.push(current.trim());
            current = '';
        } else {
            current += char;
        }
    }
    cells.push(current.trim());
    return cells;
}

function removeAttachmentFiles(attachments) {
    const results = [];
    let changed = false;
    for (const attachment of attachments) {
        const filePath = attachment.file_path;
        const result = {
            id: attachment.id,
            filePath,
            ok: true,
            removed: false,
            skipped: false,
            error: ''
        };
        results.push(result);

        if (!filePath) continue;
        const relativePath = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const target = relativePath.startsWith('uploads/')
            ? path.resolve(uploadRoot, relativePath.slice('uploads/'.length))
            : path.resolve(projectRoot, relativePath);
        if (target === uploadRoot || !isPathInsideUploadRoot(target)) {
            result.skipped = true;
            logger.warn({ filePath }, '附件清理已跳过不安全路径');
            continue;
        }
        try {
            if (fs.existsSync(target)) {
                fs.rmSync(target, { force: true, maxRetries: 5, retryDelay: 80 });
                result.removed = true;
                changed = true;
            }
            let dir = path.dirname(target);
            while (dir.startsWith(uploadRoot + path.sep) && dir !== uploadRoot) {
                if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
                    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
                    changed = true;
                }
                dir = path.dirname(dir);
            }
        } catch (e) {
            result.ok = false;
            result.error = e.message;
            logger.warn({ filePath, err: e.message }, '附件清理删除文件失败');
        }
    }
    if (changed) clearDirSizeCache();
    return results;
}

async function removeAttachmentFilesAsync(attachments) {
    const results = [];
    let changed = false;
    for (const attachment of attachments || []) {
        const filePath = attachment.file_path;
        const result = { id: attachment.id, filePath, ok: true, removed: false, skipped: false, error: '' };
        results.push(result);
        if (!filePath) continue;
        const relativePath = String(filePath).replace(/\\/g, '/').replace(/^\/+/, '');
        const target = relativePath.startsWith('uploads/')
            ? path.resolve(uploadRoot, relativePath.slice('uploads/'.length))
            : path.resolve(projectRoot, relativePath);
        if (target === uploadRoot || !isPathInsideUploadRoot(target)) {
            result.skipped = true;
            logger.warn({ filePath }, '附件清理已跳过不安全路径');
            continue;
        }
        try {
            await fs.promises.rm(target, { force: true, maxRetries: 5, retryDelay: 80 });
            result.removed = true;
            changed = true;
            let dir = path.dirname(target);
            while (dir.startsWith(uploadRoot + path.sep) && dir !== uploadRoot) {
                try {
                    const entries = await fs.promises.readdir(dir);
                    if (entries.length !== 0) break;
                    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
                    changed = true;
                } catch (_) { break; }
                dir = path.dirname(dir);
            }
        } catch (e) {
            result.ok = false;
            result.error = e.message;
            logger.warn({ filePath, err: e.message }, '附件清理删除文件失败');
        }
    }
    if (changed) clearDirSizeCache();
    return results;
}

function isPathInsideUploadRoot(targetPath) {
    const target = path.resolve(targetPath);
    return target === uploadRoot || target.startsWith(uploadRoot + path.sep);
}

function encodeUrlPathSegment(segment) {
    return encodeURIComponent(String(segment)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeAttachmentUrl(filePath, token = '') {
    const normalizedPath = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalizedPath.startsWith('uploads/') || normalizedPath.includes('\0')) return '';
    const parts = normalizedPath.split('/');
    if (parts.some(part => !part || part === '.' || part === '..')) return '';

    const encodedPath = '/' + parts.map(encodeUrlPathSegment).join('/');
    const cleanToken = String(token || '').trim();
    return cleanToken ? `${encodedPath}?token=${encodeURIComponent(cleanToken)}` : encodedPath;
}

function resolveUploadUrlPath(uploadUrl) {
    const cleanUrl = String(uploadUrl || '').split(/[?#]/)[0];
    let decodedUrl;
    try {
        decodedUrl = decodeURIComponent(cleanUrl);
    } catch (e) {
        return null;
    }
    if (!decodedUrl.startsWith('/uploads/') || decodedUrl.includes('\0')) return null;

    const relativePath = decodedUrl.slice('/uploads/'.length);
    if (!relativePath || relativePath.split(/[\\/]/).some(part => part === '..')) return null;

    const target = path.resolve(uploadRoot, relativePath);
    if (!isPathInsideUploadRoot(target)) return null;
    return target;
}

function toProjectRelativePath(targetPath) {
    const target = path.resolve(targetPath);
    if (!isPathInsideUploadRoot(target)) return '';
    const uploadRelative = path.relative(uploadRoot, target).replace(/\\/g, '/');
    return uploadRelative ? `uploads/${uploadRelative}` : 'uploads';
}

// 常见密钥字段名称（统一小写比较）
const SECRET_FIELD_NAMES = new Set([
    'api_key', 'apikey', 'api-key',
    'authorization', 'auth', 'token', 'access_token', 'refresh_token', 'id_token',
    'secret', 'client_secret', 'password', 'passwd', 'pwd',
    'cookie', 'session', 'set-cookie',
    'private_key', 'privatekey'
]);

const SECRET_VALUE_PATTERNS = [
    /sk-[a-zA-Z0-9_-]{16,}/g,
    /(Bearer\s+)[a-zA-Z0-9_\-\.]{16,}/gi,
    /enc:v1:[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g,
    /enc:v2:[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+/g,
    /eyJ[a-zA-Z0-9_\-]{10,}\.[a-zA-Z0-9_\-]{10,}\.[a-zA-Z0-9_\-]{5,}/g
];

const SECRET_PLACEHOLDER = '[REDACTED]';

function maskSecretString(text) {
    let output = String(text || '');
    for (const pattern of SECRET_VALUE_PATTERNS) {
        output = output.replace(pattern, (match, prefix) => {
            if (prefix) return `${prefix}${SECRET_PLACEHOLDER}`;
            return SECRET_PLACEHOLDER;
        });
    }
    output = output.replace(/([?&])([^=&\s]+)=([^&\s]*)/g,
        (_match, separator, name, value) => separator + scrubUrl(`/?${name}=${value}`).slice(2));
    return output;
}

// 递归脱敏对象 / 数组中的密钥字段；不会修改原对象
function redactSecrets(value, depth = 0, state = { ancestors: new WeakSet(), nodes: 0 }) {
    if (depth > 6 || ++state.nodes > 10000) return '[超限内容已省略]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return maskSecretString(value);
    if (typeof value !== 'object') return value;
    if (state.ancestors.has(value)) return '[循环引用已省略]';
    state.ancestors.add(value);
    if (Array.isArray(value)) {
        const result = value.slice(0, 1000).map(item => redactSecrets(item, depth + 1, state));
        if (value.length > 1000) result.push('[超限内容已省略]');
        state.ancestors.delete(value);
        return result;
    }
    const result = {};
    let fields = 0;
    for (const [key, val] of Object.entries(value)) {
        if (++fields > 1000 || state.nodes >= 10000) { result['已省略内容'] = '[超限内容已省略]'; break; }
        const lowered = String(key).toLowerCase();
        if (lowered === 'stack' || lowered === 'stacktrace' || lowered === 'error_stack') {
            result[key] = val ? '[STACK_OMITTED]' : val;
        } else if (SECRET_FIELD_NAMES.has(lowered) || lowered.includes('secret') || lowered.includes('token') || lowered.endsWith('_key')) {
            result[key] = val ? SECRET_PLACEHOLDER : val;
        } else {
            Object.defineProperty(result, key, { value: redactSecrets(val, depth + 1, state), enumerable: true, configurable: true, writable: true });
        }
    }
    state.ancestors.delete(value);
    return result;
}

function redactAuditDetails(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return JSON.stringify(redactSecrets(value));
    const text = String(value);
    try {
        const parsed = JSON.parse(text);
        const redacted = redactSecrets(parsed);
        if (redacted && typeof redacted === 'object' && !Array.isArray(redacted) && typeof redacted.url === 'string') {
            redacted.url = redacted.url.replace(/([?&](?:token|access_token|api_key|apikey|key|signature|sig|secret|password)=)[^&\s]+/gi, '$1[REDACTED]');
        }
        return JSON.stringify(redacted);
    } catch (_) {
        return maskSecretString(text)
            .replace(/([?&](?:token|access_token|api_key|apikey|key|signature|sig|secret|password)=)[^&\s]+/gi, '$1[REDACTED]');
    }
}

module.exports = {
    encryptSecret,
    preserveEncryptedSecret,
    hasSecretEncryptionKey,
    encryptSecretWithKey,
    decryptSecret,
    decryptSecretWithKey,
    validateModelUrl,
    validateMcpEndpointUrl,
    assertSafeOutboundUrl,
    assertSafeMcpOutboundUrl,
    assertSafeOutboundHost,
    assertSafeOutboundHostname,
    createSafeHttpAgents,
    createSafeHttpAgentsForUser,
    createSafeLookup,
    getSafeOutboundOptionsForUser,
    normalizeHostForPolicy,
    isPrivateHost,
    isLoopbackHost,
    isSensitiveOutboundHost,
    escapeCsvCell,
    parseCsvLine,
    removeAttachmentFiles,
    removeAttachmentFilesAsync,
    encodeAttachmentUrl,
    resolveUploadUrlPath,
    toProjectRelativePath,
    isPathInsideUploadRoot,
    redactSecrets,
    redactAuditDetails,
    maskSecretString
};
