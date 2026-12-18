(function () {
    'use strict';
    const SEMANTIC_NAME_MAP = {
        'header-rule': '页眉装饰线',
        'footer-rule': '页脚装饰线',
        'top-rule': '顶部装饰线',
        'bottom-rule': '底部装饰线',
        'accent-rule': '强调装饰线',
        heading: '页面标题区',
        title: '主标题',
        subtitle: '副标题',
        subheading: '副标题',
        eyebrow: '眉题标签',
        kicker: '眉题标签',
        footer: '页脚',
        header: '页眉',
        'page-number': '页码',
        'slide-number': '页码',
        background: '页面背景',
        bg: '页面背景',
        badge: '标签徽章',
        tag: '标签',
        divider: '分隔线',
        separator: '分隔线',
        rule: '装饰线',
        legend: '图例',
        caption: '图注',
        notes: '备注',
        body: '正文区',
        content: '内容区',
        summary: '总结区'
    };

    const NUMBERED_PATTERNS = [
        [/^point[-_\s]*(\d+)$/iu, '要点 $1'],
        [/^card[-_\s]*(\d+)$/iu, '卡片 $1'],
        [/^item[-_\s]*(\d+)$/iu, '条目 $1'],
        [/^step[-_\s]*(\d+)$/iu, '步骤 $1'],
        [/^col(?:umn)?[-_\s]*(\d+)$/iu, '分栏 $1'],
        [/^section[-_\s]*(\d+)$/iu, '分区 $1'],
        [/^block[-_\s]*(\d+)$/iu, '模块 $1'],
        [/^metric[-_\s]*(\d+)$/iu, '指标 $1'],
        [/^kpi[-_\s]*(\d+)$/iu, '指标卡 $1'],
        [/^text\s*box\s*(\d+)$/iu, '文本框 $1'],
        [/^rounded\s+rectangle\s*(\d+)$/iu, '圆角矩形 $1'],
        [/^rectangle\s*(\d+)$/iu, '矩形 $1'],
        [/^(?:oval|ellipse)\s*(\d+)$/iu, '圆形/椭圆 $1'],
        [/^(?:straight\s+connector|line)\s*(\d+)$/iu, '直线 $1'],
        [/^connector\s*(\d+)$/iu, '连接线 $1'],
        [/^(?:picture|image|img)[-_\s]*(\d+)$/iu, '图片 $1'],
        [/^group[-_\s]*(\d+)$/iu, '组合 $1'],
        [/^chart[-_\s]*(\d+)$/iu, '图表 $1'],
        [/^table[-_\s]*(\d+)$/iu, '表格 $1'],
        [/^freeform(?::\s*shape)?\s*(\d+)$/iu, '自由图形 $1'],
        [/^graphic\s*(\d+)$/iu, '矢量图形 $1'],
        [/^shape[-_\s]*(\d+)$/iu, '图形 $1'],
        [/^content\s+placeholder\s*(\d+)$/iu, '内容占位框 $1'],
        [/^title\s*(\d+)$/iu, '标题框 $1'],
        [/^subtitle\s*(\d+)$/iu, '副标题框 $1'],
        [/^footer\s+placeholder\s*(\d+)$/iu, '页脚占位框 $1'],
        [/^slide\s+number\s+placeholder\s*(\d+)$/iu, '页码占位框 $1'],
        [/^date\s+placeholder\s*(\d+)$/iu, '日期占位框 $1']
    ];

    function objectKindLabel(object) {
        if (!object) return '对象';
        if (object.kind === 'sp') return object.runs?.some(run => String(run.text || '').trim()) ? '文字' : '形状';
        return {
            pic: '图片',
            grpSp: '组合',
            graphicFrame: object.chart ? '图表' : object.table ? '表格' : '原生图形',
            cxnSp: '连接线'
        }[object.kind] || '对象';
    }

    function localizeObjectName(object) {
        const raw = String(object?.name || '').trim();
        if (!raw) return objectKindLabel(object);
        // 已包含中文的对象名保持原样。
        if (/[\u4e00-\u9fff]/u.test(raw)) return raw;
        const lower = raw.toLowerCase();
        if (Object.prototype.hasOwnProperty.call(SEMANTIC_NAME_MAP, lower)) return SEMANTIC_NAME_MAP[lower];
        for (const [pattern, replacement] of NUMBERED_PATTERNS) {
            if (pattern.test(raw)) return raw.replace(pattern, replacement);
        }
        return `${objectKindLabel(object)}（${raw}）`;
    }

    function objectTextSnippet(object) {
        if (!Array.isArray(object?.runs) || !object.runs.length) return '';
        const text = object.runs.map(run => String(run.text || '')).join('').replace(/\s+/gu, ' ').trim();
        if (!text) return '';
        return text.length > 14 ? text.slice(0, 14) + '…' : text;
    }

    function formatObjectOption(object) {
        const prefix = object.parentId ? '　' : '';
        const name = localizeObjectName(object);
        const snippet = objectTextSnippet(object);
        const kind = objectKindLabel(object);
        if (snippet && !name.includes(snippet)) return `${prefix}${name} · ${snippet}`;
        return `${prefix}${name} · ${kind}`;
    }

    function localizeAdjustmentName(name, index) {
        const raw = String(name || '').trim();
        if (!raw || /^adj$/iu.test(raw)) return '形状调整参数';
        const numbered = /^adj(\d+)$/iu.exec(raw);
        if (numbered) return `形状调整参数 ${numbered[1]}`;
        if (/^val(\d*)$/iu.test(raw)) return `参数值 ${raw.slice(3) || index + 1}`;
        return `参数 ${index + 1}（${raw}）`;
    }

    function render(container, object, { node, field, draftPatch = null, onChange = null }) {
        container.replaceChildren();
        container.oninput = null;
        container.onchange = null;
        if (!object) { container.appendChild(node('p', 'presentation-empty-note', '点击预览中的对象或从对象列表选择。')); return null; }
        container.appendChild(node('h4', '', localizeObjectName(object)));
        if (object.notice) container.appendChild(node('p', 'presentation-empty-note', object.notice));
        if (object.parentId) container.appendChild(node('p', 'presentation-empty-note', '此对象位于组合内，位置与尺寸使用组合内部坐标。'));
        const readers = [];
        const section = title => { const details = node('details', 'presentation-native-section'); details.open = true; details.appendChild(node('summary', '', title)); container.appendChild(details); return details; };
        if (object.frame) {
            const box = section('位置与尺寸'), inputs = {};
            const frameDraft = draftPatch?.frame || null;
            const xyGrid = node('div', 'presentation-native-fields');
            for (const [key, label] of Object.entries({ x: '横向位置', y: '纵向位置' })) {
                const control = field(label, 'number', frameDraft?.[key] ?? object.frame[key]); control.input.dataset.nativeFrame = key; control.input.step = '0.1'; inputs[key] = control.input; xyGrid.appendChild(control.wrapper);
            }
            const sizeGrid = node('div', 'presentation-native-fields presentation-native-fields-3');
            for (const [key, label] of Object.entries({ width: '宽度', height: '高度', rotation: '旋转角度' })) {
                const control = field(label, 'number', frameDraft?.[key] ?? object.frame[key]); control.input.dataset.nativeFrame = key; control.input.step = '0.1'; inputs[key] = control.input; sizeGrid.appendChild(control.wrapper);
            }
            box.append(xyGrid, sizeGrid);
            readers.push(patch => {
                const changed = {};
                for (const key of Object.keys(inputs)) { const value = Number(inputs[key].value); if (value !== object.frame[key]) changed[key] = value; }
                if (Object.keys(changed).length) patch.frame = changed;
            });
        }
        if (object.fill && ['sp', 'cxnSp'].includes(object.kind)) {
            const box = section('填充与渐变');
            const fillDraft = draftPatch?.fill || null;
            const initialType = fillDraft?.type || (object.fill.type === 'gradient' && !object.fill.editable || object.fill.type === 'solid' && !object.fill.color ? 'inherited' : object.fill.type);
            const headRow = node('div', 'presentation-native-fields');
            const type = field('填充方式', 'select', initialType, { inherited: '保持原稿', none: '无填充', solid: '纯色', gradient: '线性渐变' });
            const solid = field('颜色', 'color', fillDraft?.color || object.fill.color || '#FFFFFF');
            headRow.append(type.wrapper, solid.wrapper);
            box.appendChild(headRow);
            const gradientWrap = node('div', 'presentation-native-gradient-group');
            const angle = field('渐变角度', 'number', fillDraft?.angle ?? object.fill.angle ?? 0); gradientWrap.appendChild(angle.wrapper);
            const baseStops = object.fill.stops?.length ? object.fill.stops : [{ position: 0, color: '#FFFFFF' }, { position: 1, color: '#1769AA' }];
            const stops = baseStops.map((stop, index) => {
                const draftStop = fillDraft?.stops?.[index] || null;
                const row = node('div', 'presentation-native-fields'), position = field(`色标${index + 1}位置（0至1）`, 'number', draftStop?.position ?? stop.position), paint = field('色标颜色', 'color', draftStop?.color || stop.color || '#FFFFFF');
                position.input.step = '0.01'; row.append(position.wrapper, paint.wrapper); gradientWrap.appendChild(row); return { original: stop, position: position.input, color: paint.input };
            });
            box.appendChild(gradientWrap);
            // 按当前填充方式动态显隐颜色与渐变色标，避免“无填充”时占用大面积纵向空间。
            const syncFillVisibility = () => {
                const mode = type.input.value;
                solid.wrapper.classList.toggle('hidden', mode !== 'solid');
                headRow.classList.toggle('is-single-col', mode !== 'solid');
                gradientWrap.classList.toggle('hidden', mode !== 'gradient');
            };
            type.input.addEventListener('change', syncFillVisibility);
            syncFillVisibility();
            readers.push(patch => {
                const value = type.input.value;
                const changed = value !== object.fill.type || value === 'solid' && solid.input.value.toUpperCase() !== String(object.fill.color).toUpperCase()
                    || value === 'gradient' && (Number(angle.input.value) !== Number(object.fill.angle || 0) || stops.some(stop => Number(stop.position.value) !== stop.original.position || stop.color.value.toUpperCase() !== String(stop.original.color).toUpperCase()));
                if (!changed || value === 'inherited') return;
                patch.fill = value === 'none' ? { type: value } : value === 'solid' ? { type: value, color: solid.input.value, opacity: object.fill.opacity ?? 1 } : { type: value, angle: Number(angle.input.value), stops: stops.map(stop => ({ position: Number(stop.position.value), color: stop.color.value, opacity: stop.original.opacity ?? 1 })) };
            });
        }
        if (object.runs.length) {
            const box = section('富文本分段');
            if (object.runs.length > 200) box.appendChild(node('p', 'presentation-empty-note', '当前显示前200个文字分段，其余内容保持原稿。'));
            for (const [index, run] of object.runs.slice(0, 200).entries()) {
                const draftRun = draftPatch?.runs?.find(item => item.paragraph === run.paragraph && item.run === run.run) || null;
                const runItem = node('div', 'presentation-native-run-item');
                const text = field(`文字分段${index + 1}`, 'textarea', draftRun?.text ?? run.text), size = field('字号（点）', 'number', draftRun?.fontSize ?? run.fontSize ?? ''), font = field('字体', 'text', draftRun?.fontFamily ?? run.fontFamily ?? ''), bold = field('加粗', 'checkbox', draftRun?.bold ?? run.bold), italic = field('斜体', 'checkbox', draftRun?.italic ?? run.italic);
                text.input.dataset.nativeRunParagraph = String(run.paragraph);
                text.input.dataset.nativeRunIndex = String(run.run);
                const grid = node('div', 'presentation-native-fields'); grid.append(size.wrapper, font.wrapper);
                const checks = node('div', 'presentation-native-checks-row'); checks.append(bold.wrapper, italic.wrapper);
                runItem.append(text.wrapper, grid, checks);
                box.appendChild(runItem);
                readers.push(patch => {
                    const edit = { paragraph: run.paragraph, run: run.run };
                    if (text.input.value !== run.text) edit.text = text.input.value;
                    if (size.input.value !== '' && Number(size.input.value) !== run.fontSize) edit.fontSize = Number(size.input.value);
                    if (font.input.value.trim() && font.input.value !== run.fontFamily) edit.fontFamily = font.input.value.trim();
                    if (bold.input.checked !== run.bold) edit.bold = bold.input.checked;
                    if (italic.input.checked !== run.italic) edit.italic = italic.input.checked;
                    if (Object.keys(edit).length > 2) (patch.runs ||= []).push(edit);
                });
            }
        }
        if (object.formulas.length) {
            const box = section('原生公式');
            for (const formula of object.formulas.slice(0, 50)) {
                const draftFormula = draftPatch?.formulas?.find(item => item.index === formula.index) || null;
                const control = field(`公式${formula.index + 1}（数学公式）`, 'textarea', draftFormula?.latex ?? formula.latex); control.input.disabled = !formula.editable; box.appendChild(control.wrapper);
                readers.push(patch => { if (formula.editable && control.input.value !== formula.latex) (patch.formulas ||= []).push({ index: formula.index, latex: control.input.value }); });
            }
        }
        if (object.table) {
            const box = section('原生表格单元格'), scroll = node('div', 'table-container'), table = node('table', 'data-table compact-table'); scroll.appendChild(table); box.appendChild(scroll);
            object.table.rows.forEach((cells, row) => {
                const tr = node('tr'); table.appendChild(tr); cells.forEach((cell, column) => {
                    const draftCell = draftPatch?.cells?.find(item => item.row === row && item.column === column) || null;
                    const td = node('td'), control = field(`第${row + 1}行第${column + 1}列`, 'textarea', draftCell?.text ?? cell.text); control.input.disabled = cell.merged; td.appendChild(control.wrapper); tr.appendChild(td);
                    readers.push(patch => { if (!cell.merged && control.input.value !== cell.text) (patch.cells ||= []).push({ row, column, text: control.input.value }); });
                });
            });
        }
        if (object.chart?.editable) {
            const box = section('原生图表与嵌入工作簿');
            const chartDraft = draftPatch?.chart || null;
            box.appendChild(node('p', 'presentation-empty-note', '修改分类、序列名称和数值，保留原有分类与序列数量。'));
            const scroll = node('div', 'table-container'), table = node('table', 'data-table compact-table'), head = node('tr'); scroll.appendChild(table); table.appendChild(head); box.appendChild(scroll);
            head.appendChild(node('th', '', '分类'));
            const names = object.chart.series.map((series, index) => { const td = node('th'), control = field('序列名称', 'text', chartDraft?.series?.[index]?.name ?? series.name); td.appendChild(control.wrapper); head.appendChild(td); return control.input; });
            const categories = [], values = object.chart.series.map(() => []);
            object.chart.categories.forEach((category, row) => {
                const tr = node('tr'), td = node('td'), control = field(`分类${row + 1}`, 'text', chartDraft?.categories?.[row] ?? category); categories.push(control.input); td.appendChild(control.wrapper); tr.appendChild(td); table.appendChild(tr);
                object.chart.series.forEach((series, column) => { const cell = node('td'), number = field(`第${row + 1}行序列${column + 1}`, 'number', chartDraft?.series?.[column]?.values?.[row] ?? series.values[row]); number.input.step = 'any'; values[column].push(number.input); cell.appendChild(number.wrapper); tr.appendChild(cell); });
            });
            readers.push(patch => {
                const data = { categories: categories.map(input => input.value), series: names.map((input, index) => ({ name: input.value, values: values[index].map(value => Number(value.value)) })) };
                if (JSON.stringify(data) !== JSON.stringify({ categories: object.chart.categories, series: object.chart.series })) patch.chart = data;
            });
        } else if (object.chart) container.appendChild(node('p', 'presentation-empty-note', object.chart.reason));
        if (object.geometry) {
            const box = section(object.geometry.type === 'custom' ? '自由路径控制点' : '原生形状调整参数');
            const adjustments = (object.geometry.adjustments || []).filter(item => /^val -?\d+$/.test(item.formula));
            adjustments.forEach((item, index) => {
                const draftAdj = draftPatch?.geometry?.adjustments?.find(entry => entry.name === item.name) || null;
                const initialVal = draftAdj && /^val -?\d+$/.test(draftAdj.formula) ? Number(draftAdj.formula.slice(4)) : Number(item.formula.slice(4));
                const control = field(localizeAdjustmentName(item.name, index), 'number', initialVal); box.appendChild(control.wrapper);
                readers.push(patch => { if ('val ' + Number(control.input.value) !== item.formula) ((patch.geometry ||= {}).adjustments ||= []).push({ name: item.name, formula: 'val ' + Number(control.input.value) }); });
            });
            if (object.geometry.paths) {
                const paths = JSON.parse(JSON.stringify(draftPatch?.geometry?.paths || object.geometry.paths));
                let pointIndex = 0;
                const changes = [];
                paths.forEach((path, pathIndex) => path.commands.forEach(command => command.points.forEach(point => {
                    if (++pointIndex > 200 || ![point.x, point.y].every(value => /^-?\d+(?:\.\d+)?$/.test(String(value)))) return;
                    const row = node('div', 'presentation-native-fields'), x = field(`路径${pathIndex + 1} · 点${pointIndex}横坐标`, 'number', point.x), y = field('纵坐标', 'number', point.y);
                    row.append(x.wrapper, y.wrapper); box.appendChild(row); changes.push({ point, x: x.input, y: y.input });
                })));
                if (pointIndex > 200) box.appendChild(node('p', 'presentation-empty-note', '当前界面显示前200个数值控制点，其他路径内容保持原稿。'));
                readers.push(patch => { for (const change of changes) { change.point.x = String(Math.round(Number(change.x.value))); change.point.y = String(Math.round(Number(change.y.value))); } if (JSON.stringify(paths) !== JSON.stringify(object.geometry.paths)) (patch.geometry ||= {}).paths = paths; });
            }
        }
        if (typeof onChange === 'function') {
            const notifyChange = event => onChange(event);
            container.oninput = notifyChange;
            container.onchange = notifyChange;
        }
        return () => { const patch = { objectId: object.id }; readers.forEach(read => read(patch)); return Object.keys(patch).length > 1 ? patch : null; };
    }
    function svgIcon(paths, size = 18) {
        const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        el.setAttribute('width', String(size)); el.setAttribute('height', String(size));
        el.setAttribute('viewBox', '0 0 24 24'); el.setAttribute('fill', 'none');
        el.setAttribute('stroke', 'currentColor'); el.setAttribute('stroke-width', '2');
        el.setAttribute('stroke-linecap', 'round'); el.setAttribute('stroke-linejoin', 'round');
        for (const [tag, attrs] of paths) {
            const child = document.createElementNS('http://www.w3.org/2000/svg', tag);
            for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v);
            el.appendChild(child);
        }
        return el;
    }
    window.Pivot.exposeModule('apps.presentations.nativeProperties', { render, localizeObjectName, formatObjectOption, svgIcon });
})();
