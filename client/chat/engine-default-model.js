// --- 默认模型保存模块 ---
const saveMyDefaultModel = async (modelId = undefined, btn = null) => {
    const targetModelId = (modelId === undefined) ? document.getElementById('model-selector')?.value : modelId;
    if (targetModelId === undefined) return;
    const prevState = btn ? {
        text: btn.innerText,
        borderColor: btn.style.borderColor,
        color: btn.style.color,
        disabled: btn.disabled
    } : null;
    const rollback = () => {
        if (!btn || !prevState) return;
        btn.innerText = prevState.text;
        btn.style.borderColor = prevState.borderColor;
        btn.style.color = prevState.color;
        btn.disabled = prevState.disabled;
    };
    if (btn) {
        btn.disabled = true;
        btn.innerText = targetModelId ? '取消默认' : '设为默认';
        btn.style.borderColor = targetModelId ? 'var(--danger)' : 'var(--primary)';
        btn.style.color = targetModelId ? 'var(--danger)' : 'var(--primary)';
    }
    try {
        const res = await apiFetch(`${API_BASE}/settings/default-model`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ default_model_id: targetModelId })
        });
        if (res.ok) {
            showToast(targetModelId ? '已设为默认模型' : '已取消默认设置');
            const selector = document.getElementById('model-selector');
            if (selector) selector.value = targetModelId;
            if (btn) btn.disabled = false;
        } else {
            rollback();
            const payload = await res.json().catch(() => ({}));
            showToast(payload.error || '默认模型设置失败，请稍后重试', 'error');
        }
    } catch (_e) {
        rollback();
        showToast('默认模型设置失败，请检查网络连接', 'error');
    }
};

window.Pivot?.exposeModule?.('chat.defaultModel', { saveMyDefaultModel }, ['saveMyDefaultModel']);
