'use strict';

const { PDFArray, PDFDict, PDFName, PDFObjectCopier, PDFPage } = require('pdf-lib');

const name = key => PDFName.of(key);
const formError = message => Object.assign(new Error(message), { code: 'PDF_FORM_UNSUPPORTED', status: 422 });

function selectedWidgets(pages) {
    const widgets = new Map();
    for (const page of pages) {
        const annotations = page.node.lookupMaybe(name('Annots'), PDFArray);
        for (let i = 0; i < (annotations?.size() || 0); i++) {
            const annotation = annotations.lookup(i, PDFDict);
            if (annotation.lookup(name('Subtype')) !== name('Widget')) continue;
            if (widgets.has(annotation)) throw formError('不能重复复制带表单控件的页面，请删除重复页后重试。');
            widgets.set(annotation, page.ref);
        }
    }
    return widgets;
}

// 先裁剪字段树，再用同一个复制器复制页引用和字段引用，避免控件指向隐藏的旧页面。
async function copyFormPages(target, source, indexes) {
    const pages = indexes.map(index => source.getPage(index));
    const form = source.catalog.lookupMaybe(name('AcroForm'), PDFDict);
    if (form?.has(name('XFA'))) throw formError('暂不支持保留动态 XFA 表单，请先转换为普通 PDF 表单。');
    const widgets = selectedWidgets(pages);
    if (!widgets.size) return target.copyPages(source, indexes);
    const fields = form?.lookupMaybe(name('Fields'), PDFArray);
    if (!fields) throw formError('页面控件没有对应表单字段，请修复源文件后重试。');

    const restore = [];
    const visited = new Set();
    const retained = new Set();
    function replace(dict, key, value) {
        const previous = dict.get(name(key));
        restore.push(() => previous ? dict.set(name(key), previous) : dict.delete(name(key)));
        dict.set(name(key), value);
    }
    function select(ref, depth) {
        const dict = source.context.lookup(ref, PDFDict);
        if (depth > 64 || visited.has(dict)) throw formError('表单字段层级异常，请检查原件。');
        visited.add(dict);
        if (widgets.has(dict)) {
            replace(dict, 'P', widgets.get(dict));
            retained.add(ref);
            return true;
        }
        const kids = dict.lookupMaybe(name('Kids'), PDFArray);
        if (!kids) return false;
        const kept = kids.asArray().filter(child => select(child, depth + 1));
        if (!kept.length) return false;
        if (kept.length !== kids.size()) {
            if (dict.has(name('Opt'))) throw formError('选项控件跨多个页面，请保留该字段的全部页面。');
            replace(dict, 'Kids', source.context.obj(kept));
        }
        retained.add(ref);
        return true;
    }
    await source.flush();
    try {
        const roots = fields.asArray().filter(ref => select(ref, 0));
        if ([...widgets.keys()].some(dict => !visited.has(dict))) throw formError('部分控件未关联表单，请修复原件后重试。');
        const copier = PDFObjectCopier.for(source.context, target.context);
        const copies = pages.map(page => {
            const ref = copier.copy(page.ref);
            return PDFPage.of(target.context.lookup(ref), ref, target);
        });
        const subset = form.clone();
        subset.set(name('Fields'), source.context.obj(roots));
        const order = subset.lookupMaybe(name('CO'), PDFArray);
        if (order) subset.set(name('CO'), source.context.obj(order.asArray().filter(ref => retained.has(ref))));
        const incoming = copier.copy(subset);
        const current = target.catalog.lookupMaybe(name('AcroForm'), PDFDict);
        if (!current) target.catalog.set(name('AcroForm'), target.context.register(incoming));
        else {
            const existing = current.lookup(name('Fields'), PDFArray);
            const fieldName = ref => target.context.lookup(ref, PDFDict).lookup(name('T'))?.decodeText();
            const names = new Set(existing.asArray().map(fieldName));
            for (const ref of incoming.lookup(name('Fields'), PDFArray).asArray()) {
                if (names.has(fieldName(ref))) throw formError('合并文件含重名表单字段，请先修改字段名称。');
                existing.push(ref);
            }
            for (const key of ['DR', 'DA', 'CO']) {
                if (!incoming.has(name(key))) continue;
                if (current.has(name(key)) && current.lookup(name(key)).toString() !== incoming.lookup(name(key)).toString()) {
                    throw formError('多个表单的默认资源或计算顺序不兼容，请分别处理。');
                }
                current.set(name(key), incoming.get(name(key)));
            }
        }
        return copies;
    } finally {
        for (const undo of restore.reverse()) undo();
    }
}

module.exports = { copyFormPages };
