(function () {
    'use strict';

    function bind({ reviewing, hasReview, close, busy, committing, submit }) {
        const dialog = document.getElementById('presentation-create-modal');
        const form = document.getElementById('presentation-create-form');
        let trigger, session = 0, changed = false;
        form?.addEventListener('input', () => { changed = true; });
        dialog?.addEventListener('keydown', async event => {
            if (event.isComposing || event.defaultPrevented) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                if (committing()) return;
                const current = session;
                if (hasReview() || changed || busy() || document.getElementById('presentation-create-topic')?.value.trim()) {
                    const message = busy() ? '关闭后不再等待结果。已启动的后台任务需单独停止。是否关闭？'
                        : '关闭会清空本次输入和未确认的大纲调整，是否继续？';
                    if (!await window.Pivot.legacy.showConfirm('关闭新建窗口', message)) return;
                }
                if (current === session && !committing()) close();
                return;
            }
            if (event.key === 'Enter' && event.target.tagName === 'INPUT' && reviewing()) event.preventDefault();
            window.Pivot.moduleApi('apps.presentations.masterPageReview')?.trapDialogFocus(dialog, event);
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
        return { reset, restore };
    }

    window.Pivot.exposeModule('apps.presentations.creationDialog', { bind });
})();
