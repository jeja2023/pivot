'use strict';

const { outlinePageCount, buildOutlineMessages, filterOutlineSourceRefs, parsePresentationProposal } = require('./presentation-ai');
const { prepareGenerationMaterials, materialNotice, confirmedRoster, requireCompleteModelReply } = require('./presentation-generation-coverage');

const OUTLINE_MODEL_TIMEOUT_MS = 300_000;

function outlineOutputTokens(body) {
    return body.guidedOutline === true ? 6500 : Math.min(8000, Math.max(3200, outlinePageCount(body) * 300));
}

function isPresentationAiJsonError(error) {
    return ['PRESENTATION_AI_JSON_INVALID', 'PRESENTATION_AI_VALIDATION_INVALID'].includes(String(error?.code || ''));
}

function buildAiJsonRepairMessages(content) {
    return [
        { role: 'system', content: '你是 JSON 修复器。只能输出一个有效 JSON 对象，不要输出 Markdown、代码围栏、解释或思考过程。保留原回答中的事实和结构；不要添加未提供的数据、来源或外部链接。' },
        { role: 'user', content: '下面是一次生成失败的 AI 原始回答。请只修复 JSON 语法并返回完整对象：\n' + String(content || '').slice(0, 60000) }
    ];
}

async function generateOutline(body, model, call, checkpoint = {}) {
    const maxTokens = outlineOutputTokens(body);
    const build = materials => buildOutlineMessages({ ...body, materials });
    const prepared = await prepareGenerationMaterials(body.materials, model, build, maxTokens, call, body.topic, checkpoint);
    await checkpoint.generating?.();
    let result = await call(build(prepared.materials), { timeoutMs: OUTLINE_MODEL_TIMEOUT_MS });
    const parseModelOutline = () => filterOutlineSourceRefs(parsePresentationProposal(requireCompleteModelReply(result).content, {
        title: body.topic, templateId: body.templateId, template: body.template, aspectRatio: body.aspectRatio, language: body.language
    }), body.materials);
    let outline;
    try {
        outline = parseModelOutline();
    } catch (error) {
        const truncated = error.code === 'PRESENTATION_AI_OUTPUT_TRUNCATED';
        if (!truncated && !isPresentationAiJsonError(error)) throw error;
        result = await call(truncated
            ? [...build(prepared.materials), { role: 'user', content: '上一份大纲输出达到长度上限被截断。请精简每页要点表述并确保返回完整闭合的 JSON 对象。' }]
            : buildAiJsonRepairMessages(result.content), {
            sourceSuffix: truncated ? '_truncate_retry' : '_json_repair',
            maxTokens: Math.min(8192, maxTokens + 1500),
            timeoutMs: OUTLINE_MODEL_TIMEOUT_MS
        });
        outline = parseModelOutline();
    }
    confirmedRoster(outline);
    outline.warnings = [...materialNotice(prepared.coverage), ...(Array.isArray(outline.warnings) ? outline.warnings : [])];
    return { outline, materialCoverage: prepared.coverage };
}

module.exports = { outlineOutputTokens, isPresentationAiJsonError, buildAiJsonRepairMessages, generateOutline };
