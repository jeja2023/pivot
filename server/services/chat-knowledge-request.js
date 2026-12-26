'use strict';

const { currentRequestText, currentUserText } = require('./chat-request-constraints');

// 授权只读本轮请求。查找的标题可以加引号，提取主题时保留标题本身。
const LIBRARY = '(?:(?:目前|当前|现有|现在|已有|我们|我的|全部|所有|系统|本单位|本公司|公司|内部)(?:的)?){0,3}(?:知识库|专题库|资料库|文档库)';
const SEARCH = '(?:查询|查阅|查找|查一查|查|搜索|搜一搜|搜|检索|寻找|找)(?:一下)?';
const LEAD = '^(?:(?:请|帮我|麻烦|先|直接|帮忙)\\s*)*';
const SEARCH_PREFIX = new RegExp(LEAD + '(?:(?:从|在|到|用|使用)?\\s*' + LIBRARY + '(?:中|里|内)?\\s*(?:帮我|请)?\\s*' + SEARCH
    + '|' + SEARCH + '\\s*' + LIBRARY + '(?:中|里|内)?(?:的)?)', 'iu');
const BASED_ON = new RegExp(LEAD + '(?:根据|依据|基于|参照|参考|结合|使用|用|引用|按照|从|在)\\s*' + LIBRARY
    + '(?:中|里|内)?(?:的)?(?=\\s*(?:回答|解释|说明|介绍|核对|引用|总结|概括|梳理|提炼|整理|归纳|撰写|写|编写|生成|起草|制作|列出|给出|分析|对比|比较|提取|[，,:：])|.{1,40}(?:回答|总结|梳理|整理|起草|写一|有哪些|是什么|怎么|如何|多少|几天|标准|规定))', 'iu');
const ENGLISH_SEARCH = /^(?:please\s+)?(?:search|query|look\s+up|retrieve\s+from|answer\s+from|use)\s+(?:the\s+|our\s+)?knowledge\s*base\b(?:\s+(?:for|to))?/iu;
// “当前专题/当前专题库”指代会话已选专题；“当前知识库/目前知识库”泛指当前可访问的全部知识库，不应误判为未解析指代。
const REFERENCE = /(?:(?:这个|该|上述|上面|此|刚才的|之前的)(?:的)?(?:知识库|专题库|专题|资料库)|当前(?:的)?(?:专题库|专题))/u;
const MENTIONS = /^(?:@[^\s@，。！？?,;；]+\s+)+/u;

function explicitlyRequestsKnowledgeSearch(prompt = '') {
    const text = currentRequestText(prompt).replace(MENTIONS, '');
    return SEARCH_PREFIX.test(text) || BASED_ON.test(text) || ENGLISH_SEARCH.test(text);
}

function knowledgeSearchText(prompt = '') {
    const raw = currentUserText(prompt).replace(MENTIONS, '');
    if (!explicitlyRequestsKnowledgeSearch(prompt)) return raw.trim();
    // “查一下写字楼管理办法”中的“写”属于标题，只有要求生成内容时才剥离写作指令。
    const topic = SEARCH_PREFIX.test(raw)
        ? raw.replace(SEARCH_PREFIX, '').replace(/^[\s，,：:]*(?:关于|有关)\s*/u, '')
        : raw.replace(BASED_ON, '').replace(ENGLISH_SEARCH, '')
            .replace(/^[\s，,：:]*(?:请)?(?:总结|概括|梳理|整理|介绍|说明|核对|提炼|分析|列出|撰写|编写|起草|生成|写)(?:一下|一份|一篇)?\s*/u, '');
    return topic.replace(/^[\s，,：:]+/u, '').trim() || raw;
}

function refersToKnowledgeScope(prompt = '') {
    return REFERENCE.test(currentRequestText(prompt));
}

function isKnowledgeFollowUp(prompt = '') {
    const text = currentRequestText(prompt).replace(MENTIONS, '').replace(/\s+/gu, '').replace(/[？?！!。]+$/u, '');
    if (!text || text.length > 60 || text.startsWith('@') || explicitlyRequestsKnowledgeSearch(prompt)
        || /换个|换一|另一个|另外|新问题|新话题|改查|改为查询/u.test(text)) return false;
    if (REFERENCE.test(text)) return true;
    const detail = text.replace(/^(?:那(?:么)?|请问)[，,]?/u, '');
    return /^(?:具体|相关|所需|需要的|办理|提交|申请|适用|报销|审批|处理|办理的|提交的)?(?:期限|时限|时间|条件|材料|手续|流程|责任|处罚|例外|标准|范围|要求|依据|费用|金额|上限|多久|几天|多少|谁审批|怎么办理|如何办理)(?:呢|是什么|是多少|有哪些|如何|是什么时候|要多久|怎么算|怎么定|是多少天)?$/u.test(detail)
        || /^(?:实习生|试用期|[\p{Script=Han}]{0,6}(?:员工|人员|职工|合同工)|其他人|今年|去年|明年|周末|节假日)(?:呢|也适用吗|怎么办|怎么算|可以吗)$/u.test(detail)
        || /^(?:这个(?:流程|规定|规则|要求)|该(?:流程|规则|制度|条款|规定)|上述|上面提到的|刚才提到的|他们|它|其中|还需要|还包括|还要).{0,32}$|^(?:具体呢|然后呢|还有呢|怎么办|有什么例外)$/u.test(detail);
}

module.exports = { explicitlyRequestsKnowledgeSearch, knowledgeSearchText, refersToKnowledgeScope, isKnowledgeFollowUp };
