(function () {
    'use strict';

    function trapDialogFocus(dialog, event) {
        if (!dialog || event.key !== 'Tab') return;
        const selector = 'button:not([disabled]),[href],input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
        const items = Array.from(dialog.querySelectorAll(selector)).filter(el => el.getClientRects().length > 0 && !el.closest('.hidden,[inert]'));
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
            event.preventDefault();
            first.focus();
        }
    }

    function bind({ reviewing, hasReview, close, busy, committing, submit }) {
        const dialog = document.getElementById('presentation-create-modal');
        const form = document.getElementById('presentation-create-form');
        let trigger, session = 0, changed = false;
        const hasInput = () => hasReview() || changed || byId('presentation-create-topic')?.value.trim()
            || byId('presentation-create-material')?.value.trim() || byId('presentation-create-material-file')?.files?.length;
        form?.addEventListener('input', () => { changed = true; });
        dialog?.addEventListener('keydown', async event => {
            if (event.isComposing || event.defaultPrevented) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                if (committing()) return;
                const current = session;
                if (hasInput() || busy()) {
                    const message = busy() ? '关闭后不再等待结果。已启动的后台任务需单独停止。是否关闭？'
                        : '关闭会清空本次输入和未确认的大纲调整，是否继续？';
                    if (!await window.Pivot.legacy.showConfirm('关闭新建窗口', message)) return;
                }
                if (current === session && !committing()) close();
                return;
            }
            if (event.key === 'Enter' && event.target.tagName === 'INPUT' && reviewing()) event.preventDefault();
            trapDialogFocus(dialog, event);
        });
        form?.addEventListener('submit', async event => {
            event.preventDefault();
            if (reviewing() || busy()) return;
            const current = session;
            if (hasReview() && !await window.Pivot.legacy.showConfirm('重新生成大纲', '新大纲生成成功后将替换当前大纲和手动调整。是否继续？')) return;
            if (current === session && !reviewing() && !busy()) void submit();
        });
        function reset() {
            session += 1;
            trigger = document.activeElement;
            form?.reset();
            changed = false;
        }
        function restore() {
            session += 1;
            form?.reset();
            if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus();
            else document.getElementById('presentation-create-ai-btn')?.focus();
            trigger = null;
        }
        const byId = id => document.getElementById(id);
        function syncOutlineVisualControls(profile) {
            const toneEl = byId('presentation-outline-color-tone');
            if (toneEl) toneEl.value = profile?.colorTone || 'template';
            const fontEl = byId('presentation-outline-minimum-body-font');
            if (fontEl) fontEl.value = profile?.minimumBodyFontPt ? String(profile.minimumBodyFontPt) : '';
        }

        function readOutlineVisualControls(review) {
            if (!review?.intelligent) return;
            const toneEl = byId('presentation-outline-color-tone');
            const fontEl = byId('presentation-outline-minimum-body-font');
            if (!toneEl && !fontEl) return;
            const nextProfile = { ...(review.request.productionProfile || {}) };
            if (toneEl) {
                nextProfile.colorTone = toneEl.value || 'template';
                const formTone = byId('presentation-create-color-tone');
                if (formTone) formTone.value = nextProfile.colorTone;
            }
            if (fontEl) {
                const parsed = Number(fontEl.value);
                if (fontEl.value !== '' && Number.isFinite(parsed) && parsed >= 9 && parsed <= 36) {
                    nextProfile.minimumBodyFontPt = parsed;
                } else {
                    delete nextProfile.minimumBodyFontPt;
                }
                const formFont = byId('presentation-create-minimum-body-font');
                if (formFont) formFont.value = nextProfile.minimumBodyFontPt ? String(nextProfile.minimumBodyFontPt) : '';
            }
            review.request.productionProfile = nextProfile;
        }

        async function openDraft(open) {
            const current = session;
            if (hasInput() && !await window.Pivot.legacy.showConfirm('打开文稿', '打开文稿将离开新建窗口，未提交的内容和附件会清空。是否继续？')) return;
            if (current !== session || busy() || committing() || dialog.classList.contains('hidden')) return;
            dialog.inert = true;
            try {
                if (await open() && current === session) close();
            } finally { dialog.inert = false; }
        }

        return { reset, restore, openDraft, syncOutlineVisualControls, readOutlineVisualControls };
    }

    window.Pivot.exposeModule('apps.presentations.creationDialog', { bind });
})();
