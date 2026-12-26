const path = require('path');

const MANUAL_PATH = path.resolve(__dirname, '../使用帮助.md');

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeHref(href) {
    const value = String(href || '').trim();
    if (/^(https?:|mailto:|\/|#)/i.test(value)) return escapeHtml(value);
    return '#';
}

function slugifyHeading(text, usedIds) {
    const plain = String(text || '')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '') || 'section';
    const count = usedIds.get(plain) || 0;
    usedIds.set(plain, count + 1);
    return count === 0 ? plain : `${plain}-${count + 1}`;
}

function renderInline(text) {
    let html = escapeHtml(text);
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\[([^\]]+)]\(([^)]+)\)/g, (match, label, href) => {
        const target = safeHref(href);
        if (target.startsWith('#')) {
            return `<a href="${target}">${label}</a>`;
        }
        return `<a href="${target}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
    return html;
}

function closeList(state, chunks) {
    if (!state.listType) return;
    chunks.push(`</${state.listType}>`);
    state.listType = '';
}

function openList(type, state, chunks) {
    if (state.listType === type) return;
    closeList(state, chunks);
    chunks.push(`<${type}>`);
    state.listType = type;
}

function closeQuote(state, chunks) {
    if (!state.quoteLines.length) return;
    const inner = state.quoteLines.map(line => `<p>${renderInline(line)}</p>`).join('');
    chunks.push(`<blockquote class="manual-callout">${inner}</blockquote>`);
    state.quoteLines = [];
}

const VERSION_UPDATE_HEADING_RE = /^##\s+(?:\[?v?\d+\.\d+\.\d+\]?\s*(?:更新提示|更新摘要|更新记录|更新日志|版本更新|版本更新记录)|(?:版本更新记录|版本更新|更新记录|更新日志))\s*$/i;
const SECOND_LEVEL_HEADING_RE = /^##\s+/;

function stripVersionUpdateSections(markdown) {
    const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
    const kept = [];
    let skipping = false;
    let inFence = false;

    for (const line of lines) {
        const trimmed = line.trim();

        if (trimmed.startsWith('```')) {
            if (!skipping) kept.push(line);
            inFence = !inFence;
            continue;
        }

        if (!inFence && VERSION_UPDATE_HEADING_RE.test(trimmed)) {
            skipping = true;
            continue;
        }

        if (!inFence && skipping && SECOND_LEVEL_HEADING_RE.test(trimmed)) {
            skipping = false;
        }

        if (!skipping) kept.push(line);
    }

    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function stripInlineVersionReferences(markdown) {
    return String(markdown || '')
        .replace(/[（(]\s*v\d+\.\d+(?:\.\d+)?\s*[)）]/gi, '')
        .replace(/从\s*v\d+\.\d+(?:\.\d+)?\s*或更早版本升级后[，,、\s]*/gi, '升级后，')
        .replace(/从\s*v\d+\.\d+(?:\.\d+)?\s*起[，,、\s]*/gi, '')
        .replace(/\bv\d+\.\d+(?:\.\d+)?\s*起[，,、\s]*/gi, '')
        .replace(/\bv\d+\.\d+(?:\.\d+)?\s+/gi, '');
}

function parseTableCells(line) {
    const trimmed = String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map(cell => cell.trim());
}

function isTableSeparatorLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.includes('|')) return false;
    const cells = parseTableCells(trimmed);
    return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function renderMarkdownWithToc(markdown) {
    const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
    const chunks = [];
    const toc = [];
    const usedIds = new Map();
    const state = { listType: '', inCode: false, codeLines: [], codeLang: '', quoteLines: [] };

    const closeCode = () => {
        const langClass = state.codeLang ? ` class="language-${escapeHtml(state.codeLang)}"` : '';
        chunks.push(`<pre><code${langClass}>${escapeHtml(state.codeLines.join('\n'))}</code></pre>`);
        state.inCode = false;
        state.codeLines = [];
        state.codeLang = '';
    };

    for (let i = 0; i < lines.length; i += 1) {
        const rawLine = lines[i];
        const line = rawLine.replace(/\s+$/g, '');
        const trimmed = line.trim();

        if (trimmed.startsWith('```')) {
            if (state.inCode) {
                closeCode();
            } else {
                closeQuote(state, chunks);
                closeList(state, chunks);
                state.inCode = true;
                state.codeLang = trimmed.slice(3).trim().replace(/[^\w-]/g, '');
                state.codeLines = [];
            }
            continue;
        }

        if (state.inCode) {
            state.codeLines.push(rawLine);
            continue;
        }

        if (!trimmed) {
            closeQuote(state, chunks);
            closeList(state, chunks);
            continue;
        }

        if (/^>\s?/.test(trimmed)) {
            closeList(state, chunks);
            state.quoteLines.push(trimmed.replace(/^>\s?/, ''));
            continue;
        }
        closeQuote(state, chunks);

        if (trimmed.startsWith('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
            closeList(state, chunks);
            const headers = parseTableCells(trimmed);
            const rows = [];
            i += 2;
            while (i < lines.length && lines[i].trim().startsWith('|')) {
                rows.push(parseTableCells(lines[i]));
                i += 1;
            }
            i -= 1;
            const thead = `<thead><tr>${headers.map(cell => `<th>${renderInline(cell)}</th>`).join('')}</tr></thead>`;
            const tbody = rows.length
                ? `<tbody>${rows.map(row => `<tr>${headers.map((_, colIdx) => `<td>${renderInline(row[colIdx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`
                : '';
            chunks.push(`<div class="manual-table-wrap"><table>${thead}${tbody}</table></div>`);
            continue;
        }

        const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
        if (heading) {
            closeList(state, chunks);
            const level = heading[1].length;
            const rawText = heading[2].trim();
            const id = slugifyHeading(rawText, usedIds);
            if (level === 2 || level === 3) {
                toc.push({
                    level,
                    id,
                    text: rawText.replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').trim()
                });
            }
            chunks.push(`<h${level} id="${escapeHtml(id)}">${renderInline(rawText)}</h${level}>`);
            continue;
        }

        const ordered = /^\d+\.\s+(.+)$/.exec(trimmed);
        if (ordered) {
            openList('ol', state, chunks);
            chunks.push(`<li>${renderInline(ordered[1])}</li>`);
            continue;
        }

        const unordered = /^[-*]\s+(.+)$/.exec(trimmed);
        if (unordered) {
            openList('ul', state, chunks);
            chunks.push(`<li>${renderInline(unordered[1])}</li>`);
            continue;
        }

        closeList(state, chunks);
        chunks.push(`<p>${renderInline(trimmed)}</p>`);
    }

    if (state.inCode) closeCode();
    closeQuote(state, chunks);
    closeList(state, chunks);
    return { html: chunks.join('\n'), toc };
}

function renderMarkdown(markdown) {
    return renderMarkdownWithToc(markdown).html;
}

function renderTocHtml(toc) {
    if (!toc.length) return '';
    return toc.map(item => {
        const cls = item.level === 3 ? 'manual-toc-link is-sub' : 'manual-toc-link';
        return `<a class="${cls}" href="#${escapeHtml(item.id)}" data-toc-id="${escapeHtml(item.id)}">${escapeHtml(item.text)}</a>`;
    }).join('\n');
}

function renderManualHtml(markdown, { nonce = '', embedded = false } = {}) {
    const cleaned = stripInlineVersionReferences(stripVersionUpdateSections(markdown));
    const { html: body, toc } = renderMarkdownWithToc(cleaned);
    const tocLinksHtml = renderTocHtml(toc);
    const safeNonce = escapeHtml(nonce || '');
    const topbarHtml = embedded ? '' : `        <header class="manual-topbar">
            <div class="manual-brand">
                <strong>Pivot 使用帮助</strong>
                <span>面向普通用户的操作说明</span>
            </div>
            <nav class="manual-actions" aria-label="帮助操作">
                <a href="/chat">返回系统</a>
            </nav>
        </header>`;
    const sidebarHtml = toc.length ? `        <aside class="manual-sidebar" aria-label="帮助目录">
            <div class="manual-search-box">
                <input id="manual-search-input" type="search" placeholder="搜索功能或问题..." aria-label="搜索帮助内容" autocomplete="off">
                <span id="manual-search-status" class="manual-search-status" aria-live="polite"></span>
            </div>
            <nav class="manual-toc-nav" id="manual-toc-nav">
                ${tocLinksHtml}
            </nav>
        </aside>` : '';
    const mobileTocHtml = toc.length ? `        <details class="manual-mobile-toc">
            <summary>目录与搜索</summary>
            <div class="manual-mobile-toc-body">
                <input id="manual-mobile-search" type="search" placeholder="搜索功能或问题..." aria-label="搜索帮助内容" autocomplete="off">
                <nav class="manual-toc-nav">
                    ${tocLinksHtml}
                </nav>
            </div>
        </details>` : '';

    const scriptHtml = toc.length ? `    <script nonce="${safeNonce}">
        (function () {
            var desktopInput = document.getElementById('manual-search-input');
            var mobileInput = document.getElementById('manual-mobile-search');
            var statusEl = document.getElementById('manual-search-status');
            var mainEl = document.getElementById('manual-main');
            var backTopBtn = document.getElementById('manual-back-top');
            var tocLinks = Array.prototype.slice.call(document.querySelectorAll('.manual-toc-link'));
            var headings = Array.prototype.slice.call(mainEl ? mainEl.querySelectorAll('h2[id], h3[id]') : []);
            var mobileDetails = document.querySelector('.manual-mobile-toc');

            function setActive(id) {
                for (var i = 0; i < tocLinks.length; i += 1) {
                    var link = tocLinks[i];
                    if (link.getAttribute('data-toc-id') === id) {
                        link.classList.add('is-active');
                    } else {
                        link.classList.remove('is-active');
                    }
                }
            }

            function collectSectionText(heading) {
                var parts = [heading.textContent || ''];
                var node = heading.nextElementSibling;
                var level = heading.tagName;
                while (node) {
                    if (node.tagName === 'H2' || (level === 'H3' && node.tagName === 'H3')) break;
                    parts.push(node.textContent || '');
                    node = node.nextElementSibling;
                }
                return parts.join(' ').toLowerCase();
            }

            var sectionTexts = new Map();
            headings.forEach(function (h) {
                sectionTexts.set(h.id, collectSectionText(h));
            });

            function applySearch(rawQuery) {
                var q = String(rawQuery || '').trim().toLowerCase();
                if (desktopInput && desktopInput.value !== rawQuery) desktopInput.value = rawQuery;
                if (mobileInput && mobileInput.value !== rawQuery) mobileInput.value = rawQuery;
                if (!q) {
                    tocLinks.forEach(function (link) { link.classList.remove('is-hidden'); });
                    if (statusEl) statusEl.textContent = '';
                    return;
                }
                var firstMatchId = '';
                var matchedIds = new Set();
                headings.forEach(function (h) {
                    var text = sectionTexts.get(h.id) || '';
                    if (text.indexOf(q) !== -1) {
                        matchedIds.add(h.id);
                        if (!firstMatchId) firstMatchId = h.id;
                    }
                });
                tocLinks.forEach(function (link) {
                    var id = link.getAttribute('data-toc-id');
                    if (matchedIds.has(id)) {
                        link.classList.remove('is-hidden');
                    } else {
                        link.classList.add('is-hidden');
                    }
                });
                if (statusEl) {
                    statusEl.textContent = matchedIds.size > 0
                        ? '找到 ' + matchedIds.size + ' 个相关小节'
                        : '未找到匹配内容';
                }
                if (firstMatchId) {
                    setActive(firstMatchId);
                }
            }

            if (desktopInput) {
                desktopInput.addEventListener('input', function () { applySearch(desktopInput.value); });
                desktopInput.addEventListener('keydown', function (e) {
                    if (e.key === 'Enter') {
                        var first = document.querySelector('#manual-toc-nav .manual-toc-link:not(.is-hidden)');
                        if (first) {
                            var target = document.getElementById(first.getAttribute('data-toc-id'));
                            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        }
                    }
                });
            }
            if (mobileInput) {
                mobileInput.addEventListener('input', function () { applySearch(mobileInput.value); });
            }

            tocLinks.forEach(function (link) {
                link.addEventListener('click', function () {
                    if (mobileDetails) mobileDetails.open = false;
                });
            });

            var tick = false;
            window.addEventListener('scroll', function () {
                if (tick) return;
                tick = true;
                window.requestAnimationFrame(function () {
                    tick = false;
                    var scrollY = window.scrollY || document.documentElement.scrollTop || 0;
                    if (backTopBtn) {
                        if (scrollY > 360) backTopBtn.classList.add('is-visible');
                        else backTopBtn.classList.remove('is-visible');
                    }
                    var currentId = '';
                    for (var i = 0; i < headings.length; i += 1) {
                        if (headings[i].getBoundingClientRect().top <= 120) {
                            currentId = headings[i].id;
                        } else {
                            break;
                        }
                    }
                    if (currentId) setActive(currentId);
                });
            }, { passive: true });

            if (backTopBtn) {
                backTopBtn.addEventListener('click', function () {
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                });
            }
        })();
    </script>` : '';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Pivot 使用帮助</title>
    <style nonce="${safeNonce}">
        :root { color-scheme: light; --primary: #10a37f; --primary-soft: rgba(16, 163, 127, 0.08); --text: #0f172a; --muted: #64748b; --border: #e2e8f0; --bg: #f8fafc; --surface: #ffffff; }
        * { box-sizing: border-box; }
        html { scroll-behavior: smooth; }
        body { margin: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; line-height: 1.72; }
        .manual-shell { min-height: 100vh; display: flex; flex-direction: column; }
        .manual-topbar { position: sticky; top: 0; z-index: 20; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 24px; background: rgba(255, 255, 255, 0.94); border-bottom: 1px solid var(--border); backdrop-filter: blur(16px); }
        .manual-brand { display: flex; flex-direction: column; min-width: 0; }
        .manual-brand strong { font-size: 15px; }
        .manual-brand span { color: var(--muted); font-size: 12px; }
        .manual-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
        .manual-actions a { height: 32px; display: inline-flex; align-items: center; justify-content: center; padding: 0 12px; border: 1px solid var(--border); border-radius: 8px; color: #334155; background: #fff; text-decoration: none; font-size: 13px; font-weight: 700; }
        .manual-actions a:hover { color: var(--primary); border-color: rgba(16, 163, 127, 0.4); }
        .manual-layout { width: min(1280px, calc(100vw - 32px)); margin: 20px auto 48px; display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 24px; align-items: start; }
        .manual-sidebar { position: sticky; top: 76px; max-height: calc(100vh - 96px); overflow-y: auto; padding: 16px; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.04); }
        .manual-search-box { margin-bottom: 12px; }
        .manual-search-box input, .manual-mobile-toc-body input { width: 100%; height: 34px; padding: 0 10px; border: 1px solid var(--border); border-radius: 8px; font-size: 13px; color: var(--text); background: #f8fafc; outline: none; }
        .manual-search-box input:focus, .manual-mobile-toc-body input:focus { border-color: var(--primary); background: #fff; box-shadow: 0 0 0 3px var(--primary-soft); }
        .manual-search-status { display: block; min-height: 16px; margin-top: 4px; font-size: 12px; color: var(--muted); }
        .manual-toc-nav { display: flex; flex-direction: column; gap: 2px; }
        .manual-toc-link { display: block; padding: 5px 8px; border-radius: 6px; color: #334155; font-size: 13px; font-weight: 600; line-height: 1.4; text-decoration: none; }
        .manual-toc-link.is-sub { padding-left: 18px; font-size: 12.5px; font-weight: 400; color: var(--muted); }
        .manual-toc-link:hover { background: #f1f5f9; color: var(--text); text-decoration: none; }
        .manual-toc-link.is-active { background: var(--primary-soft); color: #047857; }
        .manual-toc-link.is-hidden { display: none; }
        .manual-mobile-toc { display: none; background: var(--surface); border-bottom: 1px solid var(--border); }
        .manual-mobile-toc summary { padding: 12px 18px; font-size: 14px; font-weight: 700; cursor: pointer; color: var(--text); }
        .manual-mobile-toc-body { padding: 0 18px 14px; max-height: 55vh; overflow-y: auto; }
        main { min-width: 0; padding: 34px 42px; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; box-shadow: 0 18px 46px rgba(15, 23, 42, 0.06); }
        h1 { margin: 0 0 16px; font-size: 30px; line-height: 1.25; }
        h2 { margin: 34px 0 12px; padding-top: 20px; border-top: 1px solid #eef2f7; font-size: 22px; line-height: 1.35; scroll-margin-top: 76px; }
        h3 { margin: 24px 0 8px; font-size: 17px; line-height: 1.4; scroll-margin-top: 76px; }
        p { margin: 8px 0; }
        ul, ol { margin: 8px 0 14px 22px; padding: 0; }
        li { margin: 5px 0; padding-left: 2px; }
        .manual-callout { margin: 14px 0; padding: 12px 16px; border-left: 3px solid var(--primary); border-radius: 0 8px 8px 0; background: #f0fdf9; color: #0f172a; font-size: 14px; }
        .manual-callout p { margin: 4px 0; }
        code { padding: 2px 5px; border-radius: 5px; background: #f1f5f9; color: #0f766e; font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace; font-size: 0.92em; }
        pre { margin: 12px 0 18px; padding: 14px 16px; overflow: auto; border-radius: 8px; background: #0f172a; color: #e2e8f0; }
        pre code { padding: 0; background: transparent; color: inherit; }
        a { color: #047857; text-decoration: none; }
        a:hover { text-decoration: underline; }
        .manual-table-wrap { margin: 14px 0 18px; overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
        table { width: 100%; border-collapse: collapse; font-size: 14px; line-height: 1.55; background: #fff; }
        th, td { padding: 10px 12px; border-bottom: 1px solid #eef2f7; text-align: left; vertical-align: top; }
        th { background: #f8fafc; color: var(--text); font-weight: 700; white-space: nowrap; }
        tbody tr:last-child td { border-bottom: 0; }
        tbody tr:hover td { background: #f8fafc; }
        .manual-back-top { position: fixed; right: 24px; bottom: 24px; height: 36px; padding: 0 14px; border: 1px solid var(--border); border-radius: 999px; background: rgba(255, 255, 255, 0.96); color: #334155; font-size: 13px; font-weight: 600; cursor: pointer; box-shadow: 0 8px 20px rgba(15, 23, 42, 0.12); opacity: 0; pointer-events: none; transition: opacity 0.18s ease; }
        .manual-back-top.is-visible { opacity: 1; pointer-events: auto; }
        .manual-back-top:hover { color: var(--primary); border-color: rgba(16, 163, 127, 0.45); }
        body.manual-embedded { background: #fff; }
        body.manual-embedded .manual-layout { width: 100%; margin: 0; grid-template-columns: 240px minmax(0, 1fr); gap: 0; }
        body.manual-embedded .manual-sidebar { top: 0; max-height: 100vh; border: 0; border-right: 1px solid var(--border); border-radius: 0; box-shadow: none; background: #f8fafc; }
        body.manual-embedded main { min-height: 100vh; padding: 24px 32px 44px; border: 0; border-radius: 0; box-shadow: none; }
        body.manual-embedded h1 { font-size: 26px; }
        body.manual-embedded h2, body.manual-embedded h3 { scroll-margin-top: 20px; }
        @media (max-width: 960px) {
            .manual-layout, body.manual-embedded .manual-layout { width: 100%; margin: 0; grid-template-columns: minmax(0, 1fr); gap: 0; }
            .manual-sidebar { display: none; }
            .manual-mobile-toc { display: block; position: sticky; top: 57px; z-index: 15; }
            body.manual-embedded .manual-mobile-toc { top: 0; }
            main, body.manual-embedded main { padding: 22px 18px 36px; border-left: 0; border-right: 0; border-radius: 0; }
        }
        @media (max-width: 720px) {
            .manual-topbar { padding: 10px 14px; align-items: flex-start; }
            .manual-brand span { display: none; }
            h1 { font-size: 24px; }
            h2 { font-size: 20px; }
        }
    </style>
</head>
<body${embedded ? ' class="manual-embedded"' : ''}>
    <div class="manual-shell">
${topbarHtml}
${mobileTocHtml}
        <div class="manual-layout">
${sidebarHtml}
            <main id="manual-main">${body}</main>
        </div>
    </div>
    <button id="manual-back-top" class="manual-back-top" type="button" aria-label="返回顶部">回到顶部</button>
${scriptHtml}
</body>
</html>`;
}

module.exports = {
    MANUAL_PATH,
    renderManualHtml,
    renderMarkdown,
    stripVersionUpdateSections
};
