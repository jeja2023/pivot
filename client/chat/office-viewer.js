/* 结构化回复、已授权文件和沙箱只共享只读视图，不把文档标记或公式交给网页执行。 */
(function (scope) {
    'use strict';
    const { node, button, track, dispose } = scope.Pivot.moduleApi('chat.presentationViewer');

    function table(rows, numbered) {
        const grid = node('table', 'attachment-excel-table');
        const body = grid.createTBody();
        rows.forEach((cells, index) => {
            const row = body.insertRow();
            if (numbered) {
                const line = node('th', 'excel-row-num', String(index + 1));
                line.scope = 'row';
                row.append(line);
            }
            for (const value of cells) {
                const cell = node(index ? 'td' : 'th', '', value ?? '');
                if (!index) cell.scope = 'col';
                row.append(cell);
            }
        });
        return grid;
    }

    function workbook(root, data) {
        const sheets = data.sheets || [];
        if (!sheets.length) {
            root.replaceChildren(node('div', 'attachment-preview-empty', '工作簿中没有可显示的工作表。'));
            return;
        }
        const box = node('div', 'attachment-excel-container');
        const tabs = node('div', 'attachment-excel-tabs');
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', '工作表');
        const area = node('div', 'attachment-excel-sheet-wrapper');
        area.tabIndex = 0;
        area.setAttribute('role', 'tabpanel');
        const status = node('div', 'chat-office-count');
        status.setAttribute('role', 'status');
        function show(index) {
            const sheet = sheets[index];
            const rows = sheet.rows || [];
            Array.from(tabs.children).forEach((tab, i) => {
                tab.classList.toggle('is-active', i === index);
                tab.setAttribute('aria-selected', String(i === index));
                tab.tabIndex = i === index ? 0 : -1;
            });
            area.setAttribute('aria-label', sheet.name);
            const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
            area.classList.toggle('chat-office-short-sheet', width <= 2);
            area.replaceChildren(rows.length ? table(rows, true) : node('div', 'attachment-preview-empty', '该工作表为空'));
            area.scrollTop = area.scrollLeft = 0;
            const total = data.sheetNames?.length || sheets.length;
            const counts = (index + 1) + ' / ' + sheets.length + ' 张表 · ' + rows.length + ' 行 × ' + width + ' 列';
            status.textContent = counts + (sheet.isTruncated || total > sheets.length ? ' · 仅展示部分数据，请下载原文件查看完整内容。' : '');
            if (width > 2) status.append(node('span', 'chat-office-scroll-hint', ' · 宽表可横向滚动'));
        }
        sheets.forEach((sheet, i) => {
            const tab = button(sheet.name || '工作表 ' + (i + 1), () => show(i));
            tab.classList.add('attachment-excel-tab');
            tab.setAttribute('role', 'tab');
            tab.addEventListener('keydown', event => {
                const index = { ArrowLeft: (i + sheets.length - 1) % sheets.length, ArrowRight: (i + 1) % sheets.length, Home: 0, End: sheets.length - 1 }[event.key];
                if (!Number.isInteger(index)) return;
                event.preventDefault();
                event.stopPropagation();
                show(index);
                tabs.children[index].focus();
            });
            tabs.append(tab);
        });
        box.append(tabs, area, status);
        root.replaceChildren(box);
        show(0);
    }

    function getOfficialFormat() {
        return scope.Pivot.moduleApi?.('apps.officialWritingFormat') || null;
    }

    function docTable(rows) {
        const grid = node('table', 'chat-office-doc-table');
        const head = grid.createTHead();
        const body = grid.createTBody();
        rows.forEach((cells, index) => {
            const row = (index ? body : head).insertRow();
            for (const value of cells) {
                const cell = node(index ? 'td' : 'th', '', value ?? '');
                if (!index) cell.scope = 'col';
                row.append(cell);
            }
        });
        return grid;
    }

    function appendOfficialTitle(container, title) {
        const format = getOfficialFormat();
        const heading = node('h2', 'chat-office-title', '');
        let lines = [title];
        if (format) {
            try { lines = format.arrangeTitle(title); } catch (_) { lines = [title]; }
        }
        lines.forEach((line, index) => {
            if (index) heading.append(document.createElement('br'));
            heading.append(document.createTextNode(line));
        });
        const gap = node('div', 'chat-office-gap', '');
        gap.setAttribute('aria-hidden', 'true');
        container.append(heading, gap);
    }

    function appendDocBlock(paper, block) {
        if (block.type === 'table') {
            const wrap = node('div', 'table-container chat-office-table');
            wrap.tabIndex = 0;
            wrap.append(docTable([block.header, ...block.rows]));
            paper.append(wrap);
        } else if (block.type === 'list') {
            const list = node(block.ordered ? 'ol' : 'ul', 'chat-office-list');
            for (const item of block.items) list.append(node('li', '', item));
            paper.append(list);
        } else if (block.type === 'page_break') {
            paper.append(node('hr', 'chat-office-break'));
        } else if (block.type === 'heading') {
            const level = Math.min(Math.max(Number(block.level) || 1, 1), 4);
            const format = getOfficialFormat();
            const text = format ? format.normalizeHeading(block.text, level) : block.text;
            paper.append(node('h' + (level + 2), 'chat-office-heading chat-office-h' + level, text));
        } else {
            paper.append(node('p', 'chat-office-paragraph', block.text));
        }
    }

    function word(root, data) {
        const paper = node('article', 'chat-office-paper is-official');
        const body = node('div', 'chat-office-paper-body');
        if (data.title) appendOfficialTitle(body, data.title);
        for (const block of data.blocks) appendDocBlock(body, block);
        paper.append(body);
        root.replaceChildren(paper);
    }

    function pdf(root, data) {
        const pages = [[]];
        for (const block of data.blocks || []) {
            if (block.type === 'page_break') { pages.push([]); continue; }
            pages[pages.length - 1].push(block);
        }
        const stack = node('div', 'chat-office-pdf-pages');
        pages.forEach((blocks, idx) => {
            const sheet = node('article', 'chat-office-paper is-official is-pdf');
            const body = node('div', 'chat-office-paper-body');
            if (idx === 0 && data.title) appendOfficialTitle(body, data.title);
            for (const block of blocks) appendDocBlock(body, block);
            sheet.append(body, node('footer', 'chat-office-pdf-page-num', '— ' + (idx + 1) + ' —'));
            stack.append(sheet);
        });
        root.replaceChildren(stack);
    }

    function viewer(root, format, title, current) {
        dispose(root);
        const isWord = format === 'docx';
        const isPdf = format === 'pdf';
        const box = node('section', 'chat-office');
        const label = isWord ? 'Word 文档' : isPdf ? 'PDF 文档' : 'Excel 工作簿';
        box.setAttribute('aria-label', label);
        const header = node('div', 'chat-ppt-head');
        const area = node('div', 'chat-office-stage');
        if (isWord || isPdf) area.tabIndex = 0;
        const actions = node('div', 'chat-ppt-actions');
        const notice = node('div', 'chat-ppt-notice');
        notice.setAttribute('role', 'status');
        const lifetime = new AbortController();
        const { signal } = lifetime;
        const valid = () => !signal.aborted && box.isConnected && current();
        const exit = async () => { if (document.fullscreenElement === box) await document.exitFullscreen(); };
        const full = button('全屏', async () => {
            try {
                if (document.fullscreenElement === box) await exit();
                else { await box.requestFullscreen(); full.focus({ preventScroll: true }); }
            } catch (_) { notice.textContent = '当前环境无法全屏，请在页面内查看。'; }
        });
        box.addEventListener('fullscreenchange', () => { full.textContent = document.fullscreenElement === box ? '退出全屏' : '全屏'; });
        header.append(node('span', 'chat-ppt-badge', label), node('strong', 'chat-ppt-title', title), full);
        box.append(header, area, actions, notice);
        root.replaceChildren(box);
        function show(data) {
            if (isWord) word(area, data);
            else if (isPdf) pdf(area, data);
            else workbook(area, data);
        }
        function close() {
            lifetime.abort();
            void exit().catch(() => {});
            box.remove();
        }
        return track(root, { box, area, actions, notice, signal, valid, show, exit, close });
    }

    scope.Pivot.exposeModule('chat.officeViewer', { viewer, workbook, pdf });
})(window);
