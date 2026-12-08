function openCredentialsDrawer(opts = {}) {
    const api = window.Pivot?.moduleApi?.('agent.automationResources');
    if (typeof api?.open === 'function') {
        api.open({ tab: 'credentials', ...opts });
    } else {
        showToast('受控凭据管理尚未就绪，请刷新页面后重试', 'error');
    }
}

function bindCredentialsHubActions() {
    const hubCard = document.getElementById('mcp-card-security-credentials');
    if (!hubCard || hubCard.dataset.bound === '1') return;
    hubCard.dataset.bound = '1';

    document.getElementById('mcp-hub-create-credential')?.addEventListener('click', (e) => {
        e.stopPropagation();
        openCredentialsDrawer({ action: 'create' });
    });

    document.getElementById('mcp-hub-open-credentials-drawer')?.addEventListener('click', (e) => {
        e.stopPropagation();
        openCredentialsDrawer();
    });

    hubCard.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        openCredentialsDrawer();
    });
}

async function loadMcpCredentials() {
    let credentials = [];
    try {
        const credRes = await apiFetch(`${API_BASE}/agents/credentials`);
        const credData = await credRes.json().catch(() => ({}));
        if (credRes.ok && Array.isArray(credData.data)) credentials = credData.data;
    } catch (_err) {
        // 忽略网络或服务异常
    }

    const metricEl = document.getElementById('mcp-metric-credentials');
    if (metricEl) {
        metricEl.textContent = `${credentials.length} 个可用凭据`;
    }

    bindCredentialsHubActions();

    return credentials;
}

window.Pivot?.exposeModule?.('mcp.credentials', {
    load: loadMcpCredentials,
    openDrawer: openCredentialsDrawer
});
