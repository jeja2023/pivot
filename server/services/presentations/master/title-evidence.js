'use strict';

const { matchesDisplayedValue } = require('./citation-repair');
const clauseBoundary = /[。；;！？!?\n：:]|,(?!\d{3}(?:\D|$))/u;
const standardId = /(?<![A-Z\d])(?:ISO(?:\s*\/\s*IEC)?|IEC|GB(?:\s*\/\s*T)?|IEEE|ASTM\s*[A-Z]?)[ \t]*\d{2,6}(?:[.\-:]\d{1,6})*(?![\d.%‰]|万?元|个?百分点)/giu;
const labelledModel = /(?:型号|机型|机种)[ \t]*:?[ \t]*[A-Z][A-Z\d]*\d[A-Z\d]*(?:[._-][A-Z\d]+)*(?![A-Z\d]|[%‰]|万?元|个?百分点)/giu;
const gpuModel = /(?<![A-Z\d])(?:RTX|GTX)[ \t]*\d{3,4}(?:[ \t]*Ti)?(?:[ \t]*SUPER)?(?![A-Z\d_.%‰]|[ \t]*(?:台|张|块|人|件|万?元|个?百分点))/giu;
const structuralChinese = /(?:[一二两三四五六七八九十]\s*项(?=[\p{sc=Han}]{0,4}(?:机制|举措|措施|原则|任务|能力|工作|要求|重点|工程|行动|策略|步骤|目标|保障|体系|制度|功能|突破|难题))|一(?:人一档|企一档|事一议|网统管|本账|库汇聚|次采集))/gu;
const checklistCount = '[\\d一二两三四五六七八九十]+\\s*(?:项|个)';
const checklistItem = '(?:(?:关键|主要|必要)\\s*)?(?:检查|核验|校验|验证|测试|步骤|前置条件)';
const checklistLabel = new RegExp('^(?:(?:本次|本轮|此次)(?:测试|验收|部署|核验)的\\s*)?' + checklistCount + '\\s*' + checklistItem + '$', 'u');
const checklistPrerequisites = new RegExp('^(?:部署|安装|上线|启动|运行)(?:成功)?(?:依赖|需要|须满足|应满足)\\s*'
    + checklistCount + '\\s*前置条件$', 'u');
const checklistInstruction = new RegExp('^(?:(?:请|需|须|应|先|待|必须|需要)\\s*)?(?:完成|执行|开展|进行)\\s*'
    + checklistCount + '\\s*' + checklistItem + '(?=$|后)', 'u');
const checklistCondition = new RegExp('^(?:(?:若|如|待|当)\\s*)?' + checklistCount + '\\s*(?:' + checklistItem
    + '\\s*)?(?:均|都|全部)?(?:已)?通过后', 'u');
const checklistOutcome = new RegExp('(?:已(?:完成|通过|执行)|累计(?:完成|通过)|(?:完成|通过)了)\\s*' + checklistCount
    + '\\s*' + checklistItem + '|' + checklistCount + '\\s*' + checklistItem + '\\s*(?:均|全部|都)通过(?!后)', 'u');
const gpuCount = /[\d零〇一二两三四五六七八九十百千万亿]\s*(?:张|块)\s*(?:(?:NVIDIA|GeForce)\s*)?(?:RTX|GTX|GPU|显卡|加速卡)/iu;
const measuredResult = /(?:已(?:完成|通过|执行|开展)|累计|实际|共(?:完成|通过)|完成了|通过了)\s*$/u;

const techIdentifier = /(?<![A-Z\d])(?:v\d+(?:\.\d+)+|5G|4G|6G|IPv[46]|HTTP\/\d(?:\.\d)?|Wi-?Fi\s*\d+|B2B|B2C|C2C|O2O|K8s|Web3|[23]D|[48]K|工业\s*4\.0|Qwen\s*\d+(?:\.\d+)?|GPT-?\d+(?:\.\d+)?|DeepSeek-?[RV]\d+(?:\.\d+)?|(?:A|H|L|B|V|T|P)\d{2,3}(?:0|SXM|PCIe)?)(?![\d.%‰]|万?元|个?百分点|[台张块人件家倍项笔])/giu;
const nonMetricIdioms = /(?:[一二三四]季度|一次性|二次|一流|统一|[一二三多]元(?:化|结构|体系)?|千家万户|一体化|一站式|全方位)/gu;
// 仅移除明确的软件版本或画幅标识，保留紧邻业务单位的数字和句中其余断言。
const softwareVersion = /(?<![a-z0-9])(?:Microsoft\s*365|(?:Windows(?:\s+Server)?|Office|Python|Node\.?js|\.NET(?:\s+Core)?|Java|Android|iOS|macOS|Ubuntu|PostgreSQL|MySQL|CUDA)\s*v?\d{1,4}(?:\.\d{1,4}){0,3})(?![a-z0-9]|\.\d|\s*(?:[%‰]|[千百十万亿]*元|个?百分点|[台张块人件家倍项笔套个万亿秒分小时天次年]|美元|GB|MB|ms\b))/giu;
const screenRatio = /(?<![\d.])(?:16\s*:\s*(?:9|10)|4\s*:\s*3|21\s*:\s*9)(?=\s*(?:宽屏|标准屏|画幅|横屏|幻灯片|版式|屏幕|画布))/gu;

