'use strict';

const Zip = require('jszip');
const { NS, all, parse, text, relationships } = require('../presentation-pptx-xml');
const { inspectNativeChart } = require('../presentation-pptx-charts');
const { exactVisibleText: key, matchesAllowedClosedText, isStructuralSlideToken } = require('./closed-text-policy');
const { outlineNotes } = require('./outline-notes');
const { pptError: error } = require('../presentation-errors');
const { describeFinalComposition, repeatedComposition } = require('./outline-composition-review');

async function xml(zip, path) {
    const file = zip.file(path);
    if (!file) throw new Error('PPTX 部件缺失');
    return parse(await file.async('string'));
}

function unapprovedText(shapeTree, page, pageCount) {
    const allowed = new Set([page.title, ...page.points].map(key).filter(Boolean));
    const maxCombined = Math.max(180, ...Array.from(allowed, value => value.length));
    const blocksNumericJoin = (prev, next) => /[\d.,+±−负-]$/u.test(prev) && /^[\d.,]/u.test(next);
    function visit(parent) {
        const shapes = Array.from(parent.childNodes).filter(node => node.nodeType === 1);
        const pieces = shapes.map(shape => shape.localName === 'sp' ? key(text(shape)) : '');
        const isContainerBoundary = shape => shape.localName === 'grpSp' || shape.localName === 'graphicFrame';
        const approved = new Set();
        for (let first = 0; first < pieces.length; first++) {
            if (!pieces[first]) continue;
            let combined = '';
            let prevPiece = '';
            const indices = [];
            for (let last = first; last < pieces.length && combined.length <= maxCombined; last++) {
                if (isContainerBoundary(shapes[last])) break;
                const piece = pieces[last];
                if (!piece) continue; // 跳过卡片内的分隔线/底框等无文本装饰图形
                if (prevPiece && blocksNumericJoin(prevPiece, piece)) break;
                combined += piece;
                prevPiece = piece;
                indices.push(last);
                if (matchesAllowedClosedText(combined, allowed)) {
                    for (const idx of indices) approved.add(idx);
                }
            }
        }
        return shapes.some((shape, index) => shape.localName === 'grpSp' ? visit(shape)
            : pieces[index] && !approved.has(index) && !matchesAllowedClosedText(pieces[index], allowed)
                && !isStructuralSlideToken(pieces[index], { page: page.page, totalPages: pageCount }));
    }
    return visit(shapeTree);
}

async function verifyOutlinePackage(buffer, outline, native) {
    if (native) {
        const { generation, content, template, exported, options } = native;
        require('../presentation-approved-delivery').checkContent(content, generation, outline, template);
        const result = await require('../presentation-pptx-inspector').verifyPptxExport(buffer, exported, { ...options, approved: true });
        result.checkedScope.push('approved_order', 'approved_content', 'template_objects', 'approved_sources');
        return result;
    }
    let pageNumber = 0;
    try {
        const zip = await Zip.loadAsync(buffer), root = 'ppt/presentation.xml';
        const presentation = await xml(zip, root), rels = await relationships(zip, root);
        const canvas = all(presentation, NS.p, 'sldSz')[0];
        const slideSize = { width: Number(canvas?.getAttribute('cx')), height: Number(canvas?.getAttribute('cy')) };
        const layouts = [];
        const warnings = [];
        const ordered = all(presentation, NS.p, 'sldId').map(id => rels.get(id.getAttributeNS(NS.r, 'id'))?.target);
        if (ordered.length !== outline.pages.length || new Set(ordered).size !== ordered.length) throw new Error('放映页序与大纲不一致');
        const workbooks = new Map();
        for (const [i, path] of ordered.entries()) {
            pageNumber = i + 1;
            const page = outline.pages[i], slide = await xml(zip, path), linked = await relationships(zip, path);
            const tree = all(slide, NS.p, 'spTree')[0];
            if (!tree || unapprovedText(tree, page, ordered.length)) throw new Error('发现未确认的可见文字');
            const chartObjects = all(slide, NS.c, 'chart');
            if (chartObjects.length !== (page.chart ? 1 : 0) || all(slide, NS.p, 'graphicFrame').length !== chartObjects.length
                || all(slide, NS.p, 'pic').length) throw new Error('数据对象或图片与已确认页面不符');
            if (page.chart) {
                const node = all(slide, NS.p, 'graphicFrame').find(frame => all(frame, NS.c, 'chart').includes(chartObjects[0]));
                const element = { id: page.id, data: { columns: ['类别', page.chart.measure], metric: { measure: page.chart.measure, unit: page.chart.unit },
                    rows: page.chart.rows.map(row => [row.label, Number(row.value)]) } };
                const issues = await inspectNativeChart(zip, path, node && { node }, element, workbooks);
                if (issues.length) throw new Error('原生图表或嵌入工作簿与已确认的数据不一致');
            }
            const note = [...linked.values()].find(item => !item.external && /\/notesSlide$/u.test(item.type));
            const notes = await xml(zip, note?.target);
            const body = all(notes, NS.p, 'sp').find(shape => all(shape, NS.p, 'ph').some(ph => ph.getAttribute('type') === 'body'));
            if (!body || !key(text(body)).includes(key(outlineNotes(outline, page)))) throw new Error('讲稿及来源未完整写入备注');
            if (outline.visualReviewVersion === 1) {
                const layout = describeFinalComposition(tree, page, slideSize, outline.productionProfile, ordered.length);
                if (layout.issue) throw new Error(layout.issue);
                if (layout.warnings?.length) warnings.push(...layout.warnings.map(message => ({ page: page.page, code: 'COMPOSITION_ADVISORY', message })));
                layouts.push(layout);
            }
        }
        const repeated = repeatedComposition(layouts);
        if (repeated) {
            warnings.push({
                page: repeated.page,
                code: 'COMPOSITION_SIMILAR',
                message: `第 ${repeated.page} 页与不同用途的第 ${repeated.previousPage} 页构图较为接近，如需增强区分度可单页重排。`
            });
        }
        return { pages: layouts.map(({ page, family, regions }) => ({ page, family, regions })), warnings,
            ...(outline.componentPalette ? { frames: layouts.map(layout => layout.frames) } : {}) };
    } catch (failure) {
        const known = ['放映页序与大纲不一致', '发现未确认的可见文字', '数据对象或图片与已确认页面不符',
            '原生图表或嵌入工作簿与已确认的数据不一致', '讲稿及来源未完整写入备注',
            '最终页面的内容对象超出画布', '最终页面的字号低于已确认的正文最小字号', '对比页缺少在同一视区并列的比较对象', '流程页缺少分开的步骤对象'];
        const reason = known.includes(failure.message) || /^与不同用途的第 \d+ 页重复使用相同构图$/u.test(failure.message)
            ? failure.message : 'PPTX 部件无法回读';
        throw Object.assign(error((pageNumber ? '第 ' + pageNumber + ' 页' : '整份文稿') + '最终交付核验未通过。' + reason + '。',
            'PPT_MASTER_OUTLINE_FINAL_REVIEW_REQUIRED', 422), { pageNumber });
    }
}

module.exports = { verifyOutlinePackage };
