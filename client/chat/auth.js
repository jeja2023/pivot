// --- 认证逻辑 ---
let isLogin = true;
let allowPublicRegistration = false;
window.Pivot.legacy.allowPublicRegistration = false;

function clearLegacyOfficialWritingStorage() {
    // 公文库已迁移到按用户归属的服务端存储。仅清理旧版不含用户标识的
    // 浏览器缓存，避免账号切换后被下一位登录用户读取。
    try {
        localStorage.removeItem('pivot_official_writing_state_v1');
        localStorage.removeItem('pivot_official_writing_library_v2');
    } catch (_) {}
}

function syncAuthModeClass() {
    const authContainer = document.getElementById('auth-container');
    if (!authContainer) return;
    authContainer.classList.toggle('is-login-mode', isLogin);
    authContainer.classList.toggle('is-register-mode', !isLogin);
}
window.Pivot.legacy.setPublicRegistrationState = (enabled) => {
    allowPublicRegistration = enabled === true;
    window.Pivot.legacy.allowPublicRegistration = allowPublicRegistration;
    document.getElementById('auth-toggle')?.classList.toggle('hidden', !allowPublicRegistration);
};
window.Pivot.legacy.PASSWORD_RULE_DESCRIPTION = '至少 8 位，并同时包含字母和数字';
window.Pivot.legacy.getPasswordValidationMessage = (password, label = '密码') => {
    const value = String(password || '');
    const missing = [];
    if (!value) return `请输入${label}。${label}要求：${window.Pivot.legacy.PASSWORD_RULE_DESCRIPTION}。`;
    if (value.length < 8) missing.push('至少 8 位');
    if (!/[A-Za-z]/.test(value)) missing.push('包含字母');
    if (!/[0-9]/.test(value)) missing.push('包含数字');
    return missing.length ? `${label}不符合要求：请确保${missing.join('、')}。完整规则：${window.Pivot.legacy.PASSWORD_RULE_DESCRIPTION}。` : '';
};

window.Pivot.legacy.toggleAuthPassword = (inputId, iconId) => {
    const input = document.getElementById(inputId);
    const icon = document.getElementById(iconId);
    if (!input || !icon) return;
    if (input.type === 'password') {
        input.type = 'text';
        PivotSafeHtml.setHtml(icon, '<path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line>');
    } else {
        input.type = 'password';
        PivotSafeHtml.setHtml(icon, '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" />');
    }
};

async function loadAuthConfig() {
    try {
        const res = await apiFetch(API_BASE + '/auth/config');
        const data = await res.json();
        window.Pivot.legacy.setPublicRegistrationState(data.allowPublicRegistration === true);
        window.Pivot.legacy.publicUrl = data.publicUrl || '';
    } catch (e) {
        window.Pivot.legacy.setPublicRegistrationState(false);
    }
}

// 显式定义界面显示控制逻辑
window.Pivot.legacy.showAuth = () => {
    window.Pivot.moduleApi('apps.transcription')?.suspend?.();
    window.Pivot.ArtifactViewer?.close?.();
    window.Pivot.moduleApi('workspaces.personal')?.reset?.();
    window.Pivot.moduleApi('chat.generations')?.clear?.();
    window.Pivot.moduleApi('chat.sessions')?.clearActiveChatSession?.();
    window.Pivot.moduleApi('chat.tasks')?.detachAll?.();
    window.Pivot.moduleApi('chat.taskActions')?.closeResultPreview?.();
    window.Pivot.moduleApi('chat.mcpTools')?.clearChatMcpConsent?.();
    window.Pivot.moduleApi('chat.autoRoute')?.resetAccountCache?.();
    window.Pivot.moduleApi('agent.workflowLauncher')?.reset?.();
    window.Pivot.moduleApi('agent.workflowExperience')?.closeStart?.({ restoreFocus: false });
    window.Pivot?.moduleApi?.('apps.policyReview')?.reset?.();
    window.Pivot?.moduleApi?.('rag.documents')?.onWorkspaceClose?.();
    window.Pivot?.moduleApi?.('knowledge.product')?.resetAccount?.();
    const input = document.getElementById('user-input');
    if (input) input.value = '';
    const authContainer = document.getElementById('auth-container');
    authContainer?.classList.remove('hidden');
    syncAuthModeClass();
    document.getElementById('app').classList.add('hidden');
    document.body?.classList.add('auth-active');
    document.body?.classList.remove('is-main-workspace-full');
    document.body?.setAttribute('data-active-workspace', 'auth');
    document.querySelector('.chat-container')?.setAttribute('data-active-workspace', 'chat');
    if (window.Pivot.legacy.updateContextUsage) window.Pivot.legacy.updateContextUsage(null);
    window.Pivot.legacy.loadLoginAnnouncements?.();
};

