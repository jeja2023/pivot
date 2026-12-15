'use strict';

const { createHash } = require('node:crypto');
const { normalizeImageResources } = require('./project-image-resources');

function fillSlideRelationships(text, pageCount) {
    const lines = text.split(/\r?\n/u);
    const start = lines.findIndex(line => /^## IX\. Content Outline\s*$/u.test(line));
    if (start < 0) return text;
    const next = lines.findIndex((line, index) => index > start && /^## /u.test(line));
    const outline = lines.slice(start + 1, next < 0 ? undefined : next);
    if (outline.some(line => /^\s*(?:```|~~~)/u.test(line))) return text;
    const headings = outline.flatMap((line, index) => {
        const page = /^#{3,6}[ \t]+Slide[ \t]+(\d+)\b/u.exec(line)?.[1];
        return page ? [{ index, page: Number(page) }] : [];
    });
    if (headings.length !== pageCount || headings.some(({ page }, index) => page !== index + 1)) return text;
    let changed = false;
    for (let index = headings.length - 1; index >= 0; index--) {
        const from = headings[index].index + 1;
        const block = outline.slice(from, headings[index + 1]?.index);
        if (block.some(line => /^\s*[-*]\s+(?:\*\*)?Relationships(?:\*\*)?\s*:/iu.test(line))) continue;
        const audience = block.findIndex(line => /^\s*[-*]\s+(?:\*\*)?Audience move(?:\*\*)?\s*:/iu.test(line));
        if (audience < 0) continue;
        outline.splice(from + audience + 1, 0, '- **Relationships**: none');
        changed = true;
    }
    if (!changed) return text;
    lines.splice(start + 1, (next < 0 ? lines.length : next) - start - 1, ...outline);
    return lines.join(text.includes('\r\n') ? '\r\n' : '\n');
}

function repairSpecText(name, text, pageCount) {
    if (name === 'design_spec.md') return fillSlideRelationships(normalizeImageResources(text), pageCount);
    if (name !== 'spec_lock.md') return text;
    // 只处理能无损转换的数字、色值和分隔符，不猜测版式、色板或缺失事实。
    const normalized = text.replace(/(^## (?:typography|colors|canvas)[ \t]*\r?\n)([\s\S]*?)(?=^#{1,2} |(?![\s\S]))/gmu,
        (_match, heading, fields) => heading + fields.replace(/^([ \t]*[-*][ \t]+)([a-z][a-z0-9_]*)[ \t]*[:：][ \t]*([^\r\n]+)$/gimu,
            (line, prefix, key, raw) => {
                const value = raw.trim().replace(/^(["'])(.+)\1$/u, '$2');
                if (heading.startsWith('## colors') && /^#[\da-f]{3}(?:[\da-f]{3})?$/iu.test(value)) {
                    return prefix + key + ': ' + (value.length === 4 ? value.replace(/[\da-f]/giu, '$&$&') : value);
                }
                if (heading.startsWith('## typography') && !/family$/iu.test(key) && /^(?:\d+(?:\.\d+)?|\.\d+)(?:[ \t]*px)?$/iu.test(value)) return prefix + key + ': ' + value;
                if (heading.startsWith('## canvas') && key === 'viewBox' && /^0[ ,]+0[ ,]+1280[ ,]+720$/u.test(value)) return prefix + key + ': 0 0 1280 720';
                return line;
            }));
    return normalized.replace(/(^## typography[ \t]*\r?\n)([\s\S]*?)(?=^#{1,2} |(?![\s\S]))/gmu, (_match, heading, sizeFields) => heading + sizeFields.replace(
        /^(\s*[-*][ \t]+)([a-z][a-z0-9_]*)(:[ \t]*)((?:\d+(?:\.\d+)?|\.\d+))[ \t]*px(?=[ \t]*\r?$)/gimu,
        (line, prefix, key, colon, number) => key.toLowerCase() === 'font_family' || /_family$/iu.test(key) || !Number.isFinite(Number(number)) || Number(number) <= 0
            ? line : prefix + key + colon + number));
}

async function recoverSavedSpecs(state, prep, project, execute) {
    const signature = prep.validation?.signature;
    if (prep.validation?.exitCode !== 1 || !signature || prep.savedRepairSignature === signature) return null;
    const { details = [] } = prep.validation;
    const names = [];
    if (details.some(detail => /design_spec\.md.*缺少 Relationships/u.test(detail))) names.push('design_spec.md');
    if (details.some(detail => /spec_lock\.md\s+typography\b/u.test(detail))) names.push('spec_lock.md');
    const actions = [];
    for (const name of names) {
        const path = project + '/' + name;
        let result;
        try {
            result = await execute({ action: 'read', path, offset: 0, length: 24000 });
        } catch (failure) {
            if (failure.code !== 'PPT_MASTER_OPERATION_FAILED' || !/^任务文件不存在[。.]?$/u.test(failure.message)) throw failure;
            continue;
        }
        if (result.path !== path || result.offset !== 0 || result.nextOffset !== null || typeof result.text !== 'string'
            || createHash('sha256').update(result.text).digest('hex') !== prep.files[name]) continue;
        const text = repairSpecText(name, result.text, state.review.approvals.design.plan.pages.length);
        if (text !== result.text) actions.push({ action: 'write', path, text });
    }
    if (actions.length) return { actions: [...actions, { action: 'run', tool: 'project', args: ['validate', project] }], projectRepairSignature: signature };
    prep.savedRepairSignature = signature;
    return null;
}

module.exports = { repairSpecText, recoverSavedSpecs };
