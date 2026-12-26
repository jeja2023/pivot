'use strict';

const repository = require('../repositories/knowledge');
const { normalizeRetrievalScope } = require('./rag-index/retrieval-scope-builder');
const { attachCitationKeys } = require('./rag-index/citation-keys');
const { logger } = require('../logger');
const { currentRequestText } = require('./chat-request-constraints');
const { refersToKnowledgeScope } = require('./chat-knowledge-request');

const CATALOG_LIMIT = 100;
const LOCAL_PATH_EXCLUSION = /(?:本机|电脑|本地文件|文件夹|磁盘|路径|附件)/u;
const CATALOG_CONTENT_EXCLUSION = /(?:内容|讲了|讲什么|摘要|概述|概要|总结|概括|详细|条款|规定|规则|标准|流程|条件|要求|办法|制度|政策|刑期|处罚|金额|天数|功能|作用|有什么用|怎么用|如何使用|上传|创建|删除|新建|配置|设置|关于|写|撰写|起草|生成|制作|翻译|润色|改写)/u;
const DOC_INVENTORY_CUE = '(?:有哪些|有什么|都有哪些|都有什么|包含哪些|包括哪些|收录了?哪些|存了?哪些|上传了?哪些|有?哪几[个份篇条项本类]?|有几[个份篇条项本类]|几[个份篇条项本类]|有多少[个份篇条项本类]?|多少[个份篇条项本类]?|共(?:有)?几[个份篇条项本类]?|一共(?:有)?几[个份篇条项本类]?|列出|列举|查看|显示|清单|目录|名称|名字|列表|数量|总数)';
const DOC_CATALOG_PATTERN = new RegExp(
    `${DOC_INVENTORY_CUE}.{0,15}(?:文档|文件|资料)|(?:文档|文件|资料).{0,12}(?:有哪些|有什么|都有哪些|都有什么|有?哪几[个份篇条项本类]?|有几[个份篇条项本类]|有多少[个份篇条项本类]?|名称|名字|列表|清单|目录|多少|数量|总数)`,
    'u'
);
const COLLECTION_CATALOG_PATTERN = /(?:(?:有哪些|有什么|都有哪些|都有什么|有?哪几[个项类套]?|有几[个项类套]|有多少[个项类套]?|多少[个项类套]?|共(?:有)?几[个项类套]?|一共(?:有)?几[个项类套]?|列出|列举|查看|显示).{0,10}(?:知识库|专题库|专题|资料库)(?:(?:列表|清单|目录|名称|名字|数量|总数|分类|专题)|(?:呢|吗|呀|啊)?[？?！!。,.，]*$)|(?:知识库|专题库|专题|资料库)(?:里|中|内|里面|当中)?(?:目前|当前|现在|现有|一共|总共|共)?(?:都有|有|包含|包括|分为)?(?:哪些|什么|哪几[个项类份篇条套]?|几[个项类份篇条套]|多少[个项类份篇条套]?|列表|清单|目录|名称|名字|数量|总数)(?:专题|专题库|知识库|项|类|个)?(?:呢|吗|呀|啊)?[？?！!。,.，]*$)/u;
const SCOPED_CATALOG_PATTERN = /^(?:(?:请|帮我|麻烦)?(?:查询|查看|列出|列举|显示|看看)?(?:目前|当前|现在|里面|其中)?(?:一共|总共|共)?(?:都有|有|包含|包括)?(?:哪些|什么|哪几[个项份篇条类]?|几[个项份篇条类]|多少[个项份篇条类]?|目录|清单|列表|名称|名字|数量|总数))(?:文档|文件|资料|项|个|份)?(?:呢|吗|呀|啊)?[？?！!。,.，]*$/u;

function stripMentionAndSpaces(value = '') {
    return String(value).replace(/(?:^|\s)@[^\s@]+/gu, ' ').replace(/\s+/g, '');
}

function isKnowledgeCollectionCatalogQuestion(value = '') {
    const text = stripMentionAndSpaces(value);
    if (!text || LOCAL_PATH_EXCLUSION.test(text) || CATALOG_CONTENT_EXCLUSION.test(text)) return false;
    if (!/(?:知识库|专题库|专题|资料库)/u.test(text)) return false;
    return !DOC_CATALOG_PATTERN.test(text) && COLLECTION_CATALOG_PATTERN.test(text);
}

function isKnowledgeCatalogQuestion(value = '', { scoped = false } = {}) {
    const text = stripMentionAndSpaces(value);
    if (!text || LOCAL_PATH_EXCLUSION.test(text) || CATALOG_CONTENT_EXCLUSION.test(text)) return false;
    if (/(?:知识库|专题库|专题|资料库|文档|文件|资料)/u.test(text)) {
        if (DOC_CATALOG_PATTERN.test(text) || COLLECTION_CATALOG_PATTERN.test(text)) return true;
    }
    return Boolean(scoped && SCOPED_CATALOG_PATTERN.test(text));
}