window.Pivot.legacy.showApp = (options = {}) => {
    if (!currentUser) return;
    document.getElementById('auth-container').classList.add('hidden');
    document.getElementById('app').classList.remove('hidden');
    document.body?.classList.remove('auth-active');
    document.dispatchEvent(new window.CustomEvent('pivot:app-shown'));
    const restoreWorkspace = options.restoreWorkspace !== false;
    const messageLink = window.Pivot.moduleApi('workspaces.navigation')?.getChatMessageLink?.();
    if (messageLink && window.Pivot.legacy.selectSession) {
        void window.Pivot.legacy.selectSession(messageLink.sessionId, undefined, { targetMessageId: messageLink.messageId });
    } else if (restoreWorkspace && window.Pivot.legacy.restoreMainWorkspaceAfterLogin) {
        Promise.resolve(window.Pivot.legacy.restoreMainWorkspaceAfterLogin()).catch(err => {
            console.error('恢复主工作区失败:', err);
            window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace?.('personal');
        });
    } else if (window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace) {
        window.Pivot.moduleApi('workspaces.navigation').showMainWorkspace('personal');
    }

    // 更新用户信息显示
    const userDisplay = document.getElementById('user-info') || document.getElementById('current-username');
    const displayName = currentUser.nickname || currentUser.username;
    if (userDisplay) {
        userDisplay.innerText = displayName;
        userDisplay.title = currentUser.nickname && currentUser.username && currentUser.nickname !== currentUser.username
            ? `${currentUser.nickname} (${currentUser.username})`
            : displayName;
    }
    
    const isSuperAdmin = isSuperAdminUser(currentUser);
    const isAdminRole = isAdminUser(currentUser);
    const tier = typeof getPermissionTier === 'function' ? getPermissionTier(currentUser) : (isSuperAdmin ? 'admin' : (isAdminRole ? 'manager' : 'user'));
    const isRoleAdmin = (tier === 'manager' || isAdminRole) && !isSuperAdmin;
    const isRegular = tier === 'user' && !isAdminRole && !isSuperAdmin;
    const tag = document.getElementById('admin-tag');
    if (tag) {
        tag.classList.remove('hidden');
        tag.classList.toggle('is-super-admin', isSuperAdmin || tier === 'admin');
        tag.classList.toggle('is-role-admin', isRoleAdmin);
        tag.classList.toggle('is-regular-user', isRegular);
        const label = typeof getPermissionLabel === 'function' ? getPermissionLabel(currentUser) : (isSuperAdmin ? '系统管理员' : (isRoleAdmin ? '管理员' : '用户'));
        tag.title = label;
        tag.setAttribute('aria-label', label);
    }

    document.querySelectorAll('.admin-only:not(.admin-tab-content)').forEach(el => {
        el.classList.toggle('hidden', !isAdminRole);
    });
    const adminPanelBtn = document.getElementById('admin-panel-btn');
    if (adminPanelBtn) adminPanelBtn.classList.toggle('hidden', !isAdminRole);
    document.querySelectorAll('.admin-root-only').forEach(el => {
        el.classList.toggle('hidden', !isSuperAdmin);
    });

    // 登录成功后加载必要数据
    if (window.Pivot.legacy.loadSessions) window.Pivot.legacy.loadSessions();
    if (window.Pivot.legacy.loadSettings) window.Pivot.legacy.loadSettings();
    if (window.Pivot.legacy.refreshModelSelector) window.Pivot.legacy.refreshModelSelector();
    if (window.Pivot.legacy.initAgentRealtime) window.Pivot.legacy.initAgentRealtime();
    if (window.Pivot.legacy.initAnnouncements) window.Pivot.legacy.initAnnouncements();
    if (window.Pivot.legacy.loadKnowledgeCollections) window.Pivot.legacy.loadKnowledgeCollections();
    if (window.Pivot.legacy.refreshRagTagControlsForSelectedCollections) window.Pivot.legacy.refreshRagTagControlsForSelectedCollections();
};

