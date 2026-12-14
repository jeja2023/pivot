'use strict';

/**
 * 闭集可见文字共享策略。
 * 供 SVG 源稿核验（authoring-pages.js）与最终 PPTX 解包核验（outline-package-review.js）共用，
 * 避免两端对项目符号、句尾标点、结构编号和无害短眉标的判定口径漂移。
 */

const exactVisibleText = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, '');

function stripBenignDecorations(value) {
    const exact = exactVisibleText(value);
    if (!exact) return [];
    const withoutBullet = exact.replace(/^[•●▪▸▹‣]/u, '');
    const variants = [exact];
    if (withoutBullet && withoutBullet !== exact) variants.push(withoutBullet);
    const withoutPeriod = withoutBullet.replace(/。$/u, '');
    if (withoutPeriod && !variants.includes(withoutPeriod)) variants.push(withoutPeriod);
    return variants;
}

function matchesAllowedClosedText(rawValue, allowed) {
    if (!allowed || !allowed.size) return false;
    return stripBenignDecorations(rawValue).some(candidate => allowed.has(candidate));
}

function isStructuralSlideToken(rawValue, { page = 0, totalPages = 0 } = {}) {
    const value = exactVisibleText(rawValue);
    if (!value) return true;
    if (/^[→←↑↓↗↘•·◆◇▸▹►▶✦✧/|—–-]+$/u.test(value)) return true;
    if (/^(?:#?(?:0?[1-9]|[12]\d|30)[.:]?|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][.]?|(?:STEP|PART|PHASE|STAGE|NO\.?)(?:0?[1-9]|[12]\d|30)[.:]?|第?(?:0?[1-9]|[12]\d|30)(?:步|项|阶段)|第[一二三四五六七八九十](?:步|项|阶段)|步骤(?:0?[1-9]|[12]\d|30|[一二三四五六七八九十])|阶段[一二三四五六七八九十]|(?:方案|对比)?[A-H]|VS)$/iu.test(value)) {
        return true;
    }
    // 常见的纯英文短结构标签（不含数字和中文业务断言）可视为版式眉标放行。
    if (/^(?:OVERVIEW|SUMMARY|AGENDA|CONTENTS|CONCLUSION|KEY\s*POINTS?|HIGHLIGHTS?|ROADMAP|TIMELINE|COMPARISON|NEXT\s*STEPS?|ACTION\s*PLAN|APPENDIX|Q&A)$/iu.test(String(rawValue || '').trim())) {
        return true;
    }
    if (Number.isInteger(page) && page > 0) {
        const single = /^(?:P|PAGE)?0?(\d{1,2})页?$/iu.exec(value);
        if (single && Number(single[1]) === page) return true;
        const cnPage = /^第0?(\d{1,2})(?:\/0?(\d{1,2}))?页$/u.exec(value);
        if (cnPage && Number(cnPage[1]) === page && (!cnPage[2] || (totalPages > 0 ? Number(cnPage[2]) === totalPages : Number(cnPage[2]) >= page && Number(cnPage[2]) <= 50))) {
            return true;
        }
        const ratio = /^(?:P|PAGE)?0?(\d{1,2})\/0?(\d{1,2})$/iu.exec(value);
        if (ratio && Number(ratio[1]) === page && (totalPages > 0 ? Number(ratio[2]) === totalPages : Number(ratio[2]) >= page && Number(ratio[2]) <= 50)) {
            return true;
        }
    }
    return false;
}

module.exports = {
    exactVisibleText,
    matchesAllowedClosedText,
    isStructuralSlideToken
};
