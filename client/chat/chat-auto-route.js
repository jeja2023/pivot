/* 对话自适应路由前端状态、@ 显式覆盖与工具授权引导。 */
(() => {
    const RAG_PREFERENCE_KEY = 'pivot_chat_rag_preference';
    const MENTION_PAGE_SIZE = 6;
    let available = true;
    let selections = [];
    let tools = [];
    let wikiSpaces = [];
    let toolsLoading = null;
    let wikiSpacesLoading = null;
    let mentionScope = '';
    let mentionSearchQuery = '';
    let mentionPage = 0;
    let pendingRagOverride = null;

    const input = () => document.getElementById('user-input');
    // 模式属于当前页签中的账号和会话，发送后清空单次引用时仍保留。未创建会话时只在内存中暂存。
    const blenderModes = new Map();
    const sceneDrafts = new Map();
    const blenderKey = (sessionId = window.Pivot.legacy.currentSessionId) =>
        'pivot_blender:' + window.Pivot.legacy.currentUser?.id + ':' + (sessionId || '');
    const blenderActive = () => {
        if (!window.Pivot.legacy.currentUser?.id) return false;
        const key = blenderKey();
        if (blenderModes.has(key)) return blenderModes.get(key);
        try { return Boolean(window.Pivot.legacy.currentSessionId) && sessionStorage.getItem(key) === '1'; }
        catch (_) { return false; }
    };
    const sceneDraft = () => sceneDrafts.get(blenderKey());
    const consumeScene = scene => {
        if (scene && JSON.stringify(sceneDraft()) === JSON.stringify(scene)) {
            sceneDrafts.delete(blenderKey());
            window.Pivot.moduleApi('chat.uxInteractions')?.syncMentionChips?.();
        }
    };
    const setBlenderActive = (enabled, scene) => {
        if (!window.Pivot.legacy.currentUser?.id) return;
        const key = blenderKey();
        blenderModes.set(key, enabled);
        if (!enabled || scene === null) sceneDrafts.delete(key);
        else if (scene) sceneDrafts.set(key, scene);
        if (window.Pivot.legacy.currentSessionId) {
            try {
                if (enabled) sessionStorage.setItem(key, '1');
                else sessionStorage.removeItem(key);
            } catch (_) { /* 存储受限时保留当前页面内的选择。 */ }
        }
        window.Pivot.moduleApi('chat.uxInteractions')?.syncMentionChips?.();
        window.Pivot.moduleApi('chat.uxComposer')?.syncComposerState?.();
    };
    const bindNewSession = () => {
        const pending = blenderKey('');
        if (blenderModes.get(pending)) setBlenderActive(true);
        blenderModes.delete(pending);
    };
    document.addEventListener('pivot:chat-session-changing', () => blenderModes.delete(blenderKey('')));
    // 输入区不再提供开关：在服务端能力开关允许时，普通会话始终采用自适应路由。
    // 这也使旧版本存下的“关闭智能自适应”状态不会让升级后的会话静默降级。
    const getAutoRouteEnabled = () => true;
    const getRagPreference = () => {
        try {
            const value = localStorage.getItem(RAG_PREFERENCE_KEY);
            return ['enabled', 'disabled'].includes(value) ? value : 'auto';
        } catch (_) { return 'auto'; }
    };
    const setRagPreference = preference => {
        const value = ['enabled', 'disabled'].includes(preference) ? preference : 'auto';
        try {
            if (value === 'auto') localStorage.removeItem(RAG_PREFERENCE_KEY);
            else localStorage.setItem(RAG_PREFERENCE_KEY, value);
        } catch (_) {}
        syncState();
        return value;
    };
    const syncState = () => {
        return getAutoRouteEnabled();
    };
    const setAutoRouteEnabled = () => {
        // 保留模块 API 兼容性；不再允许在客户端关闭默认自适应行为。
        syncState();
        return true;
    };
    const getOverrides = prompt => {
        const current = String(prompt || input()?.value || '');
        const active = selections.filter(selection => current.includes(selection.token));
        const overrides = {
            // @Wiki Space 同时显式固定其底层专题库，服务端再以 wikiSpaces
            // 选择综合页；两者都通过现有权限过滤，不能扩大可见范围。
            collections: active.filter(selection => selection.kind === 'collection').map(selection => selection.id)
                .concat(active.filter(selection => selection.kind === 'wiki').map(selection => selection.collectionId)),
            wikiSpaces: active.filter(selection => selection.kind === 'wiki').map(selection => selection.id),
            tools: active.filter(selection => selection.kind === 'tool').map(selection => selection.fullName)
        };
        if (pendingRagOverride) {
            overrides.forceRag = true;
            if (pendingRagOverride.collections.length) overrides.collections = pendingRagOverride.collections.slice();
            if (pendingRagOverride.docIds?.length) overrides.docIds = pendingRagOverride.docIds.slice();
            overrides.tagNames = pendingRagOverride.tagNames.slice();
        }
        return overrides;
    };
    const clearOverrides = () => {
        selections = [];
        pendingRagOverride = null;
        window.Pivot?.moduleApi?.('chat.uxInteractions')?.syncMentionChips?.();
    };
    const getSelections = prompt => {
        const current = String(prompt ?? input()?.value ?? '');
        const items = selections.filter(selection => current.includes(selection.token)).map(selection => ({ ...selection }));
        if (blenderActive()) items.unshift({ kind: 'mode', label: sceneDraft() ? 'Blender · 已带入场景' : 'Blender 建模', token: '__blender_mode__' });
        if (pendingRagOverride) {
            const label = pendingRagOverride.docIds?.length
                ? `已选 ${pendingRagOverride.docIds.length} 份资料`
                : '当前专题库/标签筛选';
            items.push({ kind: 'rag_override', token: '__pending_rag_override__', label });
        }
        return items;
    };
    const removeSelection = token => {
        const target = String(token || '').trim();
        if (!target) return;
        if (target === '__blender_mode__') {
            setBlenderActive(false);
            input()?.focus();
            return;
        }
        if (target === '__pending_rag_override__') {
            pendingRagOverride = null;
            window.Pivot?.moduleApi?.('chat.uxInteractions')?.syncMentionChips?.();
            window.Pivot.moduleApi('chat.continuity')?.composerChanged?.();
            return;
        }
        selections = selections.filter(item => item.token !== target);
        const field = input();
        if (field && field.value.includes(target)) {
            field.value = field.value.replace(target, '').replace(/[ \t]{2,}/g, ' ').trimStart();
            field.dispatchEvent(new Event('input', { bubbles: true }));
            window.Pivot?.legacy?.resizeUserInput?.();
        }
    };
    const queueRagRetrievalForNextMessage = (scope = {}) => {
        const rawCollections = Array.isArray(scope.collectionIds)
            ? scope.collectionIds
            : [scope.collectionId];
        const collections = [...new Set(rawCollections
            .map(value => Number.parseInt(value, 10))
            .filter(value => Number.isSafeInteger(value) && value > 0))];
        const docIds = [...new Set((Array.isArray(scope.docIds) ? scope.docIds : [scope.docId])
            .map(value => Number.parseInt(value, 10))
            .filter(value => Number.isSafeInteger(value) && value > 0))].slice(0, 100);
        const tagNames = (Array.isArray(scope.tagNames) ? scope.tagNames : [scope.tagName])
            .map(value => String(value || '').trim())
            .filter(Boolean)
            .slice(0, 20);
        pendingRagOverride = { collections, docIds, tagNames };
        window.Pivot?.moduleApi?.('chat.uxInteractions')?.syncMentionChips?.();
        window.Pivot.moduleApi('chat.continuity')?.composerChanged?.();
    };
    const mentionQuery = value => {
        const match = String(value || '').match(/(?:^|\s)@([^\s@]{0,80})$/u);
        return match ? String(match[1] || '').toLowerCase() : null;
    };
    const toolFullName = tool => String(tool?.fullName || tool?.full_name || tool?.name || '').trim();
    const toolLabel = tool => {
        const title = String(tool?.displayTitle || tool?.title || '').trim();
        if (title) return title;
        return String(tool?.name || toolFullName(tool) || '工具').split('.').pop().replace(/[_-]+/g, ' ');
    };
    const getMcpToolAllowlist = () => {
        const allowlist = window.Pivot.moduleApi('chat.inputMenu').getMcpToolAllowlist?.();
        return Array.isArray(allowlist)
            ? new Set(allowlist.map(value => String(value || '').trim()).filter(Boolean))
            : null;
    };
    const collectionCandidates = query => [...(document.getElementById('chat-rag-collection-scope')?.options || [])]
        .filter(option => option.value && !option.hidden)
        .map(option => ({ kind: 'collection', id: Number(option.value), name: String(option.textContent || '').replace(/\s*\(\d+\)\s*$/, '').trim(), detail: '知识库' }))
        .filter(item => Number.isSafeInteger(item.id) && item.id > 0 && item.name)
        .filter(item => !query || `${item.name} ${item.detail}`.toLowerCase().includes(query));
    const toolCandidates = query => {
        const allowlist = getMcpToolAllowlist();
        return tools
        .map(tool => {
            const fullName = toolFullName(tool);
            const source = String(tool?.serverName || tool?.displayDescription || tool?.description || '').trim();
            return {
                kind: 'tool',
                fullName,
                name: toolLabel(tool),
                detail: source ? `工具 · ${source}` : '工具',
                aliases: Array.isArray(tool?.searchAliases) ? tool.searchAliases : []
            };
        })
        .filter(item => item.fullName)
        // 与真正的聊天执行链路使用同一份已保存白名单；@ 只能缩小范围，不能扩大权限。
        .filter(item => !allowlist || allowlist.has(item.fullName))
        .filter(item => !query || `${item.name} ${item.detail} ${item.fullName} ${item.aliases.join(' ')}`.toLowerCase().includes(query));
    };
    const wikiCandidates = query => wikiSpaces.map(space => ({
        kind: 'wiki', id: Number(space.id), collectionId: Number(space.collectionId), name: String(space.name || 'Wiki 综合'),
        detail: `Wiki 综合 · ${Number(space.publishedPages || 0)} 页已发布`
    })).filter(item => Number.isSafeInteger(item.id) && item.id > 0 && Number.isSafeInteger(item.collectionId) && item.collectionId > 0)
        .filter(item => !query || `${item.name} ${item.detail}`.toLowerCase().includes(query));
    const closeMentionMenu = () => {
        const menu = document.getElementById('chat-route-mention-menu');
        if (!menu) return;
        mentionScope = '';
        mentionSearchQuery = '';
        mentionPage = 0;
        menu.hidden = true;
        window.Pivot.legacy.PivotSafeHtml?.setHtml(menu, '');
    };
    const applyMention = selection => {
        const field = input();
        if (!selection || !field) return;
        const start = field.value.lastIndexOf('@');
        if (start < 0) return;
        const token = `@${selection.name}`;
        field.value = `${field.value.slice(0, start)}${token} ${field.value.slice(field.selectionEnd || field.value.length)}`;
        const next = selection.kind === 'collection'
            ? { kind: 'collection', id: selection.id, token }
            : selection.kind === 'wiki'
                ? { kind: 'wiki', id: selection.id, collectionId: selection.collectionId, token }
                : { kind: 'tool', fullName: selection.fullName, token };
        selections = [...selections.filter(item => item.token !== token && (item.kind !== next.kind || (item.id || item.fullName) !== (next.id || next.fullName))), next].slice(-20);
        // @资料库 / @Wiki 是本条消息的显式覆盖，不应把“强制检索”写成
        // 长期偏好而让后续普通对话继续带着该范围检索。
        field.focus();
        window.Pivot.legacy.resizeUserInput?.();
        window.Pivot?.moduleApi?.('chat.uxInteractions')?.syncMentionChips?.();
        closeMentionMenu();
    };
    const appendMentionCandidate = (menu, candidate, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'chat-route-mention-item';
        button.dataset.routeMentionIndex = String(index);
        button.setAttribute('role', 'option');
        const name = document.createElement('strong');
        name.textContent = `@${candidate.name}`;
        const detail = document.createElement('small');
        detail.textContent = candidate.detail;
        button.append(name, detail);
        const select = event => { event.preventDefault(); applyMention(candidate); };
        button.addEventListener('mousedown', select);
        button.addEventListener('click', event => { if (event.detail === 0) select(event); });
        menu.appendChild(button);
    };
    const setMentionScope = scope => {
        mentionScope = ['tool', 'wiki'].includes(scope) ? scope : 'collection';
        // 用户先输入 @关键词 再选择类别时，保留关键词继续搜索。
        mentionSearchQuery = mentionQuery(input()?.value || '') || '';
        mentionPage = 0;
        if (mentionScope === 'tool') ensureMentionTools().catch(() => {});
        if (mentionScope === 'wiki') ensureMentionWikiSpaces().catch(() => {});
        renderMentionMenu({ focusSearch: true });
    };
    const appendScopeOption = (menu, scope, label, description, action) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'chat-route-mention-scope';
        if (action) button.dataset.chatMode = scope;
        else button.dataset.routeMentionScope = scope;
        button.setAttribute('role', 'option');
        const text = document.createElement('span');
        const title = document.createElement('strong');
        title.textContent = label;
        const detail = document.createElement('small');
        detail.textContent = description;
        text.append(title, detail);
        const arrow = document.createElement('span');
        arrow.className = 'chat-route-mention-scope-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = action ? '' : '›';
        button.append(text, arrow);
        const select = event => { event.preventDefault(); if (action) action(); else setMentionScope(scope); };
        button.addEventListener('mousedown', select);
        button.addEventListener('click', event => { if (event.detail === 0) select(event); });
        menu.appendChild(button);
    };
    const renderMentionScopePicker = (menu, typedQuery = '') => {
        const hint = document.createElement('div');
        hint.className = 'chat-route-mention-picker-hint';
        hint.textContent = typedQuery
            ? `已输入“${typedQuery}”，请选择要搜索的类型`
            : '选择要引用的能力';
        menu.appendChild(hint);
        // 建模与 Blender 执行已统一归口到「三维建模」应用，对话 @ 菜单不再提供主动建模模式开关。
        appendScopeOption(menu, 'collection', '知识库', '搜索有权访问的资料库');
        appendScopeOption(menu, 'wiki', 'Wiki 综合', '搜索已发布综合页所属 Space');
        appendScopeOption(menu, 'tool', '工具', '搜索当前允许使用的工具');
    };
    const renderMentionSearch = (menu, { focusSearch = false } = {}) => {
        const isToolScope = mentionScope === 'tool';
        const isWikiScope = mentionScope === 'wiki';
        const query = String(mentionSearchQuery || '').trim().toLowerCase();
        const header = document.createElement('div');
        header.className = 'chat-route-mention-search-header';
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'chat-route-mention-back';
        back.setAttribute('aria-label', '返回类型选择');
        back.textContent = '‹';
        back.addEventListener('mousedown', event => {
            event.preventDefault();
            mentionScope = '';
            mentionSearchQuery = '';
            mentionPage = 0;
            renderMentionMenu();
            input()?.focus();
        });
        const title = document.createElement('strong');
        title.textContent = isToolScope ? '搜索工具' : isWikiScope ? '搜索 Wiki 综合' : '搜索知识库';
        header.append(back, title);
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'chat-route-mention-search';
        search.placeholder = isToolScope ? '输入工具名称或服务' : isWikiScope ? '输入 Wiki Space 名称' : '输入知识库名称';
        search.value = mentionSearchQuery;
        search.setAttribute('aria-label', title.textContent);
        search.addEventListener('input', event => {
            mentionSearchQuery = String(event.target.value || '').toLowerCase();
            mentionPage = 0;
            renderMentionMenu({ focusSearch: true });
        });
        search.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                mentionScope = '';
                mentionSearchQuery = '';
                mentionPage = 0;
                renderMentionMenu();
                input()?.focus();
                return;
            }
            if (event.key === 'Enter') {
                const candidate = menu.querySelector('.chat-route-mention-item');
                if (candidate) {
                    event.preventDefault();
                    candidate.click();
                }
            }
        });
        menu.append(header, search);
        if ((isToolScope && toolsLoading) || (isWikiScope && wikiSpacesLoading)) {
            const loading = document.createElement('div');
            loading.className = 'chat-route-mention-empty';
            loading.textContent = isWikiScope ? '正在加载可访问 Wiki Space...' : '正在加载当前可用工具...';
            menu.appendChild(loading);
        } else {
            const allCandidates = isToolScope ? toolCandidates(query) : isWikiScope ? wikiCandidates(query) : collectionCandidates(query);
            const total = allCandidates.length;
            const pageCount = Math.max(1, Math.ceil(total / MENTION_PAGE_SIZE));
            const page = Math.min(Math.max(0, mentionPage), pageCount - 1);
            mentionPage = page;
            const start = page * MENTION_PAGE_SIZE;
            const candidates = allCandidates.slice(start, start + MENTION_PAGE_SIZE);
            if (!candidates.length) {
                const empty = document.createElement('div');
                empty.className = 'chat-route-mention-empty';
                empty.textContent = query
                    ? `未找到匹配的${isToolScope ? '工具' : isWikiScope ? 'Wiki 综合' : '知识库'}`
                    : `暂无可引用的${isToolScope ? '工具' : isWikiScope ? 'Wiki 综合' : '知识库'}`;
                menu.appendChild(empty);
            } else {
                const summary = document.createElement('div');
                summary.className = 'chat-route-mention-result-summary';
                summary.textContent = `已显示 ${start + 1}–${start + candidates.length} / ${total}`;
                menu.appendChild(summary);
                candidates.forEach((candidate, index) => appendMentionCandidate(menu, candidate, start + index));
                if (pageCount > 1) {
                    const pager = document.createElement('div');
                    pager.className = 'chat-route-mention-pager';
                    const previous = document.createElement('button');
                    previous.type = 'button';
                    previous.textContent = '上一页';
                    previous.disabled = page === 0;
                    const goPrevious = event => {
                        event.preventDefault();
                        mentionPage = Math.max(0, page - 1);
                        renderMentionMenu({ focusSearch: true });
                    };
                    previous.addEventListener('mousedown', goPrevious);
                    previous.addEventListener('click', event => { if (event.detail === 0) goPrevious(event); });
                    const pageText = document.createElement('span');
                    pageText.textContent = `${page + 1} / ${pageCount}`;
                    const next = document.createElement('button');
                    next.type = 'button';
                    next.textContent = '下一页';
                    next.disabled = page >= pageCount - 1;
                    const goNext = event => {
                        event.preventDefault();
                        mentionPage = Math.min(pageCount - 1, page + 1);
                        renderMentionMenu({ focusSearch: true });
                    };
                    next.addEventListener('mousedown', goNext);
                    next.addEventListener('click', event => { if (event.detail === 0) goNext(event); });
                    pager.append(previous, pageText, next);
                    menu.appendChild(pager);
                }
            }
        }
        if (focusSearch) {
            window.setTimeout(() => {
                search.focus();
                search.setSelectionRange(search.value.length, search.value.length);
            }, 0);
        }
    };
    const renderMentionMenu = ({ focusSearch = false } = {}) => {
        const typedQuery = mentionQuery(input()?.value || '');
        if (typedQuery === null) return closeMentionMenu();
        const menu = document.getElementById('chat-route-mention-menu');
        if (!menu) return;
        window.Pivot.legacy.PivotSafeHtml?.setHtml(menu, '');
        if (mentionScope) renderMentionSearch(menu, { focusSearch });
        else renderMentionScopePicker(menu, typedQuery);
        menu.hidden = false;
    };
    const ensureMentionTools = async () => {
        if (tools.length || toolsLoading || mentionScope !== 'tool') return toolsLoading;
        toolsLoading = (async () => {
            const response = await apiFetch(`${API_BASE}/mcp/tools`);
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || '工具目录加载失败');
            tools = Array.isArray(data.tools) ? data.tools : [];
            renderMentionMenu({ focusSearch: true });
        })().catch(() => {
            // 工具目录不可用时仍让知识库候选可用，不把加载错误当成权限结论。
            renderMentionMenu({ focusSearch: true });
        }).finally(() => {
            toolsLoading = null;
            renderMentionMenu({ focusSearch: true });
        });
        return toolsLoading;
    };
    const ensureMentionWikiSpaces = async () => {
        if (wikiSpaces.length || wikiSpacesLoading || mentionScope !== 'wiki') return wikiSpacesLoading;
        wikiSpacesLoading = (async () => {
            const response = await apiFetch(`${API_BASE}/knowledge/wiki/spaces`, { headers: authHeaders() });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || 'Wiki Space 目录加载失败');
            wikiSpaces = Array.isArray(data.data) ? data.data : [];
        })().catch(() => {
            wikiSpaces = [];
        }).finally(() => {
            wikiSpacesLoading = null;
            renderMentionMenu({ focusSearch: true });
        });
        return wikiSpacesLoading;
    };
    const enableMcpFromRouteTrace = async () => {
        try {
            if (localStorage.getItem('pivot_chat_mcp_enabled') === 'true'
                && window.Pivot.legacy.hasChatMcpConsent?.()) return true;
        } catch (_) {}
        const confirmed = await (window.Pivot.legacy.ensureChatMcpConsent?.() || Promise.resolve(true));
        if (!confirmed) return false;
        try { localStorage.setItem('pivot_chat_mcp_enabled', 'true'); } catch (_) {}
        return true;
    };
    const setAvailable = value => { available = value !== false; syncState(); };
    const resetAccountCache = () => {
        blenderModes.clear();
        sceneDrafts.clear();
        tools = [];
        wikiSpaces = [];
        toolsLoading = null;
        wikiSpacesLoading = null;
        clearOverrides();
        closeMentionMenu();
    };

    input()?.addEventListener('input', () => {
        if (mentionQuery(input()?.value || '') === null) {
            mentionScope = '';
            mentionSearchQuery = '';
            mentionPage = 0;
        }
        renderMentionMenu();
    });
    input()?.addEventListener('keydown', event => {
        if (event.isComposing || event.keyCode === 229) return;
        const menu = document.getElementById('chat-route-mention-menu');
        if (!menu?.hidden && event.key === 'Escape') {
            event.preventDefault();
            closeMentionMenu();
        } else if (!menu?.hidden && event.key === 'Enter' && !event.shiftKey) {
            const candidate = menu.querySelector('.chat-route-mention-item, .chat-route-mention-scope');
            if (candidate) {
                event.preventDefault();
                candidate.click();
            }
        }
    });
    document.addEventListener('click', event => {
        if (
            event.target.closest?.('#chat-route-mention-menu')
            || event.target.closest?.('#chat-mention-trigger-btn, [data-scene-action="mention"]')
            || event.target === input()
        ) return;
        closeMentionMenu();
    });
    window.Pivot.exposeModule('chat.autoRoute', {
        blenderActive,
        sceneDraft,
        consumeScene,
        setBlenderActive,
        bindNewSession,
        clearOverrides,
        closeMentionMenu,
        enableMcpFromRouteTrace,
        getAutoRouteEnabled,
        getOverrides,
        getRagPreference,
        getSelections,
        isAvailable: () => available,
        queueRagRetrievalForNextMessage,
        removeSelection,
        resetAccountCache,
        setAutoRouteEnabled,
        setAvailable,
        setRagPreference,
        syncState
    });
})();
