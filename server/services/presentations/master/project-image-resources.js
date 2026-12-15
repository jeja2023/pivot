'use strict';

const { createHash } = require('node:crypto');
const { error } = require('./runtime');

const digest = text => createHash('sha256').update(text).digest('hex');
const empty = /^(?:none|n\/a|null|无[。]?|不适用|[-—–]+)?$/iu;
const cells = line => line.trim().replace(/^\||\|$/gu, '').split('|').map(cell => cell.trim());
const resourceError = message => error(message + '请核对设计规范第八节的图片资源清单后继续。', 'PPT_MASTER_PROJECT_SPEC_REVIEW_REQUIRED', 409);

// 只移除明确的无图占位行，不根据文件名猜测真实图片的来源、裁剪方式或授权状态。
function normalizeImageResources(text, { preflight = false } = {}) {
    const lines = text.split(/\r?\n/u);
    const start = lines.findIndex(line => /^##\s+VIII\.\s+Image Resource List\b/u.test(line));
    if (start < 0) return text;
    let header = -1, end, file, columns;
    for (let i = start + 1; i < lines.length && !/^##\s/u.test(lines[i]); i++) {
        if (/^\s*(?:~~~|\x60{3})/u.test(lines[i])) return text;
        if (!/^\s*\|/u.test(lines[i])) continue;
        columns = cells(lines[i]);
        file = columns.indexOf('Filename');
        if (file >= 0) { header = i; break; }
    }
    if (header < 0 || !/^\s*\|/u.test(lines[header + 1] || '') ||
        !cells(lines[header + 1]).every(value => /^:?-+:?$/u.test(value))) return text;
    const keep = [];
    for (end = header + 2; end < lines.length && /^\s*\|/u.test(lines[end]); end++) {
        const row = cells(lines[end]);
        if (row[file] !== undefined && row.every(value => empty.test(value))) continue;
        if (preflight && columns.includes('Crop Policy') &&
            (!['adaptive', 'no-crop'].includes(row[columns.indexOf('Crop Policy')]?.toLowerCase())
                || !['ai', 'web', 'user', 'formula', 'placeholder', 'slice'].includes(row[columns.indexOf('Acquire Via')]?.toLowerCase()))) {
            throw resourceError('第 ' + (end - header - 1) + ' 条图片缺少有效的裁剪方式或获取方式。');
        }
        keep.push(lines[end]);
    }
    if (end - header - 2 === keep.length) return text;
    if (keep.length) lines.splice(header + 2, end - header - 2, ...keep);
    else lines.splice(header, end - header, '无。');
    return lines.join(text.includes('\r\n') ? '\r\n' : '\n');
}

function imageContractFailure(result) {
    return result?.exitCode !== 0 && /(?:\[|illustration_)planned_image_invalid_(?:crop_policy|acquisition)(?:\]|_error)/u.test(result?.stdout || '');
}

// 仅用于旧检查点。保存新旧摘要，写入后进程中断也能确认工作区版本，不接受模型提供的替换正文。
async function imageRepairTurn(state, execute, final) {
    const gate = state.authoringPages, repair = gate.imageRepair;
    const prep = state.projectPreparation, project = state.managedProject;
    const path = project + '/design_spec.md';
    const validate = { action: 'run', tool: 'project', args: ['validate', project] };
    if (repair.to && prep.files['design_spec.md'] === repair.to) {
        if (prep.validation?.signature !== repair.expected) return { actions: [validate] };
        if (prep.validation.exitCode !== 0) throw resourceError('修复后的项目未通过校验。');
        return { actions: [final] };
    }
    let source = '', offset = 0;
    for (let part = 0; part < 3; part++) {
        const result = await execute({ action: 'read', path, offset, length: 60000 });
        if (result?.path !== path || result.offset !== offset || typeof result.text !== 'string' || !result.text) {
            throw resourceError('未能读取锁定版本的设计规范。');
        }
        source += result.text;
        offset += Array.from(result.text).length;
        if (Buffer.byteLength(source) > 180000 || result.nextOffset !== null && (result.nextOffset !== offset || part === 2)) {
            throw resourceError('设计规范超过当前可修复范围。');
        }
        if (result.nextOffset === null) break;
    }
    if (![repair.from, repair.to].includes(digest(source))) throw resourceError('当前文件与锁定版本不一致，已保留工作区。');
    const text = normalizeImageResources(source);
    const to = digest(text);
    if (to === repair.from || repair.to && repair.to !== to) throw resourceError('图片清单无法无损修正。');
    repair.to = to;
    repair.expected = to + ':' + prep.files['spec_lock.md'];
    return { actions: [{ action: 'write', path, text }, validate, final] };
}

module.exports = { normalizeImageResources, imageContractFailure, imageRepairTurn, resourceError };
