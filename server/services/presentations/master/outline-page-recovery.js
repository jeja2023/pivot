'use strict';

const { sha256 } = require('../presentation-evidence');
const { slidePath } = require('./outline-layout');
const { error } = require('./runtime');
const { MODULE_TEXT_OVERFLOW } = require('./repair-check-diagnostics');

// 旧版在侧栏越界后可能重复提交相同源页，手动重试又从最宽松的档位开始。
// 仅为这种已耗尽的检查点保留一次程序重排，不增加模型调用机会。
function canReflowExhaustedPage(state, page, cap) {
    return Boolean(state.request?.pageStrategy && !state.request.outlinePlan && state.outlineProduction?.design?.componentLayoutVersion === 2
        && page?.status === 'needs_attention' && page.attempts === cap && page.retryUntil === cap && page.componentReflow === undefined
        && page.failures?.at(-1)?.code === 'PPT_MASTER_OUTLINE_LAYOUT_OVERFLOW'
        && page.failures.some(item => item.code === 'PPT_MASTER_OUTLINE_PAGE_LAYOUT' && item.message?.includes(MODULE_TEXT_OVERFLOW)));
}

// 旧检查点只有候选摘要。未能证明是同一份源页时，不能据工作区中同名的旧稿判定通过。
async function readInterruptedPage(page, project, execute) {
    const path = slidePath(project, page.contract.page);
    const digest = page.pendingWrite?.sha256 || page.candidateDigest;
    const invalid = () => error('制作中断，未能核对本次写入的源页。请重试该页或重新制作。', 'PPT_MASTER_OUTLINE_PAGE_INTERRUPTED', 422);
    if (page.contract.path !== path || !/^[a-f0-9]{64}$/.test(digest || '')) throw invalid();
    let svg = '', offset = 0;
    // 执行器单次写入上限为 180000 字节，读取偏移使用 Unicode 码点。
    for (let part = 0; part < 3; part++) {
        const block = await execute({ action: 'read', path, offset, length: 60000 });
        if (block.path !== path || block.offset !== offset || typeof block.text !== 'string' || !block.text) throw invalid();
        svg += block.text;
        if (Buffer.byteLength(svg) > 180000) throw invalid();
        offset += Array.from(block.text).length;
        if (block.nextOffset == null) {
            if (block.totalChars !== offset || sha256(svg) !== digest) throw invalid();
            return svg;
        }
        if (block.nextOffset !== offset) throw invalid();
    }
    throw invalid();
}

module.exports = { readInterruptedPage, canReflowExhaustedPage };