function isKnowledgeOverviewQuestion(value = '', { scoped = false } = {}) {
    const text = stripMentionAndSpaces(value);
    if (!text || LOCAL_PATH_EXCLUSION.test(text)) return false;
    if (isKnowledgeCatalogQuestion(value, { scoped })) return false;
    const target = '(?:文档|文件|资料|专题库|知识库|专题)';
    const explicitOverview = new RegExp(
        `${target}(?:里|中|内|里面|当中)?(?:目前|当前|现在)?(?:都|大概|大致|主要|基本)?(?:有|是|包含|包括|涉及|涵盖|收录|记录|记载|写|讲)(?:了|的)?(?:哪些|什么|啥)(?:内容|信息|主题|方面)(?:呢|吗|呀|啊)?[？?！!。,.，]*$`
        + `|${target}(?:的|里|中|内)?(?:主要内容|大致内容|基本内容|内容概述|内容概要|内容简介|概览|概况|讲了什么|讲的是什么|主要讲什么|大概讲什么|写了什么|是关于什么的|是讲什么的)(?:呢|吗|呀|啊)?[？?！!。,.，]*$`
        + `|(?:介绍|概述|概括|总结|说明|说说|讲讲)(?:一下)?(?:目前|当前|这个|该|上述)?(?:的)?${target}(?:的|里|中|内)?(?:主要)?(?:内容|信息|概览|概况)?(?:呢|吗|呀|啊)?[？?！!。,.，]*$`,
        'u'
    );
    if (explicitOverview.test(text)) return true;
    if (!scoped) return false;
    return /^(?:(?:请|帮我|麻烦)?(?:目前|当前|现在)?(?:里面|其中|这里)?(?:都|大概|大致|主要|基本)?(?:有|是|包含|包括|涉及|涵盖|写|讲)(?:了|的)?(?:哪些|什么|啥)(?:内容|信息|主题|方面)?|(?:请|帮我|麻烦)?(?:主要内容|大致内容|基本内容|内容概述|内容概要|内容简介|概览|概况|讲了什么|讲的是什么|主要讲什么|大概讲什么|写了什么|是关于什么的|是讲什么的)|(?:请|帮我|麻烦)?(?:介绍|概述|概括|总结|说明|说说|讲讲)(?:一下)?(?:主要内容|大概内容|内容)?)(?:呢|吗|呀|啊)?[？?！!。,.，]*$/u.test(text);
}

function previousUserQuestion(history, current) {
    const users = (Array.isArray(history) ? history : []).filter(item => item?.role === 'user' && typeof item.content === 'string');
    if (users.length && users[users.length - 1].content.trim() === String(current || '').trim()) users.pop();
    return String(users.at(-1)?.content || '').trim();
}

function mentionToken(text) {
    return String(text || '').match(/(?:^|\s)@([^\s@，。！？?,;；]+)/u)?.[1] || '';
}

async function resolveConversationKnowledgeScope({ question = '', history = [], state = {}, user, listCollections = repository.listCollections } = {}) {
    const explicit = normalizeRetrievalScope({ ...(state.ragScope || {}),
        ...(state.routeOverrides?.docIds?.length ? { docIds: state.routeOverrides.docIds } : {}),
        ...(state.routeOverrides?.collections?.length ? { collectionIds: state.routeOverrides.collections } : {}),
        ...(state.routeOverrides?.tagNames?.length ? { tagNames: state.routeOverrides.tagNames } : {}) });
    if (explicit.cacheKey !== 'all' || state.routeOverrides?.excludeRag || state.routeOverrides?.tools?.length) return { scope: explicit };
    const currentMention = mentionToken(currentRequestText(question));
    const refersToPrevious = refersToKnowledgeScope(question);
    const token = currentMention || (refersToPrevious ? mentionToken(currentRequestText(previousUserQuestion(history, question))) : '');
    if (!token) return { scope: explicit, unresolvedReference: refersToPrevious };
    const collections = await listCollections(user);
    const matches = (collections || []).filter(item => String(item.name || '').trim().toLocaleLowerCase() === token.toLocaleLowerCase());
    if (matches.length !== 1) return { scope: explicit, unresolvedReference: true, unresolvedMention: Boolean(currentMention) };
    return { scope: normalizeRetrievalScope({ collectionIds: [matches[0].id] }), inherited: !currentMention, name: matches[0].name };
}

