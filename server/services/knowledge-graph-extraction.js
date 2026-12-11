const { normalizeSearchText } = require('./rag-tokenizer');

const MAX_ENTITIES_PER_CHUNK = 12;
const MAX_RELATIONS_PER_CHUNK = 16;
const LOW_CONFIDENCE_THRESHOLD = 0.6;
const HAN_RANGE = `${String.fromCharCode(0x4e00)}-${String.fromCharCode(0x9fa5)}`;
const HAN_TOKEN = `[${HAN_RANGE}A-Za-z0-9_.-]{2,40}`;

const ENTITY_SUFFIX_TYPES = [
    ['legal_doc', new RegExp(`(中华人民共和国[${HAN_RANGE}]{2,40}法|[${HAN_RANGE}]{2,40}条例|[${HAN_RANGE}]{2,40}准则)$`)],
    ['clause', /第[一二三四五六七八九十百千零〇两0-9]+(?:条|款|项)$/],
    ['obligation', /(义务|责任)$/],
    ['right', /(权利|权益)$/],
    ['penalty', /(罚则|处罚|罚款|追责)$/],
    ['subject', /(当事人|相对人|权利人|义务人|被申请人)$/],
    ['department', /(部门|中心|小组|团队|委员会|办公室|事业部|分公司|集团|公司)$/],
    ['system', /(系统|平台|服务|数据库|网关|接口|API|模型|知识库|控制台|门户)$/i],
    ['process', /(流程|工单|审批|审核|申请|报销|归档|发布|上线|巡检)$/],
    ['policy', /(制度|规范|办法|规定|指南|手册|预案|标准|条例|细则|政策)$/],
    ['project', /(项目|计划|工程|专项|版本|里程碑)$/],
    ['role', /(管理员|负责人|审批人|申请人|用户|客户|供应商|运维|开发|测试)$/]
];

const COMPOUND_SUFFIX = '员|部门|中心|小组|团队|委员会|办公室|事业部|集团|公司|系统|平台|服务|数据库|网关|接口|API|模型|知识库|控制台|门户|流程|工单|审批|制度|规范|办法|规定|指南|手册|预案|标准|条例|细则|政策|项目|计划|工程|范围|条件|对象|说明|权限|要求|责任';
const unlessCompound = verbs => `(?:${verbs})(?!(?:${COMPOUND_SUFFIX}))`;
const RESPONSIBILITY = `负责(?!人)|承接|${unlessCompound('管理|维护')}`;
const QUOTED_ENDPOINT = '《[^《》\\r\\n]{2,60}》|【[^【】\\r\\n]{2,60}】';

function relationPattern(type, verbs) {
    return { type, regex: new RegExp(`(${QUOTED_ENDPOINT}|${HAN_TOKEN}?)(?:${verbs})(${QUOTED_ENDPOINT}|${HAN_TOKEN})`, 'g') };
}

const GENERIC_RELATION_PATTERNS = [
    relationPattern('responsible_for', RESPONSIBILITY),
    relationPattern('belongs_to', '属于|隶属于|归口于'),
    relationPattern('depends_on', `依赖|调用|接入|连接|${unlessCompound('使用')}`),
    relationPattern('contains', `包括|覆盖|${unlessCompound('包含')}`),
    relationPattern('affects', unlessCompound('影响|约束|支撑'))
];
const LEGAL_RELATION_PATTERNS = [
    relationPattern('applies_to', `适用于|${unlessCompound('适用')}`),
    relationPattern('references', '依据|根据|引用|参照'),
    relationPattern('supersedes', '废止|替代|取代|修订'),
    relationPattern('prohibits', '禁止|不得'),
    relationPattern('requires', `应当|必须|${unlessCompound('要求')}`)
];

function relationPatternsForDocType(docType) {
    return docType === 'legal'
        ? GENERIC_RELATION_PATTERNS.concat(LEGAL_RELATION_PATTERNS)
        : GENERIC_RELATION_PATTERNS;
}

function normalizeEntityName(value) {
    return normalizeSearchText(value)
        .replace(/[^\p{L}\p{N}\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff_.-]+/gu, '')
        .trim();
}

const MAX_ENTITY_ALIASES = 20;

function parseEntityAliases(value) {
    if (Array.isArray(value)) return value.map(cleanEntityName).filter(Boolean).slice(0, MAX_ENTITY_ALIASES);
    try {
        const parsed = JSON.parse(String(value || '[]'));
        return Array.isArray(parsed) ? parsed.map(cleanEntityName).filter(Boolean).slice(0, MAX_ENTITY_ALIASES) : [];
    } catch (_) {
        return String(value || '')
            .split(/[,，;；\n]/)
            .map(cleanEntityName)
            .filter(Boolean)
            .slice(0, MAX_ENTITY_ALIASES);
    }
}

