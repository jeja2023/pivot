const assert = require('node:assert/strict');
const test = require('node:test');
const {
    addResolvedHostAliases,
    isPublicRemoteHostname,
    isLocalModelHost,
    isLocalModelHostAsync,
    shouldResolveHostAlias,
    normalizeHostAlias
} = require('../server/services/host-classifier');

test('主机分类器能准确判定公共远端域名并跳过 DNS 解析', async () => {
    assert.equal(isPublicRemoteHostname('api.openai.com'), true);
    assert.equal(isPublicRemoteHostname('dashscope.aliyuncs.com'), true);
    assert.equal(isPublicRemoteHostname('api.deepseek.com'), true);
    assert.equal(isPublicRemoteHostname('api.siliconflow.cn'), true);
    assert.equal(isPublicRemoteHostname('openrouter.ai'), true);
    assert.equal(isPublicRemoteHostname('api.groq.com'), true);
    assert.equal(isPublicRemoteHostname('models.mycompany.org'), true);

    // 本地主机名不是公共远端
    assert.equal(isPublicRemoteHostname('localhost'), false);
    assert.equal(isPublicRemoteHostname('127.0.0.1'), false);
    assert.equal(isPublicRemoteHostname('192.168.1.50'), false);
    assert.equal(isPublicRemoteHostname('host.docker.internal'), false);
    assert.equal(isPublicRemoteHostname('ollama-service'), false);

    // shouldResolveHostAlias 对于公网域名返回 false（避免在内网或离线环境中发起阻塞的 DNS 查询）
    assert.equal(shouldResolveHostAlias('api.openai.com'), false);
    assert.equal(shouldResolveHostAlias('api.deepseek.com'), false);
    assert.equal(shouldResolveHostAlias('localhost'), false);
    assert.equal(shouldResolveHostAlias('127.0.0.1'), false);

    const localNames = new Set(['localhost', '127.0.0.1', '192.168.1.100']);
    assert.equal(isLocalModelHost('api.openai.com', localNames), false);
    assert.equal(isLocalModelHost('localhost', localNames), true);
    const isLocal1 = await isLocalModelHostAsync('api.openai.com', localNames);
    assert.equal(isLocal1, false);

    const isLocal2 = await isLocalModelHostAsync('localhost', localNames);
    assert.equal(isLocal2, true);

    const isLocal3 = await isLocalModelHostAsync('127.0.0.1', localNames);
    assert.equal(isLocal3, true);

    const isLocal4 = await isLocalModelHostAsync('192.168.1.100', localNames);
    assert.equal(isLocal4, true);
});

test('主机规范化正确处理多种格式', () => {
    assert.equal(normalizeHostAlias('http://api.deepseek.com:8080/v1'), 'api.deepseek.com');
    assert.equal(normalizeHostAlias('https://[::1]:8000/'), '::1');
    assert.equal(normalizeHostAlias('192.168.1.200:11434'), '192.168.1.200');
    assert.equal(normalizeHostAlias('localhost'), 'localhost');
});


test('本服务自有域名与容器宿主机别名会被解析为本地 IP，用于识别同服务器模型', async () => {
    // 在模拟解析器中验证容器默认行为，避免制备机的显式部署策略覆盖测试条件。
    const previous = new Map(['PIVOT_RUNNING_IN_CONTAINER', 'PIVOT_TRUST_DOCKER_INTERNAL_HOSTS', 'PIVOT_DISABLE_DNS_LOOKUP']
        .map(name => [name, process.env[name]]));
    try {
        process.env.PIVOT_RUNNING_IN_CONTAINER = 'true';
        delete process.env.PIVOT_TRUST_DOCKER_INTERNAL_HOSTS;
        delete process.env.PIVOT_DISABLE_DNS_LOOKUP;
        const names = new Set(['localhost', '127.0.0.1', 'host.docker.internal', 'pivot.company.com', 'api.openai.com']);
        const lookedUp = [];
        await addResolvedHostAliases(names, async host => {
            lookedUp.push(host);
            if (host === 'pivot.company.com') return [{ address: '192.168.10.20' }];
            if (host === 'host.docker.internal') return [{ address: '172.17.0.1' }];
            return [];
        });
        assert.deepEqual(lookedUp.sort(), ['host.docker.internal', 'pivot.company.com']);
        assert.equal(isLocalModelHost('http://192.168.10.20:8000/v1', names), true);
        assert.equal(isLocalModelHost('http://172.17.0.1:11434/v1', names), true);
        assert.equal(isLocalModelHost('https://api.deepseek.com/v1', names), false);
        process.env.PIVOT_TRUST_DOCKER_INTERNAL_HOSTS = 'false';
        await addResolvedHostAliases(new Set(['host.docker.internal']), async host => { lookedUp.push(host); return []; });
        assert.equal(lookedUp.length, 2);
    } finally {
        for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    }
});
