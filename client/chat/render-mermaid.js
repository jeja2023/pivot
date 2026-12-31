/* 对话内 SVG 与 Mermaid（含思维导图）展示为紧凑文件卡片；点击后在右侧抽屉按需隔离渲染，关闭抽屉立即释放 Blob 资源。 */
(function () {
    'use strict';
    const knownCards = new Map();
    let active = null;
    let activeMoreMenu = null;
    let observer = null;
    let scheduled = false;

    const ICONS = Object.freeze({
        svg: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>',
        mindmap: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><circle cx="4.5" cy="6" r="2"/><circle cx="19.5" cy="6" r="2"/><circle cx="4.5" cy="18" r="2"/><circle cx="19.5" cy="18" r="2"/><line x1="9.6" y1="10.2" x2="6.2" y2="7.3"/><line x1="14.4" y1="10.2" x2="17.8" y2="7.3"/><line x1="9.6" y1="13.8" x2="6.2" y2="16.7"/><line x1="14.4" y1="13.8" x2="17.8" y2="16.7"/></svg>',
        diagram: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="5" rx="1.2"/><rect x="14" y="3" width="7" height="5" rx="1.2"/><rect x="8.5" y="16" width="7" height="5" rx="1.2"/><path d="M6.5 8v3.5h11V8"/><line x1="12" y1="11.5" x2="12" y2="16"/></svg>'
    });

    const user = () => String(window.Pivot?.legacy?.currentUser?.id || 'current-page');
    const safeHtml = () => window.Pivot?.legacy?.PivotSafeHtml || window.Pivot?.html;
    const previewDrawer = () => window.Pivot?.moduleApi?.('chat.previewDrawer') || null;
    const escape = value => safeHtml().escapeHtml(value);

    function sanitizeBaseName(raw, extPattern = null) {
        let text = String(raw || '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;|&apos;/gi, "'")
            .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (extPattern) text = text.replace(extPattern, '');
        return text.slice(0, 42).trim();
    }

    function unwrapMindmapNodeText(line) {
        let text = String(line || '').trim();
        text = text.replace(/^root\b\s*/i, '').trim();
        const wrappers = [
            [/^\(\(([\s\S]+)\)\)$/, 1],
            [/^\)\(([\s\S]+)\)\($/, 1],
            [/^\(\[([\s\S]+)\]\)$/, 1],
            [/^\{\{([\s\S]+)\}\}$/, 1],
            [/^\(([\s\S]+)\)$/, 1],
            [/^\[([\s\S]+)\]$/, 1],
            [/^"([\s\S]+)"$/, 1],
            [/^'([\s\S]+)'$/, 1]
        ];
        for (const [pattern, idx] of wrappers) {
            const matched = text.match(pattern);
            if (matched) {
                text = matched[idx].trim();
                break;
            }
        }
        return sanitizeBaseName(text);
    }

    function deriveDiagramFileMeta(source, language = 'mermaid', pending = false) {
        const isSvg = String(language || '').toLowerCase() === 'svg';
        const text = String(source || '');
        if (isSvg) {
            const titleMatch = text.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
            const extracted = sanitizeBaseName(titleMatch?.[1] || '', /\.svg$/i);
            const base = extracted || '图形';
            const filename = `${base}.svg`;
            return {
                kind: 'svg',
                language: 'svg',
                badge: 'SVG',
                iconKey: 'svg',
                base,
                filename,
                svgDownloadName: filename,
                displayTitle: pending && !extracted ? '正在生成 SVG 图形…' : filename,
                description: pending ? '正在接收 SVG 源码，完成后点击在右侧预览' : 'SVG 矢量图形 · 点击在右侧抽屉预览'
            };
        }

        // 解析可选 YAML frontmatter 中的 title
        let body = text.trim();
        let frontmatterTitle = '';
        const fmMatch = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
        if (fmMatch) {
            const titleLine = fmMatch[1].match(/^\s*title\s*:\s*(.+)$/im);
            if (titleLine) frontmatterTitle = sanitizeBaseName(titleLine[1].replace(/^['"]|['"]$/g, ''), /\.(?:mmd|mermaid)$/i);
            body = body.slice(fmMatch[0].length);
        }

        // 跳过注释和 %%{init:...}%% 指令行，定位图形类型声明行
        const rawLines = body.split(/\r?\n/);
        let headerIndex = -1;
        for (let i = 0; i < rawLines.length; i += 1) {
            const trimmed = rawLines[i].trim();
            if (!trimmed || trimmed.startsWith('%%')) continue;
            headerIndex = i;
            break;
        }
        const headerLine = headerIndex >= 0 ? rawLines[headerIndex].trim() : '';
        const headToken = headerLine.split(/[\s(]+/)[0].toLowerCase();

        const typeTable = [
            { match: t => t === 'mindmap', badge: '思维导图', fallback: '思维导图', iconKey: 'mindmap' },
            { match: t => t === 'flowchart' || t === 'graph', badge: '流程图', fallback: '流程图', iconKey: 'diagram' },
            { match: t => t === 'sequencediagram', badge: '时序图', fallback: '时序图', iconKey: 'diagram' },
            { match: t => t === 'classdiagram', badge: '类图', fallback: '类图', iconKey: 'diagram' },
            { match: t => t.startsWith('statediagram'), badge: '状态图', fallback: '状态图', iconKey: 'diagram' },
            { match: t => t === 'erdiagram', badge: '实体关系图', fallback: '实体关系图', iconKey: 'diagram' },
            { match: t => t === 'gantt', badge: '甘特图', fallback: '甘特图', iconKey: 'diagram' },
            { match: t => t === 'pie', badge: '饼图', fallback: '饼图', iconKey: 'diagram' },
            { match: t => t === 'journey', badge: '旅程图', fallback: '用户旅程图', iconKey: 'diagram' },
            { match: t => t === 'timeline', badge: '时间轴', fallback: '时间轴', iconKey: 'diagram' },
            { match: t => t === 'gitgraph', badge: '分支图', fallback: '分支图', iconKey: 'diagram' },
            { match: t => t === 'quadrantchart', badge: '象限图', fallback: '象限图', iconKey: 'diagram' },
            { match: t => t.startsWith('xychart'), badge: '坐标图', fallback: '坐标图', iconKey: 'diagram' }
        ];
        const info = typeTable.find(item => item.match(headToken)) || { badge: 'Mermaid', fallback: '图形', iconKey: 'diagram' };

        let extracted = frontmatterTitle;
        if (!extracted && headToken === 'pie') {
            const inlinePie = headerLine.match(/\btitle\s+(.+)$/i);
            if (inlinePie) extracted = sanitizeBaseName(inlinePie[1], /\.(?:mmd|mermaid)$/i);
        }
        if (!extracted && headToken === 'mindmap' && headerIndex >= 0) {
            for (let i = headerIndex + 1; i < rawLines.length; i += 1) {
                const candidate = rawLines[i].trim();
                if (!candidate || candidate.startsWith('%%')) continue;
                extracted = unwrapMindmapNodeText(candidate);
                break;
            }
        }
        if (!extracted && headerIndex >= 0) {
            for (let i = headerIndex + 1; i < Math.min(rawLines.length, headerIndex + 8); i += 1) {
                const titleLine = rawLines[i].match(/^\s*(?:accTitle\s*:\s*|title\s+)(.+)$/i);
                if (titleLine) {
                    extracted = sanitizeBaseName(titleLine[1], /\.(?:mmd|mermaid)$/i);
                    break;
                }
            }
        }

        const base = extracted || info.fallback;
        const filename = `${base}.mmd`;
        return {
            kind: 'mermaid',
            language: 'mermaid',
            badge: info.badge,
            iconKey: info.iconKey,
            base,
            filename,
            svgDownloadName: `${base}.svg`,
            displayTitle: pending && !extracted ? `正在生成${info.badge}…` : filename,
            description: pending
                ? '正在接收图形源码，完成后点击在右侧预览'
                : `${info.badge} · 点击在右侧抽屉预览`
        };
    }

    function restoreMoreMenu(menu, host) {
        menu.hidden = true;
        menu.classList.remove('is-open');
        menu.style.left = '';
        menu.style.top = '';
        delete menu._mermaidCard;
        if (host?.isConnected) {
            host.appendChild(menu);
        } else {
            menu.remove();
        }
    }

    function closeMoreMenu({ restoreFocus = false } = {}) {
        if (!activeMoreMenu) return;
        const { menu, host, trigger } = activeMoreMenu;
        activeMoreMenu = null;
        document.body.classList.remove('mermaid-more-menu-open');
        restoreMoreMenu(menu, host);
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
    }

    function openMoreMenu(trigger, host) {
        if (!trigger || !host) return;
        if (activeMoreMenu?.trigger === trigger) {
            closeMoreMenu({ restoreFocus: true });
            return;
        }
        closeMoreMenu();
        const menu = host.querySelector(':scope > .mermaid-more-menu');
        if (!menu) return;
        menu._mermaidCard = host;
        document.body.appendChild(menu);
        menu.hidden = false;
        menu.classList.add('is-open');
        const triggerRect = trigger.getBoundingClientRect();
        const menuRect = menu.getBoundingClientRect();
        const left = Math.max(12, Math.min(window.innerWidth - menuRect.width - 12, triggerRect.right - menuRect.width));
        const below = triggerRect.bottom + 6;
        const fitsBelow = below + menuRect.height <= window.innerHeight - 12;
        const top = fitsBelow ? below : Math.max(12, triggerRect.top - menuRect.height - 6);
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
        activeMoreMenu = { menu, host, trigger };
        document.body.classList.add('mermaid-more-menu-open');
        trigger.setAttribute('aria-expanded', 'true');
        menu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
    }

    function markup(source, { pending = false, resultFiles = false, language = 'mermaid' } = {}) {
        const isSvg = String(language || '').toLowerCase() === 'svg';
        const normalizedLang = isSvg ? 'svg' : 'mermaid';
        if (resultFiles) {
            return `<details class="mermaid-card code-block mermaid-supplement" data-mermaid-card data-mermaid-source-only="true" data-code-language="${normalizedLang}" aria-label="补充图形源码"><summary>补充图形源码</summary><div class="mermaid-toolbar"><span class="mermaid-label">图形预览和下载请使用上方“结果文件”。</span><div class="mermaid-actions"><button type="button" class="btn-secondary mermaid-icon-btn" data-mermaid-action="copy-source" title="复制源码" aria-label="复制源码"><span class="sr-only">复制源码</span></button></div></div><div class="mermaid-source"><pre><code class="language-${normalizedLang}">${escape(source)}</code></pre></div></details>`;
        }
        const meta = deriveDiagramFileMeta(source, normalizedLang, pending);
        const safeTitle = escape(meta.displayTitle);
        const safeFilename = escape(meta.filename);
        const safeDesc = escape(meta.description);
        const safeBadge = escape(meta.badge);
        const actionLabel = pending ? '生成中' : '预览';
        return `<section class="mermaid-card code-block chat-preview-file-card" data-mermaid-card data-code-language="${normalizedLang}" data-mermaid-pending="${pending ? 'true' : 'false'}" data-preview-filename="${safeFilename}" aria-label="${safeTitle}">`
            + `<button type="button" class="btn-secondary chat-preview-file-trigger" data-mermaid-open="1" aria-expanded="false"${pending ? ' disabled aria-busy="true"' : ''}>`
            + `<span class="chat-preview-file-icon" data-file-icon="${meta.iconKey}" aria-hidden="true"></span>`
            + `<span class="chat-preview-file-meta">`
            + `<span class="chat-preview-file-name" title="${safeFilename}">${safeTitle}</span>`
            + `<span class="chat-preview-file-desc">${safeDesc}</span>`
            + `</span>`
            + `<span class="chat-preview-file-badge">${safeBadge}</span>`
            + `<span class="chat-preview-file-action" aria-hidden="true">${actionLabel}</span>`
            + `</button>`
            + `<div class="mermaid-source hidden" role="tabpanel" aria-label="图形源码"><pre><code class="language-${normalizedLang}">${escape(source)}</code></pre></div>`
            + `</section>`;
    }

    function palette(element) {
        const style = getComputedStyle(element || document.body);
        return {
            surface: style.getPropertyValue('--surface').trim() || style.backgroundColor,
            side: style.getPropertyValue('--bg-side').trim() || style.backgroundColor,
            text: style.getPropertyValue('--text-main').trim() || style.color,
            border: style.getPropertyValue('--border').trim() || style.color
        };
    }

    function isDrawerCurrent(state) {
        if (!state || active !== state) return false;
        if (!state.drawer?.isCurrent?.()) return false;
        if (state.userId !== user()) return false;
        if (state.card?.isConnected) {
            return state.card.querySelector('code')?.textContent === state.source;
        }
        return Boolean(
            state.virtualMessageKey
            && window.Pivot?.moduleApi?.('chat.messageVirtualizer')?.isActive?.()
            && String(window.Pivot?.legacy?.currentSessionId || '') === state.sessionId
        );
    }

    function disposeState(state) {
        if (!state || state.disposed) return;
        state.disposed = true;
        if (active === state) active = null;
        if (activeMoreMenu?.host === state.drawer?.panel) closeMoreMenu();
        if (state.url) {
            URL.revokeObjectURL(state.url);
            state.url = '';
        }
        state.svg = '';
    }

    function setZoom(state, nextZoom) {
        if (!state || !state.image) return;
        state.zoom = nextZoom === 1 ? 1 : Math.min(4, Math.max(0.25, nextZoom));
        state.image.classList.toggle('is-zoomed', state.zoom !== 1);
        if (state.zoom === 1 || !state.image.naturalWidth) {
            state.image.removeAttribute('width');
        } else {
            state.image.width = Math.round(state.image.naturalWidth * state.zoom);
        }
        if (state.zoomLabel) {
            state.zoomLabel.textContent = state.zoom === 1 ? '适应窗口' : `${Math.round(state.zoom * 100)}%`;
        }
    }

    function setReadyControls(state, enabled) {
        state.drawer.panel.querySelectorAll('[data-mermaid-action="download-svg"], [data-mermaid-zoom]').forEach(btn => {
            btn.disabled = !enabled;
        });
    }

    async function renderActiveDiagram(state, { retry = false } = {}) {
        if (!isDrawerCurrent(state)) return;
        const colors = palette(state.drawer.panel);
        const colorKey = JSON.stringify(colors);
        if (!retry && state.svg && state.colorKey === colorKey) return;

        const seq = ++state.renderSeq;
        state.colorKey = colorKey;
        if (state.url) {
            URL.revokeObjectURL(state.url);
            state.url = '';
        }
        state.svg = '';
        state.statusEl.textContent = '正在渲染图形…';
        state.statusEl.classList.remove('hidden');
        state.image.classList.add('hidden');
        state.retryBtn.classList.add('hidden');
        setReadyControls(state, false);
        setZoom(state, 1);

        try {
            const svg = state.language === 'svg'
                ? window.Pivot.moduleApi('chat.mermaidSvg').sanitize(state.source, { strict: true, allowAnimation: true })
                : await window.Pivot.moduleApi('chat.mermaidRuntime').render(state.source, colors, { retry });
            if (!isDrawerCurrent(state) || state.renderSeq !== seq) return;
            state.svg = svg;
            state.url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
            state.image.onload = () => {
                if (!isDrawerCurrent(state) || state.renderSeq !== seq) return;
                state.statusEl.classList.add('hidden');
                state.image.classList.remove('hidden');
                setReadyControls(state, true);
                setZoom(state, state.zoom);
            };
            state.image.onerror = () => {
                if (!isDrawerCurrent(state) || state.renderSeq !== seq) return;
                state.svg = '';
                if (state.url) {
                    URL.revokeObjectURL(state.url);
                    state.url = '';
                }
                state.statusEl.textContent = '图形预览加载失败，可查看源码或重新渲染。';
                state.retryBtn.classList.remove('hidden');
            };
            state.image.src = state.url;
        } catch (error) {
            if (!isDrawerCurrent(state) || state.renderSeq !== seq) return;
            state.statusEl.textContent = `${error.message || '图形渲染失败。'} 可切换到源码检查，或点击重新渲染。`;
            state.retryBtn.classList.remove('hidden');
        }
    }

    function openDrawer(card, trigger = null) {
        if (!card || !card.isConnected) return false;
        cleanup();
        const cardUser = knownCards.get(card);
        if (cardUser && cardUser !== user()) {
            cleanup();
            return false;
        }
        if (card.dataset.mermaidSourceOnly === 'true') return false;
        if (card.dataset.mermaidPending === 'true') {
            window.Pivot?.legacy?.showToast?.('图形源码仍在接收中，完成后即可预览。', 'info');
            return false;
        }
        if (active?.card === card && isDrawerCurrent(active)) {
            active.drawer.closeBtn?.focus?.({ preventScroll: true });
            return true;
        }

        const drawerApi = previewDrawer();
        if (!drawerApi?.open) {
            window.Pivot?.legacy?.showToast?.('右侧预览抽屉模块尚未就绪，请刷新后重试。', 'warning');
            return false;
        }

        const source = card.querySelector('code')?.textContent || '';
        const language = card.dataset.codeLanguage === 'svg' ? 'svg' : 'mermaid';
        const meta = deriveDiagramFileMeta(source, language, false);
        const triggerBtn = trigger || card.querySelector('[data-mermaid-open]');
        knownCards.set(card, user());

        const drawer = drawerApi.open({
            kind: meta.kind,
            title: meta.filename,
            badge: meta.badge,
            iconHtml: ICONS[meta.iconKey] || ICONS.diagram,
            trigger: triggerBtn,
            activeCard: card,
            panelClass: 'mermaid-preview-drawer',
            ariaLabel: `${meta.filename}预览`
        });

        drawer.panel.dataset.mermaidDrawer = '1';
        drawer.panel.dataset.codeLanguage = language;

        const controls = document.createElement('div');
        controls.className = 'mermaid-controls';
        safeHtml().setHtml(
            controls,
            `<div class="mermaid-tabs" role="tablist" aria-label="图形显示方式">`
            + `<button type="button" class="btn-secondary mermaid-icon-btn" role="tab" aria-selected="true" data-mermaid-action="preview" title="预览" aria-label="预览"><span class="sr-only">预览</span></button>`
            + `<button type="button" class="btn-secondary mermaid-icon-btn" role="tab" aria-selected="false" data-mermaid-action="source" title="源码" aria-label="源码"><span class="sr-only">源码</span></button>`
            + `</div>`
            + `<div class="mermaid-actions">`
            + `<button type="button" class="btn-secondary mermaid-icon-btn" data-mermaid-action="copy-source" title="复制源码" aria-label="复制源码"><span class="sr-only">复制源码</span></button>`
            + `<button type="button" class="btn-secondary mermaid-icon-btn mermaid-more-btn" data-mermaid-more="1" title="更多操作" aria-label="更多操作" aria-haspopup="menu" aria-expanded="false"><span class="sr-only">更多操作</span></button>`
            + `</div>`
        );
        drawer.actions.insertBefore(controls, drawer.closeBtn);

        const sourceDownloadItem = language === 'svg'
            ? ''
            : '<button type="button" class="btn-secondary code-more-item" role="menuitem" data-mermaid-action="save-source" title="下载 Mermaid 源码为 TXT 文件"><span>下载源码</span></button>';
        const moreMenu = document.createElement('div');
        moreMenu.className = 'mermaid-more-menu code-more-menu';
        moreMenu.setAttribute('role', 'menu');
        moreMenu.setAttribute('aria-label', '更多图形操作');
        moreMenu.hidden = true;
        safeHtml().setHtml(
            moreMenu,
            `<button type="button" class="btn-secondary code-more-item" role="menuitem" data-mermaid-action="download-svg" title="下载 SVG 矢量文件" disabled><span>下载 SVG</span></button>${sourceDownloadItem}`
        );
        drawer.panel.appendChild(moreMenu);

        const bodyWrap = document.createElement('div');
        bodyWrap.className = 'mermaid-drawer-body';
        safeHtml().setHtml(
            bodyWrap,
            `<div class="mermaid-preview" role="tabpanel" aria-label="图形预览">`
            + `<div class="mermaid-drawer-toolbar">`
            + `<span class="mermaid-zoom-label" aria-live="polite">适应窗口</span>`
            + `<div class="mermaid-drawer-zoom-actions">`
            + `<button type="button" class="btn-secondary btn-sm" data-mermaid-zoom="out" aria-label="缩小" disabled>缩小</button>`
            + `<button type="button" class="btn-secondary btn-sm" data-mermaid-zoom="reset" disabled>适应窗口</button>`
            + `<button type="button" class="btn-secondary btn-sm" data-mermaid-zoom="in" aria-label="放大" disabled>放大</button>`
            + `</div>`
            + `</div>`
            + `<div class="mermaid-stage">`
            + `<p class="mermaid-status" role="status">正在渲染图形…</p>`
            + `<img class="mermaid-image hidden" alt="${escape(meta.filename)}预览">`
            + `<button type="button" class="btn-secondary btn-sm mermaid-retry hidden" data-mermaid-action="retry">重新渲染</button>`
            + `</div>`
            + `</div>`
        );

        const sourcePanel = document.createElement('div');
        sourcePanel.className = 'mermaid-source hidden';
        sourcePanel.setAttribute('role', 'tabpanel');
        sourcePanel.setAttribute('aria-label', '图形源码');
        const pre = document.createElement('pre');
        const codeEl = document.createElement('code');
        codeEl.className = `language-${language}`;
        codeEl.textContent = source;
        pre.appendChild(codeEl);
        sourcePanel.appendChild(pre);
        bodyWrap.appendChild(sourcePanel);
        drawer.body.replaceChildren(bodyWrap);

        const state = {
            card,
            drawer,
            source,
            language,
            meta,
            userId: user(),
            sessionId: String(window.Pivot?.legacy?.currentSessionId || ''),
            virtualMessageKey: drawer.virtualMessageKey,
            previewPanel: bodyWrap.querySelector('.mermaid-preview'),
            sourcePanel,
            statusEl: bodyWrap.querySelector('.mermaid-status'),
            image: bodyWrap.querySelector('.mermaid-image'),
            retryBtn: bodyWrap.querySelector('.mermaid-retry'),
            zoomLabel: bodyWrap.querySelector('.mermaid-zoom-label'),
            zoom: 1,
            svg: '',
            url: '',
            colorKey: '',
            renderSeq: 0,
            disposed: false
        };
        active = state;
        drawer.setOnClose(() => disposeState(state));
        void renderActiveDiagram(state);
        return true;
    }

    function switchDrawerView(state, showSource) {
        if (!state || !isDrawerCurrent(state)) return;
        state.previewPanel.classList.toggle('hidden', showSource);
        state.sourcePanel.classList.toggle('hidden', !showSource);
        state.drawer.panel.querySelectorAll('[role="tab"]').forEach(button => {
            button.setAttribute('aria-selected', String(button.dataset.mermaidAction === (showSource ? 'source' : 'preview')));
        });
    }

    function downloadSvg(state) {
        if (!state?.svg || !isDrawerCurrent(state)) return;
        const url = URL.createObjectURL(new Blob([state.svg], { type: 'image/svg+xml;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = state.meta?.svgDownloadName || (state.language === 'svg' ? '图形.svg' : '流程图.svg');
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function copySource(host, trigger) {
        const source = host.querySelector('code')?.textContent || '';
        try {
            try { await navigator.clipboard.writeText(source); }
            catch (_) {
                const buffer = document.createElement('textarea');
                buffer.className = 'mermaid-copy-buffer';
                buffer.value = source;
                document.body.appendChild(buffer);
                buffer.select();
                try { if (!document.execCommand('copy')) throw new Error('复制未成功'); }
                finally { buffer.remove(); trigger.focus(); }
            }
            const labelEl = trigger.querySelector('.sr-only') || trigger;
            if (trigger._copyResetTimer) clearTimeout(trigger._copyResetTimer);
            labelEl.textContent = '已复制源码';
            trigger.classList.add('copied');
            window.Pivot?.legacy?.showToast?.('图形源码已复制到剪贴板');
            trigger._copyResetTimer = setTimeout(() => {
                labelEl.textContent = '复制源码';
                trigger.classList.remove('copied');
                trigger._copyResetTimer = null;
            }, 2000);
        } catch (_) {
            window.Pivot?.legacy?.showToast?.('复制失败，请切换到源码并手动复制。', 'error');
        }
    }

    function render(root = document) {
        cleanup();
        const cards = [...(root.querySelectorAll?.('[data-mermaid-card]') || [])];
        if (root.matches?.('[data-mermaid-card]')) cards.unshift(root);
        for (const card of cards) {
            if (!knownCards.has(card)) knownCards.set(card, user());
        }
        if (active && isDrawerCurrent(active)) {
            const currentPalette = JSON.stringify(palette(active.drawer.panel));
            if (active.colorKey && active.colorKey !== currentPalette) {
                void renderActiveDiagram(active);
            }
        }
    }

    function cleanup() {
        previewDrawer()?.checkOwner?.();
        if (active && !isDrawerCurrent(active)) {
            active.drawer.close({ restoreFocus: false, reason: 'invalidated' });
        }
        for (const [card, cardUser] of knownCards) {
            if (!card.isConnected) {
                knownCards.delete(card);
            } else if (cardUser !== user()) {
                knownCards.delete(card);
                card.textContent = '账号已切换，请重新打开当前回复。';
            }
        }
    }

    document.addEventListener('click', event => {
        const openTrigger = event.target?.closest?.('[data-mermaid-open]');
        if (openTrigger) {
            const card = openTrigger.closest('[data-mermaid-card]');
            if (!card) return;
            event.preventDefault();
            openDrawer(card, openTrigger);
            return;
        }

        const moreBtn = event.target?.closest?.('[data-mermaid-more]');
        if (moreBtn) {
            event.preventDefault();
            const host = moreBtn.closest('[data-mermaid-drawer], [data-mermaid-card]');
            openMoreMenu(moreBtn, host);
            return;
        }
        if (activeMoreMenu && !activeMoreMenu.menu.contains(event.target)) {
            closeMoreMenu();
        }

        const zoomBtn = event.target?.closest?.('[data-mermaid-zoom]');
        if (zoomBtn && active && zoomBtn.closest('[data-mermaid-drawer]') === active.drawer.panel) {
            const mode = zoomBtn.dataset.mermaidZoom;
            if (mode === 'reset') setZoom(active, 1);
            else if (mode === 'in') setZoom(active, active.zoom + 0.25);
            else if (mode === 'out') setZoom(active, active.zoom - 0.25);
            return;
        }

        const trigger = event.target?.closest?.('[data-mermaid-action]');
        if (!trigger) return;
        const host = trigger.closest('[data-mermaid-drawer], [data-mermaid-card]') || trigger.closest('.mermaid-more-menu')?._mermaidCard;
        if (!host) return;
        if (trigger.closest('.mermaid-more-menu')) closeMoreMenu();

        const action = trigger.dataset.mermaidAction;
        if (host.hasAttribute('data-mermaid-card')) {
            const cardUser = knownCards.get(host);
            if (cardUser && cardUser !== user()) { cleanup(); return; }
            if (action === 'copy-source') void copySource(host, trigger);
            return;
        }
        if (!active || active.drawer.panel !== host) return;
        if (!isDrawerCurrent(active)) { cleanup(); return; }
        if (action === 'source' || action === 'preview') switchDrawerView(active, action === 'source');
        if (action === 'retry') void renderActiveDiagram(active, { retry: true });
        if (action === 'download-svg') downloadSvg(active);
        if (action === 'copy-source') void copySource(host, trigger);
        if (action === 'save-source') void window.Pivot.moduleApi('chat.codeDelivery').downloadCodeBlock(trigger);
    });

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && activeMoreMenu) {
            event.preventDefault();
            closeMoreMenu({ restoreFocus: true });
        }
    });

    document.addEventListener('pivot:chat-session-changing', () => closeMoreMenu());
    document.addEventListener('pivot:app-shown', () => closeMoreMenu());
    window.addEventListener('resize', () => closeMoreMenu());
    document.addEventListener('scroll', event => {
        if (activeMoreMenu && event.target !== activeMoreMenu.menu) closeMoreMenu();
    }, true);

    function start() {
        observer = new window.MutationObserver(() => {
            // 源卡片被移除或账号切换时同步关闭抽屉并立即释放 Blob URL。
            if (active && !isDrawerCurrent(active)) {
                active.drawer.close({ restoreFocus: false, reason: 'card-removed' });
            }
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(() => {
                scheduled = false;
                render();
            });
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-theme'] });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
        render();
    }

    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start, { once: true });
    window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
        if (active && isDrawerCurrent(active)) void renderActiveDiagram(active);
    });
    window.addEventListener('pagehide', () => {
        observer?.disconnect();
        closeMoreMenu();
        if (active) active.drawer.close({ restoreFocus: false, reason: 'pagehide' });
        knownCards.clear();
    });
    window.Pivot.exposeModule('chat.mermaid', { markup, render, cleanup, openDrawer, deriveDiagramFileMeta });
})();