document.getElementById('auth-toggle')?.addEventListener('click', () => {
    if (!allowPublicRegistration) return showToast('当前已关闭公开注册，请联系管理员创建账号', 'error');
    isLogin = !isLogin;
    syncAuthModeClass();
    const authTitleAction = document.getElementById('auth-title-action');
    if (authTitleAction) authTitleAction.innerText = isLogin ? '欢迎登录' : '注册账号';
    const authModeLabel = document.getElementById('auth-mode-label');
    if (authModeLabel) authModeLabel.innerText = isLogin ? '使用账号进入工作台' : '创建 Pivot 智枢账号';
    const authToggle = document.getElementById('auth-toggle');
    if (authToggle) authToggle.innerText = isLogin ? '没有账号？点击注册' : '已有账号？点击登录';
    const authSubmit = document.getElementById('auth-submit');
    const authSubmitLabel = authSubmit?.querySelector('span');
    if (authSubmitLabel) authSubmitLabel.innerText = isLogin ? '进入系统' : '立即注册';
    else if (authSubmit) authSubmit.innerText = isLogin ? '进入系统' : '立即注册';
    const passwordInput = document.getElementById('password');
    if (passwordInput) {
        passwordInput.placeholder = isLogin ? '请输入密码' : '密码（至少8位，包含字母和数字）';
        passwordInput.autocomplete = isLogin ? 'current-password' : 'new-password';
    }
    document.querySelectorAll('.reg-only').forEach(el => el.classList.toggle('hidden', isLogin));
});

