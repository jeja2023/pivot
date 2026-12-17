(function () {
    'use strict';
    const ns = window.Pivot.legacy.PivotRegulationsInternal;
    if (ns.bindReader) return;
    const { API, state, fetchJson, toast } = ns;
    const el = id => document.getElementById('regulations-' + id);
    let reader = null;
    let preview = null;

    function closePdf() {
        preview?.render?.abort();
        preview?.controller.abort();
        preview = null;
        el('detail-content')?.classList.remove('regulations-reading-pdf');
        el('pdf-page')?.replaceChildren();
        el('pdf-aside')?.classList.add('hidden');
        const toggle = el('pdf-toggle');
        if (toggle) {
            toggle.textContent = '对照 PDF';
            toggle.setAttribute('aria-expanded', 'false');
        }
    }

    async function showPdfPage(number) {
        const current = preview;
        if (!current?.pdf) return;
        current.render?.abort();
        const task = new AbortController();
        current.render = task;
        const page = Math.max(1, Math.min(number || 1, current.pdf.numPages));
        current.page = page;
        const stage = el('pdf-page');
        el('pdf-count').textContent = page + ' / ' + current.pdf.numPages;
        el('pdf-source').href = current.url + '#page=' + page;
        stage.textContent = '正在读取原页…';
        try {
            const canvas = await current.module.renderPage(current.pdf, page, stage.clientWidth || 540, '原件第 ' + page + ' 页', task.signal);
            if (task.signal.aborted || preview !== current) return;
            stage.replaceChildren(canvas);
            stage.scrollTop = 0;
        } catch (_error) {
            if (!task.signal.aborted && current === preview) stage.textContent = '原页渲染失败，请打开原件查看。';
        }
    }

    async function togglePdf() {
        if (preview) return closePdf();
        if (!reader) return;
        const current = { controller: new AbortController(), url: reader.url + '/source-preview' };
        const { signal } = current.controller;
        preview = current;
        el('detail-content').classList.add('regulations-reading-pdf');
        el('pdf-aside').classList.remove('hidden');
        el('pdf-toggle').textContent = '收起 PDF';
        el('pdf-toggle').setAttribute('aria-expanded', 'true');
        el('pdf-page').textContent = '正在读取同版本原件…';
        el('pdf-count').textContent = '';
        el('pdf-source').href = current.url;
        try {
            if (!window.Pivot.moduleApi?.('apps.pdfPreview')) await window.Pivot.loadScriptOnce('/chat/apps-workbench-pdf-preview.js');
            current.module = window.Pivot.moduleApi('apps.pdfPreview');
            signal.throwIfAborted();
            const response = await apiFetch(current.url, { signal });
            if (!response.ok) throw new Error('来源暂不可用');
            current.pdf = await current.module.load(await response.blob(), signal);
            if (preview === current) await showPdfPage(reader.page);
        } catch (_error) {
            if (preview === current) el('pdf-page').textContent = '无法读取 PDF，请打开原件或收起后重试。';
        }
    }

    function readerFocus(id) {
        if (!reader) return;
        const article = state.detail?.articles?.find(item => String(item.id) === String(id));
        reader.page = Number(article?.page_start) || 1;
        if (preview && preview.page !== reader.page) void showPdfPage(reader.page);
    }

    function closeReader() {
        state.detailRequest++;
        el('detail-body')?.removeAttribute('aria-busy');
        reader?.controller.abort();
        reader = null;
        closePdf();
        el('reader-tools')?.classList.add('hidden');
    }

    async function entries(current, term, offset) {
        const params = new URLSearchParams({ q: term, offset: String(offset) });
        return fetchJson(current.url + '/reader?' + params, { signal: current.controller.signal });
    }

    async function chapters(current, offset = 0) {
        const select = el('chapter');
        select.disabled = true;
        try {
            const data = await entries(current, '', offset);
            if (reader !== current) return;
            select.querySelector('[value="more"]')?.remove();
            for (const entry of data.entries || []) select.add(new Option(entry.label, entry.id));
            if (data.hasMore) select.add(new Option('加载更多章节', 'more'));
            select.options[0].textContent = select.length > 1 ? '章节目录' : '未识别章节';
            select.disabled = select.length < 2;
        } catch (_error) {
            if (reader !== current) return;
            select.querySelector('[value="more"]')?.remove();
            select.add(new Option('重新读取目录', 'more'));
            select.disabled = false;
        }
    }

    function syncReader(detail) {
        const version = detail?.currentVersion;
        if (!version || state.metadataReviewMode || el('detail-panel')?.classList.contains('hidden')) {
            if (reader) closeReader();
            return;
        }
        const url = API + '/documents/' + encodeURIComponent(detail.document.id) + '/versions/' + encodeURIComponent(version.id);
        if (reader?.url === url && reader.tools === el('reader-tools')) return;
        reader?.controller.abort();
        closePdf();
        el('reader-tools').classList.remove('hidden');
        el('find').value = '';
        el('find-count').textContent = '';
        el('chapter').replaceChildren(new Option('章节目录', ''));
        el('pdf-toggle').classList.toggle('hidden', String(version.source_format || '').toLowerCase() !== 'pdf');
        reader = { url, tools: el('reader-tools'), controller: new AbortController(), page: Number(detail.articles?.[0]?.page_start) || 1, sequence: 0 };
        void chapters(reader);
    }

    async function navigate(id, offset = 0) {
        const { document: doc, currentVersion: version, articles } = state.detail;
        if (id && articles.some(item => String(item.id) === String(id))) {
            ns.focusArticle(id);
            return true;
        }
        return ns.loadDetail(doc.id, version.id, state.effectiveAt, offset, id);
    }

    function restoreText() {
        const mark = el('detail-body')?.querySelector('mark[data-reader-hit]');
        if (mark && reader?.previous) mark.parentElement.replaceChildren(...reader.previous);
        if (reader) reader.previous = null;
    }

    // 分批取回命中条文标识；只在目标条文中高亮当前匹配，避免一次挂载整部法规。
    async function find(step) {
        const current = reader;
        const term = el('find').value.trim();
        if (!current || !term) return el('find').focus();
        const sequence = ++current.sequence;
        const stale = () => reader !== current || sequence !== current.sequence;
        const counter = el('find-count');
        try {
            restoreText();
            let search = current.search;
            if (search?.term !== term) {
                counter.textContent = '正在查找…';
                const data = await entries(current, term, 0);
                if (stale()) return;
                current.search = search = { term, ids: (data.entries || []).map(item => item.id), more: data.hasMore, row: 0, hit: -1, count: 0 };
                step = 1;
            }
            if (!search.ids.length) { counter.textContent = '没有匹配文字'; return; }
            let row = search.row;
            let hit = search.hit + step;
            if (hit < 0 || (search.count > 0 && hit >= search.count)) {
                if (row + step === search.ids.length && search.more) {
                    const data = await entries(current, term, search.ids.length);
                    if (stale()) return;
                    search.ids.push(...data.entries.map(item => item.id));
                    search.more = data.hasMore;
                }
                if (row === 0 && step < 0 && search.more) {
                    counter.textContent = '已到首处';
                    return;
                }
                row = (row + step + search.ids.length) % search.ids.length;
                hit = step < 0 ? -1 : 0;
            }
            const id = search.ids[row];
            if (!await navigate(id) || stale()) return;
            const article = state.detail.articles.find(item => Number(item.id) === Number(id));
            const body = document.querySelector('#regulation-article-' + Number(id) + ' .regulations-article-body');
            const raw = String(article.content);
            // 长篇单条全文只记当前命中的起止位置，避免保存每个匹配对象。
            let count = 0, found;
            for (const match of raw.matchAll(new RegExp(ns.escapeRegExp(term), 'giu'))) {
                if (hit < 0 || count === hit) found = match;
                count++;
            }
            if (!found || !body) throw new Error('条文已更改，请重新查找。');
            if (hit < 0) hit = count - 1;
            Object.assign(search, { row, hit, count });
            current.previous = Array.from(body.childNodes);
            const mark = document.createElement('mark');
            mark.className = 'regulations-hl';
            mark.dataset.readerHit = 'true';
            mark.textContent = found[0];
            const start = found.index;
            body.replaceChildren(raw.slice(0, start), mark, raw.slice(start + mark.textContent.length));
            mark.scrollIntoView({ block: 'center' });
            counter.textContent = '条文 ' + (row + 1) + '/' + search.ids.length + (search.more ? '+' : '') + ' · 第 ' + (hit + 1) + '/' + count + ' 处';
        } catch (_error) {
            if (!stale()) counter.textContent = '查找失败，请重试';
        }
    }

    function bindReader(root) {
        const visibility = new window.MutationObserver(() => {
            if (root.classList.contains('hidden')) closeReader();
        });
        visibility.observe(root, { attributes: true, attributeFilter: ['class'] });
        root.addEventListener('input', event => {
            if (event.target !== el('find') || !reader) return;
            restoreText();
            reader.sequence++;
            reader.search = null;
            el('find-count').textContent = '';
        });
        root.addEventListener('keydown', event => {
            if (event.target !== el('find') || event.key !== 'Enter' || event.isComposing) return;
            event.preventDefault();
            void find(event.shiftKey ? -1 : 1);
        });
        root.addEventListener('change', event => {
            if (event.target !== el('chapter') || !reader) return;
            const select = event.target;
            const id = select.value;
            select.value = '';
            restoreText();
            reader.sequence++;
            if (id === 'more') void chapters(reader, select.length - 2);
            else if (id) navigate(id).catch(error => toast(error.message, 'error'));
        });
        root.addEventListener('click', event => {
            if (!reader) return;
            const button = event.target.closest('button');
            if (!button) return;
            if (button === el('pdf-toggle')) void togglePdf();
            if (button.dataset.pdfStep) void showPdfPage((preview?.page || 1) + Number(button.dataset.pdfStep));
            if (button.dataset.readerStep) void find(Number(button.dataset.readerStep));
            if (button.dataset.readerOffset) navigate('', Number(button.dataset.readerOffset)).catch(error => toast(error.message, 'error'));
            const article = button.closest('article[id^="regulation-article-"]');
            if (article) readerFocus(article.id.slice('regulation-article-'.length));
        });
    }

    Object.assign(ns, { bindReader, closeReader, syncReader, readerFocus });
})();
