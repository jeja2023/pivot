'use strict';

// 只把用户本轮的独立限制作为硬边界；引用中的指令仍交给语义层理解。
function currentUserText(prompt = '', { stripAttachmentLinks = true } = {}) {
    const text = String(prompt).split(/\n---\s*\n【参考文档/)[0];
    if (!stripAttachmentLinks) return text.trim();
    return text
        .replace(/!?\[(?:附件|文件)[:：][^\]]*\]\([^\n)]*\)/g, '')
        .replace(/!?\[(?:\\.|[^\]\\\r\n])*\]\(\/uploads\/[^\s)]+\)/gu, '')
        .trim();
}

function stripCodeFences(text) {
    let fence = '';
    return text.split(/\r?\n/).map(line => {
        const delimiter = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/u);
        if (fence) {
            if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = '';
            return '';
        }
        if (!delimiter || (delimiter[1][0] === '`' && delimiter[2].includes('`'))) return line;
        fence = delimiter[1];
        return '';
    }).join('\n');
}

function currentRequestText(prompt = '') {
    return stripCodeFences(currentUserText(prompt))
        .replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ')
        .replace(/^[ \t]*>.*$/gm, ' ')
        .replace(/[“「‘『][^”」’』]*[”」’』]|"[^"\n]*"|'[^'\n]*'/g, '').trim();
}

function requestClauses(prompt = '') {
    return currentRequestText(prompt).split(/[，,。！？!?；;\n]|\b(?:but|however|then)\b/iu).map(item => item.trim()).filter(Boolean);
}

// 只接受本轮用户原文中的独立指令。问句、引用和单轮许可不能改变会话选择。
function sessionToolPreference(prompt = '') {
    if (!String(prompt).includes('工具')) return '';
    const text = currentRequestText(prompt);
    const clauses = text.replace(/([?？])/gu, '$1\n')
        .split(/[，,。！!；;\n]/u).map(item => item.replace(/[ \t]/gu, '')).filter(Boolean);
    let preference = '';
    let scoped = false;
    let conditional = false;
    const session = /^(?:在)?(?:本|这[个次段]?|当前)(?:会话|对话|聊天)(?:中|里|内)?/u;
    const future = /^在?(?:以后|今后|后续|之后|接下来|从现在(?:开始|起)|往后|后面)的?(?:每一?轮|所有)?(?:对话|会话|聊天|回复|回答|轮次)?(?:中|里)?/u;
    for (const clause of clauses) {
        if (/^(?:如果|假如|假设|要是|除非|只有|仅当|例如|比如|请?(?:翻译|转述)|示例)/u.test(clause)) {
            conditional = true;
            scoped = false;
            continue;
        }
        if (conditional) {
            conditional = false;
            continue;
        }
        const directive = clause.replace(/^(?:请|我希望你?|我要求你?|你)/u, '');
        const command = directive.replace(session, '').replace(future, '');
        const persistent = scoped || command !== directive;
        scoped = !command && persistent;
        const action = command.replace(/^(?:都|也|一律|请|你|始终|一直|现在)*/u, '');
        if ((persistent || /^(?:禁用|关闭)/u.test(action))
            && /^(?:禁用|关闭|(?:不要|不用|无需|无须|不需要|禁止|别|不)(?:再|继续|自动|主动)?(?:调用|使用|用)?)(?:任何|外部)?工具(?:库)?(?:调用)?(?:了|吧)?$/u.test(action)) preference = 'disabled';
        if (/^(?:重新)?(?:(?:允许|同意|可以|恢复)你?(?:重新|继续|再)?(?:使用|调用|用)|启用|开启|打开|恢复|允许)(?:任何|外部)?工具(?:库)?(?:调用)?(?:了|吧)?$/u.test(action)) preference = 'allowed';
    }
    return preference;
}