let isAuthSubmitting = false;
document.getElementById('auth-submit')?.addEventListener('click', async (e) => {
    e?.preventDefault?.();
    if (isAuthSubmitting) return;
    const usernameInput = document.getElementById('username');
    const passwordInput = document.getElementById('password');
    const nicknameInput = document.getElementById('nickname');
    const unitInput = document.getElementById('unit');
    const confirmPwInput = document.getElementById('confirm-password');
    if (!usernameInput || !passwordInput || !nicknameInput || !unitInput || !confirmPwInput) {
        return showToast('登录表单未加载完成，请刷新页面', 'error');
    }

    const username = usernameInput.value;
    const password = passwordInput.value;
    const nickname = nicknameInput.value;
    const unit = unitInput.value;
    const confirmPw = confirmPwInput.value;

    if (!username || !password) return showToast('请输入账号密码');
    
    if (!isLogin) {
        if (password !== confirmPw) return showToast('两次输入的密码不一致', 'error');
        const passwordError = window.Pivot.legacy.getPasswordValidationMessage(password);
        if (passwordError) return showToast(passwordError, 'error');
        if (!nickname) return showToast('请输入显示名称', 'error');
        if (!/^[\u4e00-\u9fa5]+$/.test(nickname)) return showToast('显示名称必须是中文姓名', 'error');
        if (!unit) return showToast('请输入工作单位', 'error');
    }

    const path = isLogin ? '/auth/login' : '/auth/register';
    const body = isLogin ? { username, password } : { username, password, nickname, unit };

    isAuthSubmitting = true;
    try {
        const res = await apiFetch(API_BASE + path, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        
        if (isLogin) {
            setCsrfToken(data.csrfToken || '');
            if (data.tokenExpiresAt) window.Pivot.api?.scheduleProactiveTokenRefresh?.(data.tokenExpiresAt);
            currentUser = data.user;
            localStorage.removeItem('pivot_token');
            window.Pivot.legacy.showApp({ restoreWorkspace: false });
        } else {
            showToast('注册成功，请登录');
            document.getElementById('auth-toggle').click();
        }
    } catch (e) {
        showToast(e.message, 'error');
    } finally {
        isAuthSubmitting = false;
    }
});

window.Pivot.legacy.logout = async ({ forced = false } = {}) => {
    const writingSaved = await window.Pivot?.moduleApi?.('apps.officialWriting')?.flush?.();
    if (!forced && writingSaved === false && !await window.Pivot.legacy.showConfirm?.('公文尚未保存',
        '部分公文保存失败或存在冲突。取消退出可返回公文列表重试、另存或备份。确认放弃未保存的修改并退出？')) return;
    if (await window.Pivot.moduleApi('apps.presentations')?.logout?.() === false) return;
    window.Pivot.api?.clearProactiveTokenRefresh?.();
    window.Pivot.legacy.stopAnnouncements?.();
    window.Pivot.authSession?.broadcast?.('logout');
    await window.pivotDesktop?.disconnectLocalTasks?.().catch(() => {});
    window.Pivot.moduleApi('apps.codeWorkspace')?.suspend?.();
    window.Pivot.moduleApi('chat.workspaceStatus')?.reset?.();
    window.Pivot.moduleApi('apps.modeling3d')?.suspend?.();
    window.Pivot.ArtifactViewer?.close?.();
    window.Pivot.moduleApi('chat.voicePlatform')?.cancelLoad?.();
    window.Pivot.moduleApi('chat.realtimeVoice')?.stopRealtimeVoice?.();
    window.Pivot.moduleApi('chat.memoryActions')?.stopChatVoiceInput?.();
    window.Pivot.moduleApi('chat.serverVoiceSynthesis')?.cancel?.();
    window.Pivot.moduleApi('chat.sessions')?.clearActiveChatSession?.();
    window.Pivot.moduleApi('chat.tasks')?.detachAll?.();
    window.Pivot.moduleApi('chat.taskActions')?.closeResultPreview?.();
    window.Pivot.moduleApi('chat.mcpTools')?.clearChatMcpConsent?.();
    window.Pivot.moduleApi('chat.autoRoute')?.resetAccountCache?.();
    window.Pivot.moduleApi('chat.generations').clear?.();
    await window.Pivot.moduleApi('chat.sendRecovery')?.remove?.({ ownerId: String(window.Pivot.legacy.currentUser?.id) });
    window.Pivot?.moduleApi?.('apps.officialWriting')?.reset?.();
    await window.Pivot.moduleApi('apps.mindmaps').logout?.();
    if (window.Pivot.legacy.closeAgentRealtime) window.Pivot.legacy.closeAgentRealtime();
    // 等待退出前的草稿保存完成，再禁止旧请求触发续期。
    window.Pivot.api?.beginLogout?.();
    try {
        await apiFetch(API_BASE + '/auth/logout', {
            method: 'POST'
        });
    } catch (_) {}
    localStorage.removeItem('pivot_token');
    clearLegacyOfficialWritingStorage();
    sessionStorage.clear();
    setCsrfToken('');
    window.Pivot?.moduleApi?.('settings.audit')?.reset?.();
    window.Pivot?.moduleApi?.('rag.documents')?.onWorkspaceClose?.();
    window.Pivot?.moduleApi?.('knowledge.product')?.resetAccount?.();
    currentUser = null;
    location.reload();
};

// --- 表单交互体验优化：支持回车键 (Enter) 提交 ---
document.getElementById('auth-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    document.getElementById('auth-submit')?.click();
});

document.querySelectorAll('#auth-form input').forEach((input) => {
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            document.getElementById('auth-submit')?.click();
        }
    });
});

loadAuthConfig();

// --- 账户安全与 API Key 管理 ---