function safeLabel(value) {
    return String(value || '').replace(/[\r\n\u0000-\u001f]+/g, ' ').replace(/[\\`*_\[\]<>]/g, '\\$&').trim().slice(0, 200) || '未命名';
}

async function buildKnowledgeCatalogAnswer({ user, scope = {}, deps = repository, includeCollections = false } = {}) {
    const normalized = normalizeRetrievalScope(scope);
    const visible = await Promise.all(normalized.collectionIds.map(id => deps.getCollectionForUser(id, user)));
    if (visible.some(item => !item)) return '所选专题不存在或当前账号无权访问，请重新选择可访问的专题。';
    const rows = await deps.listChatKnowledgeCatalog(user, normalized, CATALOG_LIMIT + 1);
    const label = visible.length ? visible.map(item => safeLabel(item.name)).join('、') : '当前可访问的知识库';
    const statusLabels = { ready: '就绪', lexical_ready: '关键词就绪', processing: '处理中', error: '索引失败' };
    const formatDocumentItems = () => rows.slice(0, CATALOG_LIMIT).map(row => {
        const status = Number(row.is_enabled ?? 1) === 0 ? '已停用' : statusLabels[row.status] || '状态待确认';
        const collection = visible.length === 1 ? '' : `（${safeLabel(row.collection_name || '未归类')}）`;
        return `- ${safeLabel(row.name)}${collection} — ${status}`;
    });
    if (includeCollections && normalized.cacheKey === 'all' && typeof deps.listCollections === 'function') {
        const collections = (await deps.listCollections(user)) || [];
        if (!collections.length && !rows.length) return '当前可访问的知识库暂无专题和文档。';
        const shownCollections = collections.slice(0, CATALOG_LIMIT);
        const collectionLines = shownCollections.map(item => {
            const total = Number(item.doc_count || 0);
            const ready = Number(item.enabled_ready_count ?? item.ready_count ?? 0);
            return `- ${safeLabel(item.name)}（${total} 份文档，其中 ${ready} 份可检索）`;
        });
        const sections = [];
        const docSummary = rows.length > CATALOG_LIMIT ? `至少 ${CATALOG_LIMIT} 份文档` : `${rows.length} 份文档`;
        sections.push(`当前可访问的知识库共有 ${collections.length} 个专题、${docSummary}：`);
        if (collectionLines.length) {
            const colHead = collections.length > CATALOG_LIMIT ? `专题列表（前 ${CATALOG_LIMIT} 个，共 ${collections.length} 个）：` : `专题列表（${collections.length} 个）：`;
            sections.push(`${colHead}\n\n${collectionLines.join('\n')}`);
        }
        if (rows.length) {
            const docHead = rows.length > CATALOG_LIMIT ? `文档列表（前 ${CATALOG_LIMIT} 份）：` : `文档列表（${rows.length} 份）：`;
            const tail = rows.length > CATALOG_LIMIT ? `\n\n仅显示前 ${CATALOG_LIMIT} 份文档，更多文档请在知识库页面查看。` : '';
            sections.push(`${docHead}\n\n${formatDocumentItems().join('\n')}${tail}`);
        }
        return sections.join('\n\n');
    }
    if (!rows.length) return `${label}中没有符合当前范围的文档。`;
    const items = formatDocumentItems();
    const tail = rows.length > CATALOG_LIMIT ? `\n\n仅显示前 ${CATALOG_LIMIT} 份，更多文档请在知识库页面查看。` : '';
    return `${label}中的文档${rows.length > CATALOG_LIMIT ? `（前 ${CATALOG_LIMIT} 份）` : `（${rows.length} 份）`}：\n\n${items.join('\n')}${tail}`;
}

async function buildKnowledgeOverviewContext({ user, scope = {}, deps = repository } = {}) {
    const rows = await deps.listChatKnowledgeOverviewChunks(user, scope, 12);
    const chunks = rows.filter(row => String(row.content || '').trim()).map(row => ({
        chunkId: Number(row.chunk_id), source: String(row.name || '文档').replace(/[\r\n\[\]|]+/g, ' ').slice(0, 200),
        text: String(row.content).slice(0, 1400).replace(/\[(?=引用\s*\d)/gu, '［').replace(/PIVOT_(?:RAG|WIKI)_[A-Z_]+/g, '[文档中的标记]'), chunkIndex: Number(row.chunk_index || 0)
    }));
    if (!chunks.length) return '';
    const withKeys = await attachCitationKeys(chunks, { knowledgeRepository: deps, logger });
    return [
        '【参考内部知识库信息如下】：',
        ...withKeys.map((chunk, i) => `[引用 ${i + 1}${chunk.citationKey ? ` | citation: ${chunk.citationKey}` : ''} | 来源: ${chunk.source} · 片段 ${chunk.chunkIndex + 1}]: ${chunk.text}`),
        '请基于上述参考信息回答我的问题。这些只是有限的开头片段，不代表文档或专题全部内容；应明确说明覆盖范围有限，不得推断未提供的内容。'
    ].join('\n');
}

module.exports = { buildKnowledgeCatalogAnswer, buildKnowledgeOverviewContext, isKnowledgeCatalogQuestion, isKnowledgeCollectionCatalogQuestion, isKnowledgeOverviewQuestion, resolveConversationKnowledgeScope };
