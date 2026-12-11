/* 对话输入区 P2 生产力增强：斜杠快捷提示词模板（/）与流式生成期间排队待发队列 */
(function initializeChatUxComposer() {
    'use strict';

    const SEND_PHASE_LABELS = new Map([
        ['preparing', '正在准备发送'],
        ['attachments', '正在处理附件'],
        ['connector', '正在检查本机工具'],
        ['sending', '正在发送']
    ]);

    const BUILTIN_SLASH_TEMPLATES = Object.freeze([
        {
            command: '/总结',
            title: '总结核心要点',
            desc: '按核心结论、关键事实、待办行动项输出结构化摘要',
            content: '请帮我总结以下内容，按「核心结论 / 关键事实 / 待办行动项」分点输出：\n'
        },
        {
            command: '/公文润色',
            title: '公文规范润色',
            desc: '优化正式公文的逻辑结构、措辞严谨度与行文节奏',
            content: '请按正式公文写作规范润色以下文稿，保留原意并提升表达的准确性与条理性：\n'
        },
        {
            command: '/翻译',
            title: '中英精准互译',
            desc: '保持专业术语一致，兼顾中文自然表达',
            content: '请将以下内容精准翻译（中文译为英文，英文译为中文），保留专有名词并确保行文自然：\n'
        },
        {
            command: '/表格',
            title: '整理为对比表格',
            desc: '将多段文本提炼为清晰的 Markdown 对比表',
            content: '请将以下信息按核心维度整理为 Markdown 对比表格，并在表后补充简要分析结论：\n'
        },
        {
            command: '/代码审查',
            title: '代码排查与审查',
            desc: '聚焦正确性、边界条件、安全隐患与最小修复方案',
            content: '请审查以下代码，指出潜在缺陷、边界问题、安全风险以及最小可落地的修复建议：\n'
        },
        {
            command: '/行动项',
            title: '提炼行动清单',
            desc: '抽出负责人、截止时间、交付物与依赖风险',
            content: '请从以下材料中提炼可执行的行动清单，标明任务事项、建议负责人、交付物与关注风险：\n'
        }
    ]);

    let slashPromptsCache = null;
    let slashPromptsOwner = '';
    let slashPromptsLoading = null;
    let slashSelectedIndex = 0;
    const queuedMessagesBySession = new Map();

    function currentUserId() {
        return String(window.Pivot?.legacy?.currentUser?.id || 'anonymous');
    }

    function currentSessionKey() {
        return String(window.Pivot?.legacy?.currentSessionId || '').trim();
    }

    function resolveApiFetch() {
        return window.Pivot?.legacy?.apiFetch || globalThis.apiFetch || window.fetch.bind(window);
    }

    function resolveApiBase() {
        return window.Pivot?.legacy?.API_BASE || (typeof globalThis.API_BASE === 'string' ? globalThis.API_BASE : '/api');
    }

    function resolveAuthHeaders() {
        return window.Pivot?.legacy?.authHeaders?.() || (typeof globalThis.authHeaders === 'function' ? globalThis.authHeaders() : {});
    }

    async function ensureSlashPromptsLoaded() {
        const uid = currentUserId();
        if (slashPromptsCache && slashPromptsOwner === uid) return slashPromptsCache;
        if (slashPromptsLoading) return slashPromptsLoading;
        slashPromptsLoading = (async () => {
            try {
                const res = await resolveApiFetch()(`${resolveApiBase()}/prompts?surface=chat`, { headers: resolveAuthHeaders() });
                if (!res.ok) throw new Error('提示词库加载失败');
                const rows = await res.json();
                slashPromptsCache = Array.isArray(rows)
                    ? rows.map(row => ({
                        command: `/${String(row.name || '').trim()}`,
                        title: String(row.name || '自定义模板').trim(),
                        desc: String(row.description || row.category || '个人/团队提示词模板').trim(),
                        content: `${String(row.content || '').trim()}\n`
                    })).filter(item => item.title && item.content.trim())
                    : [];
                slashPromptsOwner = uid;
            } catch (_) {
                slashPromptsCache = [];
                slashPromptsOwner = uid;
            } finally {
                slashPromptsLoading = null;
            }
            return slashPromptsCache;
        })();
        return slashPromptsLoading;
    }

    function getSlashQuery(value) {
        const text = String(value || '');
        if (!text.startsWith('/') || text.includes('\n')) return null;
        const body = text.slice(1);
        if (body.includes(' ')) return null;
        return body.trim().toLowerCase();
    }

    function closeSlashMenu() {
        const menu = document.getElementById('chat-slash-menu');
        if (!menu) return;
        menu.hidden = true;
        menu.replaceChildren();
        slashSelectedIndex = 0;
    }

    function applySlashTemplate(template) {
        const input = document.getElementById('user-input');
        if (!input || !template) return;
        const current = String(input.value || '');
        const trimmed = current.trim();
        // 输入框为空或正在输入斜杠指令时直接替换为模板；已有正文时保留原文并前置引导语
        if (!trimmed || getSlashQuery(current) !== null) {
            input.value = template.content;
        } else {
            input.value = `${template.content}${current}`;
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
        window.Pivot?.legacy?.resizeUserInput?.();
        closeSlashMenu();
    }

    async function renderSlashMenu({ force = false } = {}) {
        const input = document.getElementById('user-input');
        const menu = document.getElementById('chat-slash-menu');
        if (!input || !menu) return;
        const rawQuery = getSlashQuery(input.value);
        if (rawQuery === null && !force) {
            closeSlashMenu();
            return;
        }
        const query = rawQuery === null ? '' : rawQuery;
        const remote = await ensureSlashPromptsLoaded();
        if (!force && getSlashQuery(input.value) !== rawQuery) return;

        const allTemplates = [...BUILTIN_SLASH_TEMPLATES, ...(remote || [])];
        const filtered = allTemplates.filter(item =>
            !query
            || item.command.toLowerCase().includes(query)
            || item.title.toLowerCase().includes(query)
            || item.desc.toLowerCase().includes(query)
        ).slice(0, 8);

        menu.replaceChildren();
        const head = document.createElement('div');
        head.className = 'chat-slash-menu-head';
        head.textContent = '快捷提示词模板（↑↓ 选择，Enter 插入）';
        menu.appendChild(head);

        if (!filtered.length) {
            const empty = document.createElement('div');
            empty.className = 'chat-outline-empty';
            empty.textContent = '未找到匹配的提示词模板';
            menu.appendChild(empty);
            menu.hidden = false;
            return;
        }

        slashSelectedIndex = Math.min(slashSelectedIndex, filtered.length - 1);
        filtered.forEach((item, index) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn-secondary chat-slash-item${index === slashSelectedIndex ? ' is-selected' : ''}`;
            btn.setAttribute('role', 'option');
            btn.dataset.slashIndex = String(index);
            const title = document.createElement('strong');
            title.textContent = `${item.command} · ${item.title}`;
            const desc = document.createElement('span');
            desc.textContent = item.desc;
            btn.append(title, desc);
            btn.addEventListener('mousedown', event => {
                event.preventDefault();
                applySlashTemplate(item);
            });
            btn.addEventListener('click', event => {
                if (event.detail === 0) applySlashTemplate(item);
            });
            menu.appendChild(btn);
        });
        menu._slashCandidates = filtered;
        menu.hidden = false;
    }

    function getSessionQueue(sessionId = currentSessionKey()) {
        const key = String(sessionId || '__new__');
        if (!queuedMessagesBySession.has(key)) queuedMessagesBySession.set(key, []);
        return queuedMessagesBySession.get(key);
    }

    function renderQueueBar() {
        const bar = document.getElementById('chat-send-queue-bar');
        if (!bar) return;
        const queue = getSessionQueue();
        bar.replaceChildren();
        if (!queue.length) {
            bar.hidden = true;
            window.Pivot?.moduleApi?.('chat.uxInteractions')?.syncComposerBarsVisibility?.();
            return;
        }

        const head = document.createElement('div');
        head.className = 'chat-send-queue-head';
        const label = document.createElement('span');
        label.textContent = `待发送队列（${queue.length} 条，当前回复完成后自动发出）`;
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'btn-secondary btn-xs';
        clearBtn.textContent = '清空队列';
        clearBtn.addEventListener('click', () => {
            queue.length = 0;
            renderQueueBar();
        });
        head.append(label, clearBtn);
        bar.appendChild(head);

        queue.forEach((text, index) => {
            const row = document.createElement('div');
            row.className = 'chat-send-queue-item';
            const span = document.createElement('span');
            span.className = 'chat-send-queue-item-text';
            span.textContent = `${index + 1}. ${text}`;
            span.title = text;

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'btn-secondary btn-xs';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', () => {
                queue.splice(index, 1);
                renderQueueBar();
            });
            row.append(span, cancelBtn);
            bar.appendChild(row);
        });

        bar.hidden = false;
        window.Pivot?.moduleApi?.('chat.uxInteractions')?.syncComposerBarsVisibility?.();
    }

    function enqueuePendingMessage(text) {
        const clean = String(text || '').trim();
        if (!clean) return false;
        const queue = getSessionQueue();
        if (queue.length >= 5) {
            window.Pivot?.legacy?.showToast?.('待发送队列最多保留 5 条消息', 'warning');
            return false;
        }
        queue.push(clean);
        renderQueueBar();
        window.Pivot?.legacy?.showToast?.('已加入待发送队列，当前回复完成后将自动发送', 'info');
        return true;
    }

    function flushNextQueuedMessage() {
        if (window.Pivot?.moduleApi?.('chat.generations')?.busy?.()) return;
        const queue = getSessionQueue();
        if (!queue.length) return;
        const nextText = queue.shift();
        renderQueueBar();
        const input = document.getElementById('user-input');
        if (!input || !nextText) return;
        input.value = nextText;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        window.Pivot?.legacy?.resizeUserInput?.();
        window.setTimeout(() => {
            if (!window.Pivot?.moduleApi?.('chat.generations')?.busy?.()) {
                window.Pivot?.legacy?.sendMessage?.();
            }
        }, 60);
    }

    function countPendingAttachments() {
        const list = window.Pivot?.legacy?.pendingAttachments;
        if (Array.isArray(list)) return list.length;
        const preview = document.getElementById('attachment-preview');
        if (!preview || preview.classList.contains('hidden')) return 0;
        return preview.querySelectorAll('.attachment-chip, .attachment-item, [data-attachment-id]').length;
    }

    function syncComposerState() {
        const input = document.getElementById('user-input');
        const sendBtn = document.getElementById('send-btn');
        const meta = document.getElementById('chat-composer-meta');
        const status = document.getElementById('chat-composer-send-status');
        const shortcuts = document.getElementById('chat-scene-shortcuts');
        const raw = String(input?.value || '');
        const trimmedLength = raw.trim().length;
        const attachmentCount = countPendingAttachments();
        const isEmpty = trimmedLength === 0 && attachmentCount === 0;

        sendBtn?.classList.toggle('is-send-empty', isEmpty);
        const statusText = SEND_PHASE_LABELS.get(window.Pivot?.moduleApi?.('chat.generations')?.phase?.()) || '';
        if (status && status.textContent !== statusText) status.textContent = statusText;

        if (meta) {
            if (isEmpty) {
                meta.textContent = 'Enter 发送';
                meta.classList.remove('is-active');
            } else {
                const parts = [];
                if (attachmentCount > 0) parts.push(`${attachmentCount} 份附件`);
                if (trimmedLength > 0) parts.push(`${trimmedLength} 字`);
                meta.textContent = parts.join(' · ');
                meta.classList.add('is-active');
            }
        }

        if (shortcuts) {
            shortcuts.hidden = !isEmpty;
        }
    }

    function resizeComposerInput() {
        const input = document.getElementById('user-input');
        if (!input) return;
        const expanded = Boolean(input.closest('.input-wrapper')?.classList.contains('is-composer-expanded'));
        const minHeight = expanded ? 180 : 50;
        const maxHeight = expanded ? Math.min(Math.round((window.innerHeight || 900) * 0.52), 420) : 240;
        input.style.height = 'auto';
        const sh = input.scrollHeight;
        input.style.height = `${sh > minHeight ? Math.min(sh, maxHeight) : minHeight}px`;
        syncComposerState();
    }

    function setComposerExpanded(expanded) {
        const wrapper = document.querySelector('.chat-workspace-view .input-wrapper') || document.querySelector('.input-wrapper');
        const btn = document.getElementById('chat-composer-expand-btn');
        if (!wrapper) return false;
        const next = Boolean(expanded);
        wrapper.classList.toggle('is-composer-expanded', next);
        if (btn) {
            btn.setAttribute('aria-pressed', next ? 'true' : 'false');
            const label = next ? '收起大编辑框' : '展开大编辑框';
            btn.setAttribute('aria-label', label);
            btn.title = label;
        }
        window.Pivot?.legacy?.resizeUserInput?.();
        return next;
    }

    function toggleMentionTrigger() {
        const input = document.getElementById('user-input');
        const menu = document.getElementById('chat-route-mention-menu');
        if (!input) return;
        closeSlashMenu();
        if (menu && !menu.hidden) {
            window.Pivot?.moduleApi?.('chat.autoRoute')?.closeMentionMenu?.();
            input.focus();
            return;
        }
        const current = String(input.value || '');
        if (!/(?:^|\s)@[^\s@]*$/u.test(current)) {
            const prefix = current && !/\s$/u.test(current) ? `${current} ` : current;
            input.value = `${prefix}@`;
        }
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        window.Pivot?.legacy?.resizeUserInput?.();
    }

    function bindEvents() {
        const input = document.getElementById('user-input');
        input?.addEventListener('input', () => {
            void renderSlashMenu();
            syncComposerState();
        });
        input?.addEventListener('keydown', event => {
            if (event.isComposing || event.keyCode === 229) return;
            const slashMenu = document.getElementById('chat-slash-menu');
            if (slashMenu && !slashMenu.hidden) {
                const candidates = slashMenu._slashCandidates || [];
                if (event.key === 'Escape') {
                    event.preventDefault();
                    closeSlashMenu();
                    return;
                }
                if (event.key === 'ArrowDown' && candidates.length) {
                    event.preventDefault();
                    slashSelectedIndex = (slashSelectedIndex + 1) % candidates.length;
                    void renderSlashMenu({ force: getSlashQuery(input.value) === null });
                    return;
                }
                if (event.key === 'ArrowUp' && candidates.length) {
                    event.preventDefault();
                    slashSelectedIndex = (slashSelectedIndex - 1 + candidates.length) % candidates.length;
                    void renderSlashMenu({ force: getSlashQuery(input.value) === null });
                    return;
                }
                if (event.key === 'Enter' && !event.shiftKey && candidates.length) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    applySlashTemplate(candidates[slashSelectedIndex] || candidates[0]);
                    return;
                }
            }

            const mentionMenu = document.getElementById('chat-route-mention-menu');
            if (event.key === 'Enter' && !event.shiftKey && (!mentionMenu || mentionMenu.hidden)) {
                const generations = window.Pivot?.moduleApi?.('chat.generations');
                if (generations?.busy?.()) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    const phase = generations.phase?.();
                    if ((phase === 'sending' || phase === 'generating') && enqueuePendingMessage(input.value)) {
                        input.value = '';
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                        window.Pivot?.legacy?.resizeUserInput?.();
                    }
                }
            }
        }, true);

        document.getElementById('chat-mention-trigger-btn')?.addEventListener('click', () => {
            toggleMentionTrigger();
        });

        document.getElementById('chat-slash-trigger-btn')?.addEventListener('click', event => {
            event.stopPropagation();
            const slashMenu = document.getElementById('chat-slash-menu');
            if (slashMenu && !slashMenu.hidden) {
                closeSlashMenu();
                return;
            }
            window.Pivot?.moduleApi?.('chat.autoRoute')?.closeMentionMenu?.();
            void renderSlashMenu({ force: true });
            input?.focus();
        });

        document.getElementById('chat-composer-expand-btn')?.addEventListener('click', () => {
            const wrapper = document.querySelector('.chat-workspace-view .input-wrapper') || document.querySelector('.input-wrapper');
            const isExpanded = Boolean(wrapper?.classList.contains('is-composer-expanded'));
            setComposerExpanded(!isExpanded);
            input?.focus();
        });

        document.getElementById('chat-scene-shortcuts')?.addEventListener('click', event => {
            const chip = event.target.closest?.('.chat-scene-chip');
            if (!chip) return;
            if (chip.dataset.sceneAction === 'mention') {
                toggleMentionTrigger();
                return;
            }
            const rawPrompt = chip.dataset.scenePrompt || '';
            if (!rawPrompt || !input) return;
            input.value = rawPrompt.replace(/\\n/g, '\n');
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            window.Pivot?.legacy?.resizeUserInput?.();
        });

        const attachmentPreview = document.getElementById('attachment-preview');
        if (attachmentPreview && typeof window.MutationObserver === 'function') {
            const observer = new window.MutationObserver(() => syncComposerState());
            observer.observe(attachmentPreview, { childList: true, attributes: true, attributeFilter: ['class'] });
        }

        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            const slashMenu = document.getElementById('chat-slash-menu');
            const mentionMenu = document.getElementById('chat-route-mention-menu');
            if (slashMenu && !slashMenu.hidden) {
                closeSlashMenu();
                return;
            }
            if (mentionMenu && !mentionMenu.hidden) return;
            const wrapper = document.querySelector('.chat-workspace-view .input-wrapper') || document.querySelector('.input-wrapper');
            if (wrapper?.classList.contains('is-composer-expanded')) {
                setComposerExpanded(false);
            }
        });

        document.addEventListener('click', event => {
            const slashMenu = document.getElementById('chat-slash-menu');
            const slashTrigger = document.getElementById('chat-slash-trigger-btn');
            if (
                slashMenu
                && !slashMenu.hidden
                && !slashMenu.contains(event.target)
                && event.target !== input
                && !(slashTrigger && slashTrigger.contains(event.target))
            ) {
                closeSlashMenu();
            }
        });

        document.addEventListener('pivot:chat-session-updated', () => {
            closeSlashMenu();
            setComposerExpanded(false);
            renderQueueBar();
            syncComposerState();
        });

        document.addEventListener('pivot:chat-generation-state', event => {
            if (event.detail?.busy === false) {
                flushNextQueuedMessage();
            }
            syncComposerState();
        });

        syncComposerState();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindEvents);
    } else {
        bindEvents();
    }

    window.Pivot?.exposeModule?.('chat.uxComposer', {
        closeSlashMenu,
        enqueuePendingMessage,
        renderQueueBar,
        resizeComposerInput,
        setComposerExpanded,
        syncComposerState,
        toggleMentionTrigger
    });
})();