function formatKeyExpiry(expiresAt) {
    if (!expiresAt) {
        return '<span class="key-expiry-permanent">永久有效</span>';
    }
    const safeStr = String(expiresAt).trim();
    const expTime = new Date(safeStr.replace(' ', 'T')).getTime();
    const formatted = formatDateToCN(safeStr);
    if (Number.isNaN(expTime)) {
        return `<span class="key-expiry-muted">${escapeHtml(formatted)}</span>`;
    }
    const diffMs = expTime - Date.now();
    if (diffMs <= 0) {
        return `<span class="key-expiry-expired" title="${escapeHtml(formatted)}">已过期</span>`;
    }
    const diffDays = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
    if (diffDays <= 7) {
        const remainingLabel = diffDays === 1 ? '1 天内到期' : `余 ${diffDays} 天`;
        return `<span class="key-expiry-warning" title="${escapeHtml(formatted)}">${remainingLabel}</span>`;
    }
    const dateOnly = formatted.split(' ')[0] || formatted;
    return `<span title="${escapeHtml(formatted)}">${escapeHtml(dateOnly)} <small class="key-expiry-muted">(余${diffDays}天)</small></span>`;
}

window.Pivot.legacy.loadApiKeys = async function() {
    try {
        const keysTab = document.getElementById('tab-content-keys');
        keysTab?.querySelectorAll('.super-admin-only').forEach(el => {
            el.classList.toggle('hidden', !isSuperAdminUser());
        });
        const res = await apiFetch(`${API_BASE}/auth/keys`);
        if (!res.ok) throw new Error('加载 API Key 失败');
        const data = await res.json();
        const keys = Array.isArray(data) ? data : (data.keys || []);
        window.Pivot.legacy.updateApiAccessState?.(data.apiAccessEnabled === true);
        const body = document.getElementById('api-keys-body');
        if (keys.length === 0) {
            renderTableMessage(body, 10, '暂无 API Key，点击右上角新建', { padding: '30px', color: 'var(--text-muted)' });
        } else {
            PivotSafeHtml.setHtml(body, keys.map((k, index) => `
                <tr>
                    <td class="text-center">${index + 1}</td>
                    <td>${escapeHtml(k.name)}</td>
                    <td style="font-family: monospace; font-size: 0.85rem;">${k.key.length > 12 ? k.key.slice(0, 3) + '...' + k.key.slice(-4) : k.key}</td>
                    <td class="text-center" title="${Number(k.input_tokens || 0).toLocaleString()} Tokens" style="font-size: 0.85rem; font-weight: 600; color: var(--primary);">${formatTokenCount(k.input_tokens)}</td>
                    <td class="text-center" title="${Number(k.output_tokens || 0).toLocaleString()} Tokens" style="font-size: 0.85rem; font-weight: 600; color: var(--primary);">${formatTokenCount(k.output_tokens)}</td>
                    <td class="text-center" title="${Number(k.usage_tokens || 0).toLocaleString()} Tokens" style="font-size: 0.85rem; font-weight: 600; color: var(--primary);">${formatTokenCount(k.usage_tokens)}</td>
                    <td style="font-size: 0.8rem; color: var(--text-muted);">${formatDateToCN(k.created_at)}</td>
                    <td class="key-expiry-cell">${formatKeyExpiry(k.expires_at)}</td>
                    <td style="font-size: 0.8rem; color: var(--text-muted);">${k.last_used_at ? formatDateToCN(k.last_used_at) : '从未'}</td>
                    <td class="text-center">
                        <button class="btn-danger" type="button" title="删除" data-api-key-action="delete" data-api-key-id="${k.id}">删除</button>
                    </td>
                </tr>
            `).join(''));
        }
        // 同步加载可用模型信息
        window.Pivot.legacy.loadAvailableModels();
    } catch (e) {
        showToast(e.message, 'error');
    }
}

document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-api-key-action="delete"]');
    if (!button) return;
    window.Pivot.legacy.deleteApiKey(button.dataset.apiKeyId);
});