function buildAliasList(...values) {
    const aliases = new Set();
    values.flatMap(parseEntityAliases).forEach(alias => aliases.add(alias));
    return [...aliases].slice(0, MAX_ENTITY_ALIASES);
}

function relationStatusForConfidence(confidence) {
    return Number(confidence || 0) < LOW_CONFIDENCE_THRESHOLD ? 'pending' : 'active';
}

const SPLIT_VERB_RE = new RegExp(`(?:${RESPONSIBILITY}|属于|隶属于|归口于|依赖|调用|接入|连接|包括|覆盖|依据|根据|引用|参照|废止|替代|取代|修订|禁止|不得|应当|必须|适用于|${unlessCompound('使用|包含|影响|适用|约束|支撑|要求')})`);
const STOPWORD_ENTITY_RE = /^(?:以及|或者|因为|所以|如果|但是|然而|因此|同时|需要|可以|进行|通过|相关|当前|必须|不得|应该|应当|禁止|问题|情况|方式|方法|内容|结果|工作|方面|部分|人员|机构|单位|其他|其它|所有|全部|任何|我们|你们|他们|自己|该|本|上述|前述|此)$/;

function cleanEntityName(value) {
    let text = String(value || '')
        .replace(/^[\s"'“”‘’《》（）()【】[\]{}<>:：,，;；.。]+|[\s"'“”‘’《》（）()【】[\]{}<>:：,，;；.。]+$/g, '')
        .trim();
    // 去掉指代式前缀（该公司/本办法/上述部门→公司/办法/部门），保留双字以上实体名。
    text = text.replace(new RegExp(`^(?:该|本|上述|前述|该等|此)(?=[${HAN_RANGE}]{2,})`), '');
    const splitMatch = SPLIT_VERB_RE.exec(text);
    if (splitMatch && splitMatch.index >= 2) text = text.slice(0, splitMatch.index);
    return text.trim().slice(0, 80);
}

function inferEntityType(name) {
    const text = String(name || '');
    const matched = ENTITY_SUFFIX_TYPES.find(([, regex]) => regex.test(text));
    if (matched) return matched[0];
    if (/^[A-Z][A-Za-z0-9_.-]{1,39}$/.test(text) || /API|SDK|SQL|HTTP|RAG|MCP/i.test(text)) return 'system';
    return 'concept';
}

function isUsefulEntityName(name) {
    const text = cleanEntityName(name);
    if (text.length < 2 || text.length > 80) return false;
    if (/^\d+$/.test(text)) return false;
    if (SPLIT_VERB_RE.test(text)) return false;
    if (STOPWORD_ENTITY_RE.test(text)) return false;
    return true;
}

function uniqByNormalized(entities) {
    const seen = new Set();
    const result = [];
    entities.forEach(entity => {
        const normalized = normalizeEntityName(entity.name);
        if (!normalized || seen.has(normalized)) return;
        seen.add(normalized);
        result.push({ ...entity, normalizedName: normalized });
    });
    return result;
}

function extractEntitiesFromText(text, limit = MAX_ENTITIES_PER_CHUNK, options = {}) {
    const content = String(text || '').slice(0, 5000);
    const patterns = Array.isArray(options.patterns) ? options.patterns : relationPatternsForDocType(options.docType);
    const entities = [];
    const push = (name, confidence = 0.68) => {
        const cleaned = cleanEntityName(name);
        if (!isUsefulEntityName(cleaned)) return;
        entities.push({
            name: cleaned,
            type: inferEntityType(cleaned),
            confidence
        });
    };

    const bracketRegex = /[《【“"]([^《》【】“”"]{2,60})[》】”"]/g;
    let match;
    while ((match = bracketRegex.exec(content))) push(match[1], 0.82);

    const suffixRegex = new RegExp(`([${HAN_RANGE}A-Za-z0-9_.-]{2,32}(?:部门|中心|小组|团队|委员会|办公室|事业部|集团|公司|系统|平台|服务|数据库|网关|接口|API|模型|知识库|流程|制度|规范|办法|规定|指南|手册|项目|计划|管理员|负责人))`, 'gi');
    while ((match = suffixRegex.exec(content))) push(match[1], 0.76);

    patterns.forEach(({ regex }) => {
        regex.lastIndex = 0;
        while ((match = regex.exec(content))) {
            push(match[1], 0.78);
            push(match[2], 0.78);
        }
    });

    const latinRegex = /\b([A-Z][A-Za-z0-9_.-]{2,39}|[A-Z]{2,12})\b/g;
    while ((match = latinRegex.exec(content))) push(match[1], 0.7);

    return uniqByNormalized(entities.sort((a, b) => b.confidence - a.confidence || b.name.length - a.name.length)).slice(0, limit);
}

function extractRelationsFromText(text, entities, options = {}) {
    const patterns = Array.isArray(options.patterns) ? options.patterns : GENERIC_RELATION_PATTERNS;
    const limit = options.limit || MAX_RELATIONS_PER_CHUNK;
    const content = String(text || '').slice(0, 5000);
    const entityByNorm = new Map((entities || []).map(entity => [entity.normalizedName || normalizeEntityName(entity.name), entity]));
    const relations = [];
    const explicitPairs = new Set();
    const push = (sourceName, targetName, type, confidence, description = '') => {
        // 用与实体相同的清洗（去指代前缀/动词）后再归一，确保关系两端能对齐到实体键。
        const sourceNorm = normalizeEntityName(cleanEntityName(sourceName));
        const targetNorm = normalizeEntityName(cleanEntityName(targetName));
        const source = entityByNorm.get(sourceNorm);
        const target = entityByNorm.get(targetNorm);
        if (!source || !target || sourceNorm === targetNorm) return false;
        relations.push({
            sourceName: source.name,
            targetName: target.name,
            relationType: type,
            description: description || `${source.name} ${type} ${target.name}`,
            confidence
        });
        if (type !== 'related_to') {
            explicitPairs.add(`${sourceNorm}|${targetNorm}`);
            explicitPairs.add(`${targetNorm}|${sourceNorm}`);
        }
        return true;
    };

    patterns.forEach(({ type, regex }) => {
        let match;
        regex.lastIndex = 0;
        while ((match = regex.exec(content))) {
            push(match[1], match[2], type, 0.78, match[0].slice(0, 160));
        }
    });

    const cooccurrences = [];
    for (const sentence of content.split(/[。！？；!?;\n]+/u)) {
        const nearby = entities.map(entity => ({ entity, offset: sentence.indexOf(entity.name) }))
            .filter(item => item.offset >= 0).sort((a, b) => a.offset - b.offset || b.entity.name.length - a.entity.name.length);
        const distinct = [];
        for (const item of nearby) {
            const previous = distinct.at(-1);
            if (!previous || item.offset >= previous.offset + previous.entity.name.length) distinct.push(item);
        }
        for (let i = 1; i < distinct.length; i += 1) {
            const { entity: a, offset: start } = distinct[i - 1];
            const { entity: b, offset: end } = distinct[i];
            const distance = end - start - a.name.length;
            const aNorm = a.normalizedName || normalizeEntityName(a.name);
            const bNorm = b.normalizedName || normalizeEntityName(b.name);
            if (distance <= 80 && !explicitPairs.has(`${aNorm}|${bNorm}`)) cooccurrences.push({ a, b, distance });
        }
    }
    const weakBudget = Math.max(0, Math.min(4, limit - relations.length));
    for (const { a, b } of cooccurrences.sort((left, right) => left.distance - right.distance).slice(0, weakBudget)) {
        push(a.name, b.name, 'related_to', 0.55, '同一句中相邻出现');
    }

    const seen = new Set();
    return relations.filter(item => {
        const key = `${item.sourceName}|${item.relationType}|${item.targetName}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    }).slice(0, limit);
}

function extractKnowledgeGraph(text, docType = 'prose') {
    const entities = extractEntitiesFromText(text, MAX_ENTITIES_PER_CHUNK, { docType });
    const relations = extractRelationsFromText(text, entities, { patterns: relationPatternsForDocType(docType) });
    return { entities, relations };
}

// 将预编译语句提到逐实体/逐关系的索引循环（indexKnowledgeGraphForChunks）之外：
// 惰性编译一次并跨调用复用，避免每个分块重复编译相同 SQL。db 虽为模块级常量，

module.exports = {
    buildAliasList,
    cleanEntityName,
    extractEntitiesFromText,
    extractKnowledgeGraph,
    extractRelationsFromText,
    inferEntityType,
    isUsefulEntityName,
    normalizeEntityName,
    parseEntityAliases,
    MAX_ENTITY_ALIASES,
    relationPatternsForDocType,
    relationStatusForConfidence,
    uniqByNormalized
};
