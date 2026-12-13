const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
    assertProductionUpdateReleasePolicy,
    loadDistributionDesktopConfig,
    loadLocalOrTemplateDesktopConfig
} = require('../scripts/desktop_distribution_config');

test('正式桌面构建必须使用独立分发配置，而开发构建可使用仓库配置', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-distribution-config-'));
    const configPath = path.join(root, 'production-client.json');
    try {
        fs.writeFileSync(configPath, JSON.stringify({
            mode: 'remote',
            remoteUrl: 'https://pivot.example.com/',
            stealthSecret: 'must-not-be-used',
            autoUpdate: { enabled: true }
        }));
        assert.deepEqual(loadDistributionDesktopConfig(root, {}, { required: false }), { config: null, sourcePath: '' });
        assert.throws(() => loadDistributionDesktopConfig(root, {}, { required: true }), /PIVOT_DISTRIBUTION_CONFIG/);
        const result = loadDistributionDesktopConfig(root, { PIVOT_DISTRIBUTION_CONFIG: 'production-client.json' }, { required: true });
        assert.equal(result.sourcePath, configPath);
        assert.equal(result.config.remoteUrl, 'https://pivot.example.com/');
        assert.equal(Object.hasOwn(result.config, 'stealthSecret'), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('正式分发配置支持 HTTP 与 HTTPS 自动更新，并支持从 remoteUrl 动态推导', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-distribution-update-policy-'));
    const configPath = path.join(root, 'production-client.json');
    try {
        const write = autoUpdate => fs.writeFileSync(configPath, JSON.stringify({
            mode: 'remote', remoteUrl: 'http://192.168.10.20:9006/', autoUpdate
        }));
        write({ enabled: true, url: 'https://updates.example.com/pivot/', allowedOrigins: ['https://updates.example.com'] });
        assert.equal(loadDistributionDesktopConfig(root, { PIVOT_DISTRIBUTION_CONFIG: 'production-client.json' }, { required: true }).config.autoUpdate.url, 'https://updates.example.com/pivot/');
        write({ enabled: true, url: 'http://192.168.10.20:9006/downloads/' });
        assert.throws(() => loadDistributionDesktopConfig(root, { PIVOT_DISTRIBUTION_CONFIG: 'production-client.json' }, { required: true }), /allowInsecureHttp/);
        write({ enabled: true, url: 'http://192.168.10.20:9006/downloads/', allowInsecureHttp: true });
        assert.equal(loadDistributionDesktopConfig(root, { PIVOT_DISTRIBUTION_CONFIG: 'production-client.json' }, { required: true }).config.autoUpdate.url, 'http://192.168.10.20:9006/downloads/');
        write({ enabled: true, url: '', path: '/downloads/', allowInsecureHttp: true });
        assert.equal(loadDistributionDesktopConfig(root, { PIVOT_DISTRIBUTION_CONFIG: 'production-client.json' }, { required: true }).config.remoteUrl, 'http://192.168.10.20:9006/');
        write({ enabled: true, url: 'ftp://updates.example.com/pivot/' });
        assert.throws(
            () => loadDistributionDesktopConfig(root, { PIVOT_DISTRIBUTION_CONFIG: 'production-client.json' }, { required: true }),
            /必须使用 HTTP 或 HTTPS/
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Windows 自动更新发布必须显式启用更新并固定允许的更新源 Origin', () => {
    const config = {
        mode: 'remote',
        remoteUrl: 'https://pivot.example.com/',
        autoUpdate: {
            enabled: true,
            path: '/downloads/',
            allowedOrigins: ['https://pivot.example.com']
        }
    };
    assert.equal(assertProductionUpdateReleasePolicy(config), 'https://pivot.example.com/downloads/');
    assert.throws(
        () => assertProductionUpdateReleasePolicy({ ...config, autoUpdate: { ...config.autoUpdate, enabled: false } }),
        /autoUpdate\.enabled=true/
    );
    assert.throws(
        () => assertProductionUpdateReleasePolicy({ ...config, autoUpdate: { ...config.autoUpdate, allowedOrigins: [] } }),
        /allowedOrigins/
    );
});

test('缺少本地 config.json 时，非正式构建回退至 config.example.json 模板', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivot-desktop-template-fallback-'));
    try {
        fs.writeFileSync(path.join(root, 'config.example.json'), JSON.stringify({
            mode: 'remote',
            remoteUrl: 'http://192.168.10.20:3000/'
        }));
        const fromTemplate = loadLocalOrTemplateDesktopConfig(root);
        assert.equal(fromTemplate.usedTemplate, true);
        assert.equal(fromTemplate.config.remoteUrl, 'http://192.168.10.20:3000/');

        fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
            mode: 'remote',
            remoteUrl: 'http://192.168.10.99:3000/'
        }));
        const fromLocal = loadLocalOrTemplateDesktopConfig(root);
        assert.equal(fromLocal.usedTemplate, false);
        assert.equal(fromLocal.config.remoteUrl, 'http://192.168.10.99:3000/');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