window.Pivot.legacy.openApiCallLogsModal = function() {
    if (!isSuperAdminUser()) return;
    const modal = document.getElementById('api-call-logs-modal');
    modal?.classList.remove('hidden');
    modal?.setAttribute('aria-hidden', 'false');
    document.getElementById('api-call-log-search')?.focus();
    window.Pivot.legacy.loadApiCallLogs?.(1);
}

window.Pivot.legacy.closeApiCallLogsModal = function() {
    const modal = document.getElementById('api-call-logs-modal');
    modal?.classList.add('hidden');
    modal?.setAttribute('aria-hidden', 'true');
}

window.Pivot.legacy.loadApiCallLogs = async function(page = 1) {
    if (!isSuperAdminUser()) return;
    pageState.apiCallLogs = page;
    const body = document.getElementById('api-call-logs-body');
    if (!body) return;
    const keyword = document.getElementById('api-call-log-search')?.value || '';
    try {
        const limit = pageState.limit || 15;
        const params = new URLSearchParams({ page, limit, keyword });
        const res = await apiFetch(`${API_BASE}/stats/api-call-logs?${params.toString()}`);
        if (!res.ok) throw new Error('加载第三方 API 调用记录失败');
        const { data, total } = await res.json();
        if (!data.length) {
            renderTableMessage(body, 10, '暂无第三方 API 调用记录', { color: 'var(--text-muted)' });
            renderPagination('apiCallLogs', total, page);
            return;
        }
        PivotSafeHtml.setHtml(body, data.map((row, idx) => {
            const requestText = row.request_messages || '未保留正文';
            const responseText = row.response_text || row.error_message || '未保留正文';
            const statusText = row.status === 'error' ? '失败' : '成功';
            const statusColor = row.status === 'error' ? 'var(--danger)' : 'var(--primary)';
            return `
                <tr>
                    <td class="text-center">${(page - 1) * limit + idx + 1}</td>
                    <td title="${escapeHtml(formatDateToCN(row.created_at))}">${escapeHtml(formatDateToCN(row.created_at))}</td>
                    <td title="${escapeHtml(row.nickname || row.username)}">${escapeHtml(row.nickname || row.username)}</td>
                    <td title="${escapeHtml(row.api_key_name || row.key_preview || '-')}">${escapeHtml(row.api_key_name || row.key_preview || '-')}</td>
                    <td title="${escapeHtml(row.model_name || '-')}">${escapeHtml(row.model_name || '-')}</td>
                    <td class="text-center" title="${Number(row.input_tokens || 0).toLocaleString()}">${formatTokenCount(row.input_tokens)}</td>
                    <td class="text-center" title="${Number(row.output_tokens || 0).toLocaleString()}">${formatTokenCount(row.output_tokens)}</td>
                    <td title="${escapeHtml(requestText)}">${escapeHtml(requestText)}</td>
                    <td title="${escapeHtml(responseText)}">${escapeHtml(responseText)}</td>
                    <td class="text-center" style="color:${statusColor};font-weight:600;" title="${escapeHtml(row.error_message || statusText)}">${statusText}</td>
                </tr>
            `;
        }).join(''));
        renderPagination('apiCallLogs', total, page);
    } catch (e) {
        renderTableMessage(body, 10, e.message, { color: 'var(--danger)' });
    }
}

