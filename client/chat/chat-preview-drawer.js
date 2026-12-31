// 对话右侧非模态预览抽屉：统一承载离线 HTML 沙箱、SVG、Mermaid/思维导图、PPT/Word/PDF/Excel 文档与任务结果文件预览。
(function initializeChatPreviewDrawer() {
    'use strict';

    let sequence = 0;
    let active = null;

    function currentUserKey() {
        return String(window.Pivot?.legacy?.currentUser?.id || 'current-page');
    }

    function setSafeMarkup(element, markup) {
        if (!element) return;
        const safeHtml = window.Pivot?.legacy?.PivotSafeHtml || window.Pivot?.html;
        if (safeHtml?.setHtml) {
            safeHtml.setHtml(element, markup);
            return;
        }
        if (typeof DOMParser !== 'undefined') {
            const parsed = new DOMParser().parseFromString(String(markup || ''), 'text/html');
            element.replaceChildren?.(...parsed.body.childNodes);
            return;
        }
        element.replaceChildren?.();
    }

    function hasBlockingOverlayForEscape() {
        if (document.fullscreenElement) return true;
        if (document.querySelector('.code-more-menu.is-open, .mermaid-more-menu.is-open')) return true;
        const confirm = document.getElementById('confirm-container');
        if (confirm && !confirm.classList.contains('hidden')) return true;
        const inputPrompt = document.getElementById('input-prompt-container');
        if (inputPrompt && !inputPrompt.classList.contains('hidden')) return true;
        if (document.querySelector('.modal-overlay:not(.hidden)')) return true;
        return false;
    }

    function syncBodyOpenClass() {
        if (typeof document.querySelector !== 'function' || !document.querySelector('.chat-result-preview, #pivot-artifact-modal-overlay.active')) {
            document.body.classList.remove('chat-result-preview-open');
        }
    }

    function close({ restoreFocus = true, reason = 'manual' } = {}) {
        sequence += 1;
        if (!active) {
            syncBodyOpenClass();
            return;
        }
        const prev = active;
        active = null;
        document.removeEventListener('keydown', prev.onKeydown);
        if (prev.activeCard) prev.activeCard.classList.remove('is-preview-active');
        if (prev.trigger?.isConnected) prev.trigger.setAttribute('aria-expanded', 'false');
        try {
            prev.onClose?.({ reason });
        } catch (_) { /* 关闭清理失败不阻断抽屉卸载 */ }
        prev.panel.remove();
        syncBodyOpenClass();
        if (restoreFocus && prev.trigger?.isConnected) {
            try { prev.trigger.focus({ preventScroll: true }); }
            catch (_) { prev.trigger.focus?.(); }
        }
    }

    function checkOwner() {
        if (active && active.owner !== currentUserKey()) {
            close({ restoreFocus: false, reason: 'user-change' });
            return false;
        }
        return true;
    }

    function closeForMessage(virtualMessageKey) {
        const key = String(virtualMessageKey || '');
        if (!key || !active || active.virtualMessageKey !== key) return;
        close({ restoreFocus: false, reason: 'message-removed' });
    }

    function closeForVirtualizerStop() {
        if (!active || !active.virtualMessageKey) return;
        close({ restoreFocus: false, reason: 'virtualizer-stop' });
    }

    function open(options = {}) {
        close({ restoreFocus: false, reason: 'switch' });
        window.Pivot?.moduleApi?.('chat.uxInteractions')?.closeCitationDrawer?.({ restoreFocus: false });
        window.Pivot?.moduleApi?.('chat.uxAdvanced')?.setOutlineOpen?.(false, { restoreFocus: false });
        window.Pivot?.ArtifactViewer?.close?.({ restoreFocus: false });
        if (options.kind !== 'result') {
            window.Pivot?.moduleApi?.('chat.taskActions')?.closeResultPreview?.();
        }

        const openSeq = sequence;
        const owner = options.owner !== undefined ? String(options.owner) : currentUserKey();
        const kind = String(options.kind || 'preview');
        const titleText = String(options.title || '预览');
        const badgeText = String(options.badge || '').trim();
        const trigger = options.trigger || null;
        const activeCard = options.activeCard || null;
        const virtualMessageKey = options.virtualMessageKey !== undefined
            ? String(options.virtualMessageKey || '')
            : String(activeCard?.closest?.('.message[data-virtual-message-key]')?.dataset?.virtualMessageKey || '');

        const panel = document.createElement('aside');
        panel.className = 'chat-result-preview';
        if (options.panelClass) panel.classList.add(...String(options.panelClass).split(/\s+/).filter(Boolean));
        panel.setAttribute('data-preview-owner', owner);
        panel.setAttribute('data-preview-kind', kind);
        panel.setAttribute('role', 'region');
        panel.setAttribute('aria-label', String(options.ariaLabel || `${titleText}预览`));

        const header = document.createElement('div');
        header.className = 'chat-result-preview-header';

        const main = document.createElement('div');
        main.className = 'chat-result-preview-header-main';

        if (options.iconHtml) {
            const icon = document.createElement('span');
            icon.className = 'chat-result-preview-header-icon';
            setSafeMarkup(icon, options.iconHtml);
            main.appendChild(icon);
        }

        const titleEl = document.createElement('strong');
        titleEl.className = 'chat-result-preview-title';
        titleEl.textContent = titleText;
        titleEl.title = titleText;
        main.appendChild(titleEl);

        const badgeEl = document.createElement('span');
        badgeEl.className = 'chat-result-preview-meta-badge';
        if (badgeText) {
            badgeEl.textContent = badgeText;
        } else {
            badgeEl.hidden = true;
        }
        main.appendChild(badgeEl);

        const actions = document.createElement('div');
        actions.className = 'chat-result-preview-header-actions';

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'btn-secondary btn-danger-outline chat-result-preview-close';
        closeBtn.textContent = String(options.closeLabel || '关闭预览');
        closeBtn.title = '关闭预览 (Esc)';
        closeBtn.addEventListener('click', () => close({ restoreFocus: true, reason: 'close-button' }));
        actions.appendChild(closeBtn);

        header.append(main, actions);

        const body = document.createElement('div');
        body.className = 'chat-result-preview-body';
        panel.append(header, body);
        document.body.appendChild(panel);
        document.body.classList.add('chat-result-preview-open');

        if (activeCard) activeCard.classList.add('is-preview-active');
        if (trigger?.setAttribute) trigger.setAttribute('aria-expanded', 'true');

        const onKeydown = event => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            if (!active || active.panel !== panel) return;
            if (hasBlockingOverlayForEscape()) return;
            event.preventDefault();
            close({ restoreFocus: true, reason: 'escape' });
        };
        document.addEventListener('keydown', onKeydown);

        const record = {
            panel,
            header,
            main,
            titleEl,
            badgeEl,
            actions,
            body,
            closeBtn,
            sequence: openSeq,
            owner,
            kind,
            trigger,
            activeCard,
            virtualMessageKey,
            onKeydown,
            onClose: typeof options.onClose === 'function' ? options.onClose : null
        };
        active = record;

        return {
            panel,
            header,
            main,
            titleEl,
            badgeEl,
            actions,
            body,
            closeBtn,
            sequence: openSeq,
            owner,
            virtualMessageKey,
            isCurrent: () => active === record && record.panel.isConnected && record.owner === currentUserKey(),
            setTitle(nextTitle) {
                const value = String(nextTitle || '预览');
                titleEl.textContent = value;
                titleEl.title = value;
                panel.setAttribute('aria-label', `${value}预览`);
            },
            setBadge(nextBadge) {
                const value = String(nextBadge || '').trim();
                badgeEl.textContent = value;
                badgeEl.hidden = !value;
            },
            setOnClose(fn) {
                record.onClose = typeof fn === 'function' ? fn : null;
            },
            close: opts => {
                if (active === record) close(opts);
            }
        };
    }

    function getCurrent() {
        if (!active) return null;
        return {
            kind: active.kind,
            panel: active.panel,
            activeCard: active.activeCard,
            virtualMessageKey: active.virtualMessageKey,
            owner: active.owner
        };
    }

    window.addEventListener?.('pagehide', () => close({ restoreFocus: false, reason: 'pagehide' }));
    document.addEventListener?.('pivot:chat-session-changing', () => close({ restoreFocus: false, reason: 'session-change' }));
    document.addEventListener?.('pivot:app-shown', () => { checkOwner(); });

    window.Pivot?.exposeModule?.('chat.previewDrawer', {
        open,
        close,
        checkOwner,
        closeForMessage,
        closeForVirtualizerStop,
        isOpen: () => Boolean(active),
        getCurrent
    });
})();
