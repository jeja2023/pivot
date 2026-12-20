'use strict';

const keys = ['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'];
const states = ['visible', 'hidden', 'attached', 'detached'];
const targetSchema = {
    type: 'object', additionalProperties: false,
    properties: {
        selector: { type: 'string', maxLength: 500 }, role: { type: 'string', maxLength: 80 },
        name: { type: 'string', maxLength: 500 }, text: { type: 'string', maxLength: 500 }, exact: { type: 'boolean' }
    },
    description: '指定唯一元素，使用 selector、role 和 name 或 text。'
};
const sessionFields = {
    sessionId: { type: 'string', pattern: '^[a-f0-9]{32}$', description: '仅使用本任务 browser.start 返回的会话标识。' },
    tabId: { type: 'string', pattern: '^[a-f0-9]{32}$', description: '当前会话标签标识，默认当前标签。' }
};

// 无法根据按钮文字或表单类型排除自动提交，所有写入都按有副作用处理。
const actions = {
    start: ['开启单站点会话', '仅访问一个已授权 Origin。后续沿用设备、浏览器、站点和 sessionId，完成后调用 close。', []],
    fill: ['填写普通字段', '禁止填写密码、验证码和凭据。可能触发自动保存。', ['target', 'value']],
    select: ['选择网页选项', '按选项的实际值选择，可能触发自动保存。', ['target', 'value']],
    press: ['在目标元素按键', '仅允许指定按键，回车可能提交表单。', ['target', 'key']],
    wait: ['等待页面元素', '在本机等待元素状态，不刷新页面。', ['target']],
    tabs: ['列出会话标签', '仅列出当前会话同站点标签及活动标识。', []],
    switch_tab: ['切换会话标签', '切换至指定的同站点标签。', ['tabId']],
    close_tab: ['关闭会话标签', '关闭指定标签，可能丢失未保存内容。', ['tabId']],
    takeover: ['交由用户操作', '登录、验证码和身份验证请由用户在本机完成，继续前重新核对。', []],
    download: ['下载到本机', '点击目标后由用户选择本机交付目录，只回传文件名、字节数及摘要。', ['target']],
    close: ['结束浏览器会话', '关闭此次任务的全部标签并清理临时配置。', []]
};
const browserActions = Object.keys(actions).map(action => 'browser.' + action);
const browserWrites = new Set(['browser.click', 'browser.fill', 'browser.select', 'browser.press', 'browser.download', 'browser.close_tab']);
const browserReads = new Set(['browser.wait', 'browser.tabs']);
function sessionObservation(tool) {
    return tool.localBrowserConnector === true && browserReads.has(tool.name);
}
function browserContract(name) {
    const read = browserReads.has(name);
    return {
        risk: read ? 'medium' : 'high', requiresApproval: !read, side_effect: !read,
        idempotent: read, concurrency: 'exclusive', cacheable: false,
        timeout: { default_seconds: 360, max_seconds: 600 }
    };
}

function browserSessionTools(common) {
    const fields = {
        ...common.properties, ...sessionFields, target: targetSchema,
        value: { type: 'string', maxLength: 16000, description: '普通非敏感文本或选项值，不传密码、验证码或密钥。' },
        key: { type: 'string', enum: keys }, state: { type: 'string', enum: states }
    };
    return Object.entries(actions).map(([action, [title, description, required]]) => {
        const names = [...Object.keys(common.properties), ...required];
        if (action !== 'start') names.push('sessionId');
        if (!['start', 'tabs', 'close'].includes(action)) names.push('tabId');
        if (action === 'wait') names.push('state');
        return {
            name: 'browser.' + action, title, description,
            inputSchema: {
                type: 'object', additionalProperties: false,
                required: ['deviceId', 'browserId', 'url', ...(action === 'start' ? [] : ['sessionId']), ...required],
                properties: Object.fromEntries(names.map(key => [key, fields[key]]))
            }
        };
    });
}

function sessionInput(name, input, target, invalid) {
    const action = name.slice(8);
    const required = actions[action]?.[2] || (action === 'click' ? ['target'] : []);
    const result = {};
    const rejectInvalidParameters = () => { throw invalid('请核对会话、标签和该动作的参数。', 'LOCAL_BROWSER_ACTION_INVALID'); };
    if (input.timeoutMs !== undefined && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 5000 || input.timeoutMs > 180000)) rejectInvalidParameters();
    if (action === 'start' && (input.sessionId !== undefined || input.tabId !== undefined)) rejectInvalidParameters();
    if (action !== 'start') {
        if (!/^[a-f0-9]{32}$/.test(input.sessionId || '') || typeof input.sessionId !== 'string') rejectInvalidParameters();
        result.sessionId = input.sessionId;
    }
    if (required.includes('tabId') || input.tabId !== undefined) {
        if (['tabs', 'close'].includes(action) || typeof input.tabId !== 'string' || !/^[a-f0-9]{32}$/.test(input.tabId)) rejectInvalidParameters();
        result.tabId = input.tabId;
    }
    if (required.includes('target')) {
        if (Number(!!target.selector) + Number(!!target.text) + Number(!!target.role) !== 1
            || !!target.role !== !!target.name) rejectInvalidParameters();
    }
    if (required.includes('value')) {
        if (typeof input.value !== 'string' || input.value.length > 16000 || action === 'select' && !input.value) rejectInvalidParameters();
        result.value = input.value;
    }
    if (action === 'press') {
        if (!keys.includes(input.key)) rejectInvalidParameters();
        result.key = input.key;
    }
    if (action === 'wait') {
        if (input.state !== undefined && !states.includes(input.state)) rejectInvalidParameters();
        result.state = input.state || 'visible';
    }
    return result;
}

function requiresInteractiveGrant(name) {
    const short = String(name).replace(/^mcp\.0\./, '');
    return browserWrites.has(short) || ['blender.create', 'blender.revise', 'blender.render', 'blender.export'].includes(short);
}

module.exports = { browserActions, browserSessionTools, sessionInput, sessionFields, targetSchema, browserContract, sessionObservation, requiresInteractiveGrant };