window.Pivot.legacy.loadAvailableModels = async function() {
    const listEl = document.getElementById('available-models-list');
    if (!listEl) return;
    if (window.Pivot.legacy.apiAccessEnabled === false) {
        PivotSafeHtml.setHtml(listEl, '<span style="color: var(--text-muted);">API 接入已关闭，暂无外部调用模型</span>');
        return;
    }
    try {
        const res = await apiFetch(`${API_BASE}/models/available`);
        if (!res.ok) throw new Error('加载可用模型失败');
        const models = await res.json();
        if (models.length === 0) {
            PivotSafeHtml.setHtml(listEl, '<span style="color: var(--text-muted);">暂无可用全局模型</span>');
            return;
        }
        const renderCapabilityText = (model) => {
            if (model.type === 'embedding') {
                return model.source === 'personal' ? '向量 · 个人配置' : '向量 · 系统配置';
            }
            const labels = ['聊天'];
            if (Number(model.supports_vision || 0) === 1 || model.capabilities?.includes('vision')) labels.push('视觉');
            if (Number(model.supports_reasoning || 0) === 1 || model.capabilities?.includes('reasoning')) labels.push('推理');
            return labels.join(' · ');
        };
        const renderModelChip = (model) => {
            const isEmbedding = model.type === 'embedding';
            const endpoint = model.endpoint || (isEmbedding ? '/v1/embeddings' : '/v1/chat/completions');
            const modelName = model.model_name || model.id;
            return `
                <code class="api-model-chip ${isEmbedding ? 'is-embedding' : 'is-chat'}" title="友好名称: ${escapeHtml(model.name || modelName)}&#10;接口: ${escapeHtml(endpoint)}">
                    <span>${escapeHtml(modelName)}</span>
                    <small>${escapeHtml(renderCapabilityText(model))}</small>
                </code>
            `;
        };
        // 简化展示：只显示模型标识 (model 参数值)，使用标签形式排列
        PivotSafeHtml.setHtml(listEl, `
            <div class="api-model-chip-list">
                ${models.map(renderModelChip).join('')}
            </div>
            <p class="api-model-note">* 以上为外部调用时 model 参数需填写的具体值；聊天对话使用 /v1/chat/completions，代码补全使用 /v1/completions（支持 prompt / input / prefix / suffix），向量生成使用 /v1/embeddings。</p>
        `);
    } catch (e) {
        PivotSafeHtml.setHtml(listEl, `<span style="color: var(--danger);">加载失败: ${escapeHtml(e.message)}</span>`);
    }
}

window.Pivot.legacy.createApiKey = function() {
    if (window.Pivot.legacy.apiAccessEnabled === false) {
        showToast('API 接入已关闭，暂不能新建密钥', 'error');
        return;
    }
    const nameInput = document.getElementById('new-key-name');
    if (nameInput) nameInput.value = '我的第三方密钥';
    const expiresSelect = document.getElementById('new-key-expires');
    if (expiresSelect) expiresSelect.value = '90';
    const customDaysWrap = document.getElementById('new-key-custom-days-wrap');
    if (customDaysWrap) customDaysWrap.classList.add('hidden');
    const customDaysInput = document.getElementById('new-key-custom-days');
    if (customDaysInput) customDaysInput.value = '';
    document.getElementById('key-input-view')?.classList.remove('hidden');
    document.getElementById('key-result-view')?.classList.add('hidden');
    const modal = document.getElementById('key-modal');
    modal?.classList.remove('hidden');
    modal?.setAttribute('aria-hidden', 'false');
    nameInput?.focus();
};

document.getElementById('new-key-expires')?.addEventListener('change', (e) => {
    const customWrap = document.getElementById('new-key-custom-days-wrap');
    if (!customWrap) return;
    if (e.target.value === 'custom') {
        customWrap.classList.remove('hidden');
        document.getElementById('new-key-custom-days')?.focus();
    } else {
        customWrap.classList.add('hidden');
    }
});

