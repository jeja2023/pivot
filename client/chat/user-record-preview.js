'use strict';

(function installUserRecordPreview() {
    const modal = document.getElementById('user-records-modal');
    const body = document.getElementById('user-records-body');
    const preview = document.getElementById('user-record-preview');
    if (!modal || !body || !preview) return;

    const title = document.getElementById('user-record-preview-title');
    const text = document.getElementById('user-record-preview-text');
    const status = document.getElementById('user-record-preview-status');
    let trigger = null;
    let pinned = false;
    let timer;

    function close(restoreFocus = false) {
        clearTimeout(timer);
        if (!trigger) return;
        trigger.setAttribute('aria-expanded', 'false');
        preview.classList.add('hidden');
        text.textContent = title.textContent = status.textContent = '';
        if (restoreFocus) trigger.focus({ preventScroll: true });
        trigger = null;
        pinned = false;
    }

    function position() {
        if (!trigger) return;
        const rect = trigger.getBoundingClientRect();
        const below = window.innerHeight - rect.bottom >= rect.top;
        const space = Math.min(window.innerHeight, below ? window.innerHeight - rect.bottom : rect.top);
        const left = rect.left + (rect.width - preview.offsetWidth) / 2;
        preview.style.left = `${Math.max(12, Math.min(left, window.innerWidth - preview.offsetWidth - 12))}px`;
        preview.style.maxHeight = `${Math.max(140, space - 24)}px`;
        const top = below ? rect.bottom + 4 : rect.top - preview.offsetHeight - 4;
        preview.style.top = `${Math.max(12, Math.min(top, window.innerHeight - preview.offsetHeight - 12))}px`;
    }

    function show(button, pin) {
        clearTimeout(timer);
        if (button !== trigger) {
            close();
            trigger = button;
            button.setAttribute('aria-expanded', 'true');
            title.textContent = button.getAttribute('aria-label');
            text.textContent = button.textContent;
            preview.classList.remove('hidden');
            text.scrollTop = 0;
            position();
        }
        if (pin) {
            pinned = true;
            text.focus({ preventScroll: true });
        }
    }

    // 关闭浮层会让下方单元格收到 pointerover，等待鼠标实际移动并停留后再预览。
    body.addEventListener('pointermove', event => {
        if (pinned || event.pointerType !== 'mouse' || event.buttons) return;
        const button = event.target.closest('.user-record-text');
        if (!button || button === trigger) return;
        clearTimeout(timer);
        timer = setTimeout(() => show(button, false), 300);
    });
    body.addEventListener('pointerout', () => clearTimeout(timer));
    body.addEventListener('click', event => {
        const button = event.target.closest('.user-record-text');
        if (button) show(button, true);
    });
    modal.addEventListener('pointerdown', event => {
        if (preview.contains(event.target)) pinned = true;
        else if (!event.target.closest('.user-record-text')) close();
    });
    document.addEventListener('keydown', event => {
        if (!trigger || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close(preview.contains(document.activeElement));
    }, true);
    window.addEventListener('resize', position);
    document.getElementById('user-record-preview-close').addEventListener('click', () => close(true));
    document.getElementById('user-record-preview-copy').addEventListener('click', async () => {
        const source = trigger;
        try {
            await window.Pivot.legacy.chatDialogHelpers.writeTextToClipboard(text.textContent);
            if (trigger === source) status.textContent = '已复制全文';
        } catch {
            if (trigger === source) status.textContent = '复制失败，请选中文字后手动复制';
        }
        position();
    });
    window.Pivot.exposeModule('settings.userRecordPreview', { close });
})();
