'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { hasWindowsSigningCredential, normalizeWindowsCertificateSha1 } = require('./desktop_update_signing');

const DEFAULT_LOCAL_PUBLISHER = 'Pivot Local Dev';

function ensureWindowsSelfSignedCertificate(publisher = DEFAULT_LOCAL_PUBLISHER) {
    if (process.platform !== 'win32') return false;
    try {
        const checkCmd = `Get-ChildItem Cert:\\CurrentUser\\My -CodeSigningCert | Where-Object { $_.Subject -like '*${publisher}*' } | Select-Object -First 1 -ExpandProperty Thumbprint`;
        const existing = cp.execSync(`powershell -NoProfile -Command "${checkCmd}"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        if (existing) return normalizeWindowsCertificateSha1(existing) || false;

        console.log(`[desktop-sign] 未检测到代码签名凭据，正在自动创建本地自签名开发证书: CN=${publisher}...`);
        const createCmd = `New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=${publisher}' -CertStoreLocation Cert:\\CurrentUser\\My`;
        cp.execSync(`powershell -NoProfile -Command "${createCmd}"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        });
        const created = cp.execSync(`powershell -NoProfile -Command "${checkCmd}"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim();
        const thumbprint = normalizeWindowsCertificateSha1(created);
        if (!thumbprint) throw new Error('本地自签名证书创建后未读取到 SHA-1 指纹。');
        console.log(`[desktop-sign] 本地自签名证书创建成功: CN=${publisher}`);
        return thumbprint;
    } catch (err) {
        console.warn(`[desktop-sign] 自动创建自签名证书失败 (可手动指定证书): ${err.message}`);
        return false;
    }
}

function getWindowsCertificateSha256(thumbprint) {
    if (process.platform !== 'win32' || !thumbprint) return '';
    try {
        const normalized = String(thumbprint).replace(/[^a-f0-9]/gi, '');
        if (!/^[a-f0-9]{40}$/i.test(normalized)) return '';
        const cmd = `Get-ChildItem Cert:\\CurrentUser\\My | Where-Object { $_.Thumbprint -eq '${normalized}' } | ForEach-Object { [System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash($_.RawData)).Replace('-', '').ToLower() }`;
        const output = cp.execSync(`powershell -NoProfile -Command "${cmd}"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim().toLowerCase();
        return /^[a-f0-9]{64}$/.test(output) ? output : '';
    } catch (_) {
        return '';
    }
}

function isLocalhostUrl(url) {
    if (!url) return true;
    try {
        const parsed = new URL(url);
        return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
    } catch (_) {
        return true;
    }
}

function ensureDefaultDistributionConfig(rootDir) {
    const root = path.resolve(rootDir || path.resolve(__dirname, '..'));
    const tmpDir = path.join(root, '.tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const configPath = path.join(tmpDir, 'dist-config.json');

    let existingConfig = null;
    if (fs.existsSync(configPath)) {
        try {
            existingConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        } catch (_) {
            existingConfig = null;
        }
    }

    const devConfigPath = path.join(root, 'config.json');
    let baseConfig = {};
    try {
        baseConfig = JSON.parse(fs.readFileSync(devConfigPath, 'utf8'));
    } catch (_) {}

    const defaultRemoteUrl = String(process.env.PIVOT_DESKTOP_DEFAULT_REMOTE_URL || 'http://192.168.10.20:3000/').trim();
    const targetRemoteUrl = !isLocalhostUrl(baseConfig.remoteUrl)
        ? baseConfig.remoteUrl
        : defaultRemoteUrl;
    const needsInsecureHttp = targetRemoteUrl.startsWith('http://');
    const shouldRegenerate = !existingConfig
        || isLocalhostUrl(existingConfig.remoteUrl)
        || (needsInsecureHttp && !existingConfig.autoUpdate?.allowInsecureHttp);

    if (shouldRegenerate) {
        let targetOrigin = '';
        try {
            targetOrigin = new URL(targetRemoteUrl).origin;
        } catch (_) {}

        const distConfig = {
            mode: baseConfig.mode || 'remote',
            environmentName: 'Pivot Production',
            remoteUrl: targetRemoteUrl,
            partition: 'persist:pivot-client',
            windowTitle: baseConfig.windowTitle || 'Pivot 智枢',
            allowExternalOpen: false,
            allowedExternalOrigins: [],
            sandbox: true,
            lockServerConfig: false,
            autoUpdate: {
                enabled: true,
                url: '',
                path: '/downloads/',
                checkOnStart: true,
                checkIntervalMinutes: 30,
                autoDownload: true,
                installOnQuit: false,
                publisherName: DEFAULT_LOCAL_PUBLISHER,
                allowUntrustedRoot: true,
                allowInsecureHttp: needsInsecureHttp,
                allowedOrigins: targetOrigin ? [targetOrigin] : []
            }
        };
        fs.writeFileSync(configPath, JSON.stringify(distConfig, null, 2) + '\n', 'utf8');
    }
    return configPath;
}

function autoProvisionDesktopEnvironment(rootDir, env = process.env, options = {}) {
    const root = path.resolve(rootDir || path.resolve(__dirname, '..'));
    const isWindowsTarget = options.platform === 'win32' || (process.platform === 'win32' && !options.platform);

    if (isWindowsTarget && !options.isDirBuild) {
        const hasSigning = hasWindowsSigningCredential(env);
        const hasPublisher = Boolean(String(env.PIVOT_WINDOWS_UPDATE_PUBLISHER || '').trim());

        const allowIntranetSelfSigned = options.allowIntranetSelfSigned === true
            || String(env.PIVOT_ALLOW_INTRANET_SELF_SIGNED || '').trim().toLowerCase() === 'true';

        if (options.requireTrustedSigning === true && (!hasSigning || !hasPublisher) && !allowIntranetSelfSigned) {
            throw new Error('Windows 正式更新包必须显式提供 PIVOT_WINDOWS_UPDATE_PUBLISHER，以及 CSC_LINK、WIN_CSC_LINK、PIVOT_WINDOWS_CERTIFICATE_SHA1 或 PIVOT_WINDOWS_CERTIFICATE_SUBJECT。开发机自签名证书不能用于生产自动更新。');
        }

        // 未发布的本机联调包或局域网放行模式仍可使用当前用户证书库中的自签名证书。
        let certSha1 = normalizeWindowsCertificateSha1(env.PIVOT_WINDOWS_CERTIFICATE_SHA1);
        if ((!options.requireTrustedSigning || allowIntranetSelfSigned) && (!hasSigning || !hasPublisher)) {
            const thumbprint = ensureWindowsSelfSignedCertificate(DEFAULT_LOCAL_PUBLISHER);
            if (thumbprint) {
                if (!hasPublisher) env.PIVOT_WINDOWS_UPDATE_PUBLISHER = DEFAULT_LOCAL_PUBLISHER;
                if (!hasSigning) env.PIVOT_WINDOWS_CERTIFICATE_SHA1 = thumbprint;
                certSha1 = thumbprint;
            }
        }

        if (allowIntranetSelfSigned && !env.PIVOT_UPDATE_CERT_SHA256 && certSha1) {
            const certSha256 = getWindowsCertificateSha256(certSha1);
            if (certSha256) env.PIVOT_UPDATE_CERT_SHA256 = certSha256;
        }

        if (!String(env.PIVOT_DISTRIBUTION_CONFIG || '').trim() && options.requireDistributionConfig === true && !allowIntranetSelfSigned) {
            throw new Error('Windows 正式发布必须显式提供 PIVOT_DISTRIBUTION_CONFIG，禁止使用自动生成的开发分发配置。');
        }

        if (!String(env.PIVOT_DISTRIBUTION_CONFIG || '').trim()) {
            const autoConfigPath = ensureDefaultDistributionConfig(root);
            env.PIVOT_DISTRIBUTION_CONFIG = path.relative(root, autoConfigPath);
            console.log(`[desktop-config] 未显式配置 PIVOT_DISTRIBUTION_CONFIG，自动使用默认分发配置: ${env.PIVOT_DISTRIBUTION_CONFIG}`);
        }
    }
}

module.exports = {
    DEFAULT_LOCAL_PUBLISHER,
    autoProvisionDesktopEnvironment,
    ensureDefaultDistributionConfig,
    ensureWindowsSelfSignedCertificate
};