window.Pivot.legacy.confirmCreateKey = async function() {
    const button = document.querySelector('[data-static-action="confirm-create-key"]');
    const name = document.getElementById('new-key-name')?.value?.trim() || '未命名密钥';
    const expiresSelect = document.getElementById('new-key-expires');
    const expiresVal = expiresSelect ? expiresSelect.value : '90';

    let expiresInDays = expiresVal;
    if (expiresVal === 'custom') {
        const customInput = document.getElementById('new-key-custom-days');
        const days = parseInt(customInput?.value, 10);
        if (!Number.isFinite(days) || days < 1 || days > 3650) {
            showToast('自定义有效天数必须在 1 到 3650 天之间', 'error');
            customInput?.focus();
            return;
        }
        expiresInDays = days;
    }

    if (button) {
        button.disabled = true;
        button.dataset.originalText = button.innerText;
        button.innerText = '正在创建…';
    }
    try {
        const res = await apiFetch(`${API_BASE}/auth/keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, expiresInDays })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || `创建密钥失败（HTTP ${res.status}）`);
        
        // 显示结果视图
        document.getElementById('generated-key-text').innerText = data.key;
        const expiryTextEl = document.getElementById('generated-key-expiry-text');
        if (expiryTextEl) {
            expiryTextEl.textContent = data.expires_at ? `有效期至：${data.expires_at}` : '有效期：永久有效';
        }
        document.getElementById('key-input-view')?.classList.add('hidden');
        document.getElementById('key-result-view')?.classList.remove('hidden');
        
        window.Pivot.legacy.loadApiKeys();
    } catch (e) {
        showToast(e.message, 'error');
    } finally {
        if (button) {
            button.disabled = false;
            button.innerText = button.dataset.originalText || '确定创建';
        }
    }
};

window.Pivot.legacy.closeKeyModal = function() {
    const modal = document.getElementById('key-modal');
    modal?.classList.add('hidden');
    modal?.setAttribute('aria-hidden', 'true');
}

window.Pivot.legacy.copyGeneratedKey = function() {
    const text = document.getElementById('generated-key-text').innerText;
    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(() => {
            showToast('密钥已复制到剪贴板');
        }).catch(err => {
            console.error('写入剪贴板失败:', err);
            fallbackCopyTextToClipboard(text);
        });
    } else {
        fallbackCopyTextToClipboard(text);
    }
}

function fallbackCopyTextToClipboard(text) {
    const textArea = document.createElement("textarea");
    textArea.value = text;
    // 确保不可见且不影响布局
    textArea.style.position = "fixed";
    textArea.style.left = "-9999px";
    textArea.style.top = "0";
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    try {
        const successful = document.execCommand('copy');
        if (successful) {
            showToast('密钥已复制到剪贴板 (兼容模式)');
        } else {
            showToast('复制失败，请手动选择复制', 'error');
        }
    } catch (err) {
        showToast('复制异常，请手动选择复制', 'error');
    }
    document.body.removeChild(textArea);
}

window.Pivot.legacy.deleteApiKey = async function(id) {
    window.Pivot.legacy.showConfirm('删除 API Key', '确定要删除此 API Key 吗？相关服务将无法再通过此密钥访问。', async () => {
        try {
            const res = await apiFetch(`${API_BASE}/auth/keys/${id}`, { method: 'DELETE' });
            if (res.ok) {
                showToast('密钥已注销');
                window.Pivot.legacy.loadApiKeys();
            }
        } catch (e) {
            showToast('操作失败', 'error');
        }
    });
}

window.Pivot.legacy.updatePassword = async function() {
    const oldPassword = document.getElementById('pw-old').value;
    const newPassword = document.getElementById('pw-new').value;
    const confirmPassword = document.getElementById('pw-confirm').value;

    if (!oldPassword || !newPassword || !confirmPassword) return showToast('请填写所有密码项');
    if (newPassword !== confirmPassword) return showToast('新密码两次输入不一致', 'error');
    const passwordError = window.Pivot.legacy.getPasswordValidationMessage?.(newPassword, '新密码') || '';
    if (passwordError) return showToast(passwordError, 'error');

    const button = document.getElementById('pw-update-btn');
    if (button) {
        button.disabled = true;
        button.dataset.originalText = button.innerText;
        button.innerText = '正在更新…';
    }
    try {
        const res = await apiFetch(`${API_BASE}/settings/password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ oldPassword, newPassword })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || `密码修改失败（HTTP ${res.status}）`);
        document.getElementById('pw-old').value = '';
        document.getElementById('pw-new').value = '';
        document.getElementById('pw-confirm').value = '';
        showToast('密码修改成功，请重新登录');
        setTimeout(() => window.Pivot.legacy.logout({ forced: true }), 1500);
    } catch (e) {
        showToast(e.message, 'error');
    } finally {
        if (button) {
            button.disabled = false;
            button.innerText = button.dataset.originalText || '立即更新密码';
        }
    }
}