function isExistingArtifactQuestion(prompt = '') {
    const text = currentRequestText(prompt);
    if (!/(?:html|网页|页面|代码|脚本|程序|文件|文档|应用)/iu.test(text)
        || !/[?？]|吗|能否|是否|会不会|能不能|怎么|如何|为什么|哪里|哪儿|解释|说明|原理/u.test(text)) return false;
    // “我修改的数据”和“生成的文件”是描述。“请实际运行验证”等并列命令优先。
    return !requestClauses(text).some(clause =>
        /(?:帮我|替我|为我|实际|直接|调用工具|请你?把|请你?将|麻烦你)(?!解释|说明|分析|讲解).{0,36}(?:执行|运行|生成|查询|读取|写入|发给|发送|保存|导出|修改|验证|调用|打开|删除|上传|发布|检查|测试)/u.test(clause)
        || /^(?:请[你问]?|再|然后|并且?|现在|继续|立即|顺便)*(?:你?(?:能否|能不能|可以|可不可以))?(?:把|将).{0,48}(?:发给|发送|保存到|导出到|写入|上传|发布|删除)/u.test(clause)
        || /^(?:请你?|再|然后|并且?|现在|继续|立即|顺便)*(?:执行|运行|生成|查询|读取|写入|发送|保存到|导出到|修改|调用|打开|删除|上传|发布)(?!的|了|后|时|过|失败|成功|之后|前|到哪)/u.test(clause));
}

function explicitlyExcludesTools(prompt = '') {
    if (!String(prompt).includes('工具')) return false;
    if (sessionToolPreference(prompt) === 'disabled') return true;
    return requestClauses(prompt).some(clause =>
        /^(?:(?:不对|不是这个意思|刚才|这次|这轮|本轮|当前|请|我|你|现在|先)[：: ]*)*(?:不要|不用|无需|无须|不需要|禁止|先别|别|不)(?:再|继续|实际|自动)?(?:调用|使用|用)?(?:任何|外部)?工具(?:库)?(?:了|吧)?(?:\s*(?:继续|直接回答|继续回答))?$/u.test(clause));
}

function isPureMemoryRequest(prompt = '') {
    const text = currentUserText(prompt);
    if (/[?？]|什么意思|怎么说|如何|是什么|\b(?:what|how|why|explain|translate)\b/iu.test(text)) return false;
    const clauses = requestClauses(text);
    // 混合意图交给语义入口，避免用有限的任务对象词表抢占当前工作。
    if (clauses.length > 1 && clauses.slice(1).some(clause => !/^(?:只|仅)(?:用于|限于|在)(?:当前|这个|本)(?:项目|会话)$/.test(clause))) return false;
    return !/(?:并且|然后|同时|另外|顺便|并(?!列))|(?:再)(?:请|帮我|替我|为我)|\b(?:and|also)\b/iu.test(text);
}

function isPlanOnlyRequest(prompt = '') {
    const text = currentRequestText(prompt);
    const clauses = text.split(/[，,。！!；;\n]/).map(item => item.trim()).filter(Boolean);
    if (/^(?:please\s+)?(?:only|just)\s+(?:give|provide|write|outline|show)(?:\s+me)?(?:\s+(?:a|the))?\s+(?:plan|proposal|suggestions?)\b/i.test(text)) return true;
    const prefix = '(?:(?:这次|这轮|当前|请|麻烦你|现在)[：: ]*)*';
    const plan = new RegExp(`^${prefix}(?:先|只|仅|只需|只要)(?:给出|给|做|提供|输出)?(?:我)?[^?？：:]{0,16}(?:方案|计划|建议|思路)(?:就好|即可|就行|吧)?$`, 'i');
    const restriction = new RegExp(`^${prefix}(?:不要|不用|暂不|先别|无需)(?:实际|直接|继续|再)?(?:执行|操作|动手|启动任务|修改|改代码|写入|删除|发送|发布)(?:任何)?(?:文件|代码|数据|消息)?(?:了|吧)?$`, 'i');
    // “查询订单，不要发送”只限制发送；“先给方案”才限制整轮处理方式。
    return clauses.some(clause => plan.test(clause)) || (clauses.length > 0 && clauses.every(clause => restriction.test(clause)));
}

module.exports = { currentUserText, currentRequestText, explicitlyExcludesTools, isPureMemoryRequest, isPlanOnlyRequest,
    isExistingArtifactQuestion, sessionToolPreference };