// 保留原句核对指标及单位。年份、日期、季度、章节编号、技术标识和结构修辞本身不构成业务数字。
function quantitativeClauses(title) {
    const normalized = String(title || '').normalize('NFKC');
    const clauses = normalized.replace(screenRatio, match => match.replace(':', '∶')).split(clauseBoundary)
        .map(s => s.trim().replace(/∶/gu, ':'));
    const claims = clauses.filter(clause => {
        if (gpuCount.test(clause) || checklistOutcome.test(clause)) return true;
        const body = clause.replace(softwareVersion, ' ').replace(screenRatio, ' ')
            .replace(standardId, ' ').replace(gpuModel, ' ').replace(labelledModel, ' ').replace(techIdentifier, ' ')
            .replace(checklistLabel, '').replace(checklistPrerequisites, '').replace(checklistInstruction, '').replace(checklistCondition, '')
            .replace(/(?:下|上)一项(?=[\p{sc=Han}\s]|$)|^两项(?=均不(?:含|包括))/gu, '')
            .replace(nonMetricIdioms, ' ')
            .replace(structuralChinese, (match, offset, source) => measuredResult.test(source.slice(0, offset)) ? match : ' ')
            .replace(/(?:19|20)\d{2}\s*[-–—至/]\s*(?:19|20)\d{2}(?:\s*年)?(?![\d%万亿元])/gu, '')
            .replace(/(?<!\d)(?:19|20)\d{2}(?:\s*年(?:度|\d{1,2}月(?:\d{1,2}日)?)?|[-/]\d{1,2}(?:[-/]\d{1,2})?|(?=Q[1-4])|(?![\d.%‰万亿元人件台吨家倍项笔]))/giu, '')
            .replace(/第\s*[\d一二三四五六七八九十]+\s*(?:页|章|节|季|部分|阶段|步|期|批|轮|层|类)|\bQ[1-4]\b/giu, '')
            .replace(/(?<!\d)[1-9]\s*(?:大|步|类|层|维|重)(?=[\p{sc=Han}])/gu, '')
            .replace(/^\s*(?:FY\s*)?(?:19|20)\d{2}(?=\s|$)/iu, '')
            .replace(/\(\s*(?:19|20)\d{2}\s*\)|(?:财年|年度|年报)\s*(?:19|20)\d{2}(?!\d)/gu, '')
            .replace(/^\s*(?:\d+[.、)）]|[（(]\d{1,2}[）)])\s*(?=\p{L})/u, '')
            .replace(/^(?:经营回顾|标题|章节|附录|方案|案例|页面|图|表|slide|page|appendix)\s*[-#]?\s*\d+$/iu, '');
        if (/\p{Nd}/u.test(body)) return true;
        return /(?:[¥￥$€£]|百分之|千分之)\s*[\d零〇一二两三四五六七八九十百千万亿]|[\d零〇一二两三四五六七八九十百千万亿]\s*(?:[%‰]|个?百分点|[百千万元亿]*元|美元|人民币|[人件台吨家倍项笔]|万元|亿元|万亿|万|亿|USD\b|million\b|billion\b)/iu.test(body)
            || /(?:增长|下降|增加|减少|提高|降低|达到|增至|降至|营收|收入|成本|利润|销量|预算|占比|同比|环比|revenue|profit|sales|growth|cost)\s*[^，。；]{0,10}?[\d零〇一二两三四五六七八九十百千万亿]/iu.test(body);
    });
    // 单独的数值或省略指标的后半句须连同前文核证，避免把另一个指标的相同数值当作依据。
    // 若首句本身为无具体指标词的纯定性冒号引语（如“核心业绩突破：达到12.5亿元”），仅在首句含业务指标词或逗号连接时拼合整句。
    if (clauses.length > 1 && claims.some(claim => /^(?:[-+\d¥￥$€£]|同比|环比|增长|下降|增加|提高|达到|减少|为)/u.test(claim)
        && claim !== clauses[0])) {
        const colonSeparated = /^[^：:]{2,16}[：:]/u.test(normalized) && !/(?:营收|收入|成本|利润|销量|预算|占比|费用|金额|数量|人数|规模|用户|客户|订单|产值|资产)/u.test(clauses[0]);
        if (!colonSeparated) return [normalized];
    }
    return claims;
}

function missingTitleClaims(page) {
    return quantitativeClauses(page.title).filter(claim => ![page.titleSource, ...(page.values || []).map(value => value.source)]
        .some(source => typeof source?.quote === 'string' && matchesDisplayedValue(source.quote, claim)));
}

function titleWithoutUnverifiedClaims(page, unresolvedText) {
    const blocked = missingTitleClaims(page);
    const normalized = page.title.normalize('NFKC');
    if (blocked.includes(normalized)) return '';
    const title = normalized.split(clauseBoundary).map(clause => clause.trim()).filter(clause => clause
        && !blocked.includes(clause) && !(unresolvedText && matchesDisplayedValue(clause, unresolvedText))).join('，');
    return title && missingTitleClaims({ ...page, title }).length === 0 ? title : '';
}

module.exports = { clauseBoundary, missingTitleClaims, quantitativeClauses, titleWithoutUnverifiedClaims };
