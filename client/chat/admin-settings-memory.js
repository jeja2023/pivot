/* 长期记忆工作区：从 admin-settings.js 拆出，保留原有 Pivot 兼容 API。 */

async function updateMemoryStatus(memoryId, status) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆状态更新失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function deleteMemory(memoryId) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆删除失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

let currentLongTermMemories = [];
const ENHANCED_MEMORY_TYPE_LABELS = {
    preference: '用户偏好',
    fact: '项目事实',
    decision: '长期决策',
    episode: '历史片段'
};
const MEMORY_STATUS_LABELS = {
    active: '活跃',
    pending: '待确认',
    review_required: '来源待复核',
    disabled: '禁用',
    deleted: '已删除'
};

function formatMemoryStatusLabel(status) {
    const normalized = String(status || 'active').trim();
    return MEMORY_STATUS_LABELS[normalized] || '未知状态';
}

function getCurrentMemory(memoryId) {
    return currentLongTermMemories.find(memory => String(memory.id) === String(memoryId)) || null;
}

function toDateTimeLocal(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const match = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
    return match ? `${match[1]}T${match[2]}` : '';
}

function renderEnhancedMemorySummary(summary = {}) {
    const grid = document.getElementById('memory-summary-grid');
    if (!grid) return;
    const byType = summary.byType || {};
    const items = [
        ['启用状态', summary.enabled ? '已启用' : '已关闭'],
        ['活跃记忆', Number(summary.active || 0)],
        ['待确认', Number(summary.pending || 0)],
        ['来源待复核', Number(summary.reviewRequired || 0)],
        ['用户偏好', Number(byType.preference || 0)],
        ['项目事实', Number(byType.fact || 0)],
        ['长期决策', Number(byType.decision || 0)],
        ['历史片段', Number(byType.episode || 0)]
    ];
    PivotSafeHtml.setHtml(grid, items.map(([label, value]) => `
        <div class="memory-summary-card">
            <span>${escapeHtml(label)}</span>
            <strong>${escapeHtml(String(value))}</strong>
        </div>
    `).join(''));
}

window.Pivot.legacy.updateLongTermMemoryEnabled = async function(enabled) {
    const toggle = document.getElementById('long-term-memory-toggle');
    if (toggle) toggle.disabled = true;
    try {
        const res = await apiFetch(`${API_BASE}/memories/settings`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '长期记忆设置保存失败');
        if (toggle) toggle.checked = data.enabled !== false;
        renderEnhancedMemorySummary(data.summary);
        showToast(data.enabled ? '长期记忆已启用' : '长期记忆已关闭');
    } catch (e) {
        if (toggle) toggle.checked = !enabled;
        showToast(e.message || '长期记忆设置保存失败', 'error');
    } finally {
        if (toggle) toggle.disabled = false;
    }
};

async function saveMemory(memoryId, payload) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆保存失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function fetchMemorySource(memoryId) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/source`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆来源加载失败');
    return data;
}

async function approveMemorySourceReview(memoryId, sourceKind, sourceRef) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceKind, sourceRef })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '来源复核确认失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function attachKnowledgeDocumentSource(memoryId, documentId) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/knowledge-document`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documentId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '关联知识文档来源失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function approveKnowledgeDocumentSourceReview(memoryId, sourceRef) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/knowledge-document/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceRef })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '知识文档来源复核失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function attachWorkflowSource(memoryId, workflowId) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/workflow`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workflowId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '关联工作流来源失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function approveWorkflowSourceReview(memoryId, sourceRef) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/workflow/review`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceRef })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '工作流来源复核失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function attachSkillSource(memoryId, skillId) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/skill`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ skillId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '关联技能来源失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function approveSkillSourceReview(memoryId, sourceRef) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/skill/review`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceRef })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '技能来源复核失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function attachWorkspaceSource(memoryId, deviceId, worktreeName) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/workspace`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId, worktreeName })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '关联代码工作区来源失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function approveWorkspaceSourceReview(memoryId, sourceRef) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/sources/workspace/review`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceRef })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '代码工作区来源复核失败');
    document.dispatchEvent(new globalThis.CustomEvent('pivot:memory-changed'));
    return data;
}

async function fetchMemoryUsage(memoryId) {
    const res = await apiFetch(`${API_BASE}/memories/${memoryId}/usage`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆使用说明加载失败');
    return data.usage || {};
}

async function fetchMemoryMergeSuggestions() {
    const res = await apiFetch(`${API_BASE}/memories/merge-suggestions?limit=20`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '合并建议加载失败');
    return data.suggestions || [];
}

async function mergeMemoryPair(targetId, sourceId) {
    const res = await apiFetch(`${API_BASE}/memories/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId, sourceId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆合并失败');
    return data;
}

window.Pivot.legacy.openMemoryEditModal = function(memory) {
    window.Pivot?.getModule?.('settings.memoryUi')?.ensureMemoryModalsAttached?.();
    const modal = document.getElementById('memory-edit-modal');
    const idInput = document.getElementById('memory-edit-id');
    const typeInput = document.getElementById('memory-edit-type');
    const contentInput = document.getElementById('memory-edit-content');
    const salienceInput = document.getElementById('memory-edit-salience');
    const confidenceInput = document.getElementById('memory-edit-confidence');
    const scopeInput = document.getElementById('memory-edit-scope');
    const scopeReferenceInput = document.getElementById('memory-edit-scope-reference');
    const validFromInput = document.getElementById('memory-edit-valid-from');
    const expiresAtInput = document.getElementById('memory-edit-expires-at');
    if (!modal || !idInput || !typeInput || !contentInput || !salienceInput || !confidenceInput || !scopeInput || !scopeReferenceInput || !validFromInput || !expiresAtInput) {
        return showToast('记忆编辑窗口加载异常，请刷新后重试', 'error');
    }
    if (!memory) return showToast('记忆数据已刷新，请重新加载后再编辑', 'error');
    idInput.value = memory.id;
    typeInput.value = memory.type || 'episode';
    contentInput.value = memory.content || '';
    salienceInput.value = Number(memory.salience || 0).toFixed(2);
    confidenceInput.value = Number(memory.confidence || 0).toFixed(2);
    scopeInput.value = memory.scope || 'user';
    scopeReferenceInput.value = memory.scope === 'project' ? (memory.projectId || memory.scopeReference || '') : (memory.scopeReference || '');
    validFromInput.value = toDateTimeLocal(memory.validFrom);
    expiresAtInput.value = toDateTimeLocal(memory.expiresAt);
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    contentInput.focus();
};

window.Pivot.legacy.closeMemoryEditModal = function() {
    const modal = document.getElementById('memory-edit-modal');
    modal?.classList.add('hidden');
    modal?.setAttribute('aria-hidden', 'true');
};

function renderMemorySource(data = {}, options = {}) {
    const body = document.getElementById('memory-source-body');
    if (!body) return;
    const session = data.session || {};
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const evidence = Array.isArray(data.evidence) ? data.evidence : [];
    PivotSafeHtml.setHtml(body, `
        <div class="memory-source-meta">
            <strong>${escapeHtml(session.title || session.id || '-')}</strong>
            <span>${escapeHtml(session.updatedAt || session.createdAt || '')}</span>
        </div>
        <div class="memory-source-list">
            ${messages.length ? messages.map(message => {
                const roleMap = { user: '用户', assistant: '助手', system: '系统' };
                const roleLabel = roleMap[String(message.role || '').toLowerCase()] || message.role || '消息';
                return `
                <article class="memory-source-message">
                    <div>
                        <strong>${escapeHtml(roleLabel)}</strong>
                        <span>#${escapeHtml(String(message.id || ''))}</span>
                    </div>
                    <pre>${escapeHtml(message.content || '')}</pre>
                </article>`;
            }).join('') : '<p class="muted">暂无可追溯消息</p>'}
        </div>
        ${evidence.length ? `<div class="memory-source-list memory-source-evidence-list">${evidence.map(item => {
            const pendingReview = Boolean(item.reviewRequiredAt);
            const canConfirmRun = pendingReview && item.sourceKind === 'agent_run' && item.sourceRef;
            const canConfirmMessage = pendingReview && item.sourceKind === 'message' && item.sourceRef;
            const canConfirmKnowledge = pendingReview && item.sourceKind === 'knowledge_document' && /^knowledge_document:\d+$/.test(item.sourceRef || '');
            const canConfirmWorkflow = pendingReview && item.sourceKind === 'agent_workflow' && /^agent_workflow:\d+$/.test(item.sourceRef || '');
            const canConfirmSkill = pendingReview && item.sourceKind === 'agent_skill' && /^agent_skill:[A-Za-z0-9._-]{1,64}$/.test(item.sourceRef || '');
            const canConfirmWorkspace = pendingReview && item.sourceKind === 'workspace' && /^workspace:[A-Za-z0-9._-]{1,64}:[A-Za-z0-9._-]{1,64}$/.test(item.sourceRef || '');
            const sourceLabel = canConfirmRun ? '任务' : canConfirmKnowledge ? '知识文档' : canConfirmWorkflow ? '工作流' : canConfirmSkill ? '技能' : canConfirmWorkspace ? '代码工作区' : '消息';
            const sourceKind = canConfirmRun ? 'agent_run' : canConfirmKnowledge ? 'knowledge_document' : canConfirmWorkflow ? 'agent_workflow' : canConfirmSkill ? 'agent_skill' : canConfirmWorkspace ? 'workspace' : 'message';
            const kindLabels = { message: '对话消息', agent_run: '任务执行', knowledge_document: '知识文档', agent_workflow: '工作流', agent_skill: '技能', workspace: '代码工作区', automatic: '自动提取' };
            const actorLabels = { user: '用户', assistant: '助手', system: '系统', runtime: '系统运行' };
            const actorLabel = actorLabels[String(item.assertedBy || 'user').toLowerCase()] || item.assertedBy || '用户';
            const kindLabel = kindLabels[String(item.sourceKind || 'automatic').toLowerCase()] || item.sourceKind || '自动提取';
            const reviewControl = canConfirmRun || canConfirmMessage || canConfirmKnowledge || canConfirmWorkflow || canConfirmSkill || canConfirmWorkspace
                ? `<button class="btn-primary" type="button" data-memory-source-review="1" data-memory-id="${escapeHtml(String(options.memoryId || ''))}" data-source-kind="${sourceKind}" data-source-ref="${escapeHtml(item.sourceRef)}">确认当前${sourceLabel}来源</button>`
                : pendingReview
                    ? '<p class="muted">此来源需由受控连接器提供当前内容后完成复核。</p>'
                    : '';
            const evidenceLocation = item.messageId
                ? `会话：${item.sessionId || '-'}；消息：${item.messageId}`
                : `来源引用：${item.sourceRef || '-'}；复核：${item.reviewedAt || (pendingReview ? '待处理' : '未记录')}`;
            return `<article class="memory-source-message"><div><strong>${escapeHtml(actorLabel)}</strong><span>${escapeHtml(kindLabel)}${pendingReview ? ' · 待复核' : ' · 已复核'}</span></div><pre>${escapeHtml(evidenceLocation)}</pre>${reviewControl}</article>`;
        }).join('')}</div>` : ''}
        <section class="memory-source-link-section">
            <h4 class="memory-source-section-title">关联外部来源</h4>
            <div class="memory-source-link-grid">
                <form class="memory-source-link-form" data-memory-knowledge-source-form>
                    <label><span>已发布知识文档</span><input class="form-input" inputmode="numeric" name="documentId" placeholder="输入知识文档 ID" aria-label="知识文档 ID"></label>
                    <button class="btn-secondary" type="submit">关联</button>
                </form>
                <form class="memory-source-link-form" data-memory-workflow-source-form>
                    <label><span>已发布工作流</span><input class="form-input" inputmode="numeric" name="workflowId" placeholder="输入工作流 ID" aria-label="工作流 ID"></label>
                    <button class="btn-secondary" type="submit">关联</button>
                </form>
                <form class="memory-source-link-form" data-memory-skill-source-form>
                    <label><span>已发布技能</span><input class="form-input" name="skillId" placeholder="输入技能 ID" aria-label="技能 ID"></label>
                    <button class="btn-secondary" type="submit">关联</button>
                </form>
                <form class="memory-source-link-form memory-source-link-form--wide" data-memory-workspace-source-form>
                    <label><span>已授权代码工作区</span><input class="form-input" name="deviceId" placeholder="设备 ID（单设备可留空）" aria-label="代码工作区设备 ID"></label>
                    <label><span>受控工作树（可选）</span><input class="form-input" name="worktreeName" placeholder="主工作区可留空" aria-label="代码工作区工作树名称"></label>
                    <button class="btn-secondary" type="submit">关联</button>
                </form>
            </div>
        </section>
    `);
}

window.Pivot.legacy.openMemorySourceModal = async function(memoryId, options = {}) {
    window.Pivot?.getModule?.('settings.memoryUi')?.ensureMemoryModalsAttached?.();
    const modal = document.getElementById('memory-source-modal');
    const title = document.getElementById('memory-source-title');
    if (!modal) return;
    if (title) title.textContent = options.review === true ? '复核来源' : '来源';
    const body = document.getElementById('memory-source-body');
    if (body) PivotSafeHtml.setHtml(body, '<p class="muted">正在加载...</p>');
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    try {
        const data = await fetchMemorySource(memoryId);
        renderMemorySource(data, { memoryId });
        body?.querySelectorAll('[data-memory-source-review]').forEach(button => {
            button.addEventListener('click', async () => {
                if (!globalThis.confirm('已核对当前可追溯来源与该记忆是否一致。确认后将记录复核人和时间；其他待复核来源仍会保持隔离。')) return;
                button.disabled = true;
                try {
                    const result = button.dataset.sourceKind === 'knowledge_document'
                        ? await approveKnowledgeDocumentSourceReview(memoryId, button.dataset.sourceRef)
                        : button.dataset.sourceKind === 'agent_workflow'
                            ? await approveWorkflowSourceReview(memoryId, button.dataset.sourceRef)
                            : button.dataset.sourceKind === 'agent_skill'
                                ? await approveSkillSourceReview(memoryId, button.dataset.sourceRef)
                                : button.dataset.sourceKind === 'workspace'
                                    ? await approveWorkspaceSourceReview(memoryId, button.dataset.sourceRef)
                                : await approveMemorySourceReview(memoryId, button.dataset.sourceKind, button.dataset.sourceRef);
                    showToast(result.activated ? '来源复核完成，记忆已恢复活跃' : !result.reviewRemaining ? '来源已复核，保留原启停或待确认状态' : `该来源已复核，仍有 ${Number(result.reviewRemaining || 0)} 个来源待确认`);
                    await window.Pivot.legacy.openMemorySourceModal(memoryId, options);
                    await window.Pivot?.getModule?.('settings.memory')?.loadMemories?.();
                } catch (error) {
                    showToast(error.message || '来源复核确认失败', 'error');
                } finally {
                    button.disabled = false;
                }
            });
        });
        body?.querySelector('[data-memory-knowledge-source-form]')?.addEventListener('submit', async event => {
            event.preventDefault();
            const form = event.currentTarget;
            const documentId = Number.parseInt(new FormData(form).get('documentId'), 10);
            if (!Number.isSafeInteger(documentId) || documentId <= 0) return showToast('请输入有效的已发布知识文档 ID', 'warning');
            const button = form.querySelector('button[type="submit"]');
            if (button) button.disabled = true;
            try {
                await attachKnowledgeDocumentSource(memoryId, documentId);
                showToast('知识文档来源已关联；后续版本变化会自动隔离该记忆', 'success');
                await window.Pivot.legacy.openMemorySourceModal(memoryId, options);
                await window.Pivot?.getModule?.('settings.memory')?.loadMemories?.();
            } catch (error) {
                showToast(error.message || '关联知识文档来源失败', 'error');
            } finally {
                if (button) button.disabled = false;
            }
        });
        const linkPublishedSource = async (formSelector, fieldName, label, attach, validate) => {
            body?.querySelector(formSelector)?.addEventListener('submit', async event => {
                event.preventDefault();
                const form = event.currentTarget;
                const sourceId = String(new FormData(form).get(fieldName) || '').trim();
                if (!validate(sourceId)) return showToast(`请输入有效的已发布${label} ID`, 'warning');
                const button = form.querySelector('button[type="submit"]');
                if (button) button.disabled = true;
                try {
                    await attach(memoryId, sourceId);
                    showToast(`${label}来源已关联；后续版本变化会自动隔离该记忆`, 'success');
                    await window.Pivot.legacy.openMemorySourceModal(memoryId, options);
                    await window.Pivot?.getModule?.('settings.memory')?.loadMemories?.();
                } catch (error) {
                    showToast(error.message || `关联${label}来源失败`, 'error');
                } finally {
                    if (button) button.disabled = false;
                }
            });
        };
        linkPublishedSource('[data-memory-workflow-source-form]', 'workflowId', '工作流', attachWorkflowSource, value => /^\d+$/.test(value) && Number(value) > 0);
        linkPublishedSource('[data-memory-skill-source-form]', 'skillId', '技能', attachSkillSource, value => /^[A-Za-z0-9._-]{1,64}$/.test(value));
        body?.querySelector('[data-memory-workspace-source-form]')?.addEventListener('submit', async event => {
            event.preventDefault();
            const form = event.currentTarget;
            const fields = new FormData(form);
            const deviceId = String(fields.get('deviceId') || '').trim();
            const worktreeName = String(fields.get('worktreeName') || '').trim();
            if (deviceId && !/^[A-Za-z0-9._-]{1,64}$/.test(deviceId)) return showToast('设备 ID 格式无效', 'warning');
            if (worktreeName && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(worktreeName)) return showToast('受控工作树名称格式无效', 'warning');
            const button = form.querySelector('button[type="submit"]');
            if (button) button.disabled = true;
            try {
                await attachWorkspaceSource(memoryId, deviceId, worktreeName);
                showToast('代码工作区来源已关联；受控变更会通过可重试事件自动隔离该记忆', 'success');
                await window.Pivot.legacy.openMemorySourceModal(memoryId, options);
                await window.Pivot?.getModule?.('settings.memory')?.loadMemories?.();
            } catch (error) {
                showToast(error.message || '关联代码工作区来源失败', 'error');
            } finally {
                if (button) button.disabled = false;
            }
        });
    } catch (e) {
        if (body) PivotSafeHtml.setHtml(body, `<p class="muted">${escapeHtml(e.message || '记忆来源加载失败')}</p>`);
        showToast(e.message || '记忆来源加载失败', 'error');
    }
};

async function openMemoryUsageModal(memoryId) {
    window.Pivot?.getModule?.('settings.memoryUi')?.ensureMemoryModalsAttached?.();
    const modal = document.getElementById('memory-source-modal');
    const title = document.getElementById('memory-source-title');
    const body = document.getElementById('memory-source-body');
    if (!modal || !body) return;
    if (title) title.textContent = '使用记录';
    PivotSafeHtml.setHtml(body, '<p class="muted">正在加载使用说明...</p>');
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    try {
        const usage = await fetchMemoryUsage(memoryId);
        const events = Array.isArray(usage.events) ? usage.events : [];
        PivotSafeHtml.setHtml(body, `<div class="memory-source-meta"><strong>实际使用记录</strong><span>记忆 #${escapeHtml(String(usage.memoryId || memoryId))}</span></div>${events.length ? `<div class="memory-source-list">${events.map(event => `<article class="memory-source-message"><div><strong>${escapeHtml(event.eventType || 'injected')}</strong><span>${escapeHtml(event.createdAt || '')}</span></div><pre>${escapeHtml(`原因：${event.reason || '-'}\n会话：${event.sessionId || '-'}\n任务：${event.runId || '-'}\n排名：${event.rank || '-'}；分数：${event.score == null ? '-' : Number(event.score).toFixed(3)}`)}</pre></article>`).join('')}</div>` : '<p class="muted">这条记忆尚未被实际注入到可用上下文。</p>'}`);
    } catch (error) {
        PivotSafeHtml.setHtml(body, `<p class="muted">${escapeHtml(error.message || '记忆使用说明加载失败')}</p>`);
    }
};

window.Pivot.legacy.closeMemorySourceModal = function() {
    const modal = document.getElementById('memory-source-modal');
    modal?.classList.add('hidden');
    modal?.setAttribute('aria-hidden', 'true');
};

function renderMemoryMergeSuggestions(suggestions = []) {
    const body = document.getElementById('memory-merge-body');
    if (!body) return;
    if (!suggestions.length) {
        PivotSafeHtml.setHtml(body, '<div class="memory-merge-empty">暂无需要合并的相似记忆。</div>');
        return;
    }
    PivotSafeHtml.setHtml(body, suggestions.map(item => `
        <div class="memory-merge-row" data-memory-merge-row-target="${escapeHtml(String(item.primary?.id || ''))}" data-memory-merge-row-source="${escapeHtml(String(item.duplicate?.id || ''))}">
            <div class="memory-merge-copy">
                <div class="memory-merge-meta">
                    <span class="memory-merge-type">${escapeHtml(ENHANCED_MEMORY_TYPE_LABELS[item.primary?.type] || item.primary?.type || '记忆')}</span>
                    <strong class="memory-merge-score">相似度 ${Math.round(Number(item.score || 0) * 100)}%</strong>
                </div>
                <p class="memory-merge-item"><em class="memory-merge-role is-keep">保留 #${escapeHtml(String(item.primary?.id || ''))}</em>${escapeHtml(item.primary?.content || '')}</p>
                <p class="memory-merge-item"><em class="memory-merge-role is-merge">并入 #${escapeHtml(String(item.duplicate?.id || ''))}</em>${escapeHtml(item.duplicate?.content || '')}</p>
            </div>
            <div class="memory-merge-action">
                <button type="button" class="btn-primary" data-memory-merge-target="${escapeHtml(String(item.primary?.id || ''))}" data-memory-merge-source="${escapeHtml(String(item.duplicate?.id || ''))}">合并此组</button>
            </div>
        </div>
    `).join(''));
}

function closeMemoryMergeModal() {
    const modal = document.getElementById('memory-merge-modal');
    modal?.classList.add('hidden');
    modal?.setAttribute('aria-hidden', 'true');
}

async function openMemoryMergeSuggestionsModal() {
    window.Pivot?.getModule?.('settings.memoryUi')?.ensureMemoryModalsAttached?.();
    const button = document.getElementById('memory-merge-suggestions-btn');
    const modal = document.getElementById('memory-merge-modal');
    const body = document.getElementById('memory-merge-body');
    if (!modal || !body) throw new Error('合并建议窗口加载异常，请刷新后重试。');
    if (button) button.disabled = true;
    PivotSafeHtml.setHtml(body, '<p class="muted">正在检查相似记忆...</p>');
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    try {
        renderMemoryMergeSuggestions(await fetchMemoryMergeSuggestions());
    } catch (e) {
        PivotSafeHtml.setHtml(body, `<p class="muted">${escapeHtml(e.message || '合并建议加载失败')}</p>`);
        showToast(e.message || '合并建议加载失败', 'error');
    } finally {
        if (button) button.disabled = false;
    }
}

window.Pivot.legacy.loadMemoryMergeSuggestions = openMemoryMergeSuggestionsModal;

function memoryQueryParams(page = pageState.memories || 1) {
    const params = new URLSearchParams();
    const limit = Number(pageState.memoriesLimit || 20);
    const currentPage = Math.max(1, Number.parseInt(page, 10) || 1);
    params.set('status', document.getElementById('memory-status-filter')?.value || 'active');
    params.set('limit', String(limit));
    params.set('offset', String((currentPage - 1) * limit));
    const type = document.getElementById('memory-type-filter')?.value || '';
    const search = document.getElementById('memory-search-input')?.value?.trim?.() || '';
    if (type) params.set('type', type);
    if (search) params.set('search', search);
    return params;
}

function selectedMemoryIds() {
    return Array.from(document.querySelectorAll('[data-memory-select]:checked'))
        .map(input => Number(input.value))
        .filter(Number.isSafeInteger);
}

function renderMemoryQualityPanel(summary = {}) {
    const panel = document.getElementById('memory-quality-panel');
    if (!panel) return;
    const quality = summary.quality || {};
    const jobs = quality.jobSummary || {};
    const outcomes = quality.outcomeMetrics || {};
    const readiness = quality.outcomeReadiness || {};
    const statusLabel = quality.status === 'healthy' ? '健康' : quality.status === 'attention' ? '需关注' : '待复核';
    const rate = value => value === null || value === undefined ? '暂无样本' : `${(Number(value || 0) * 100).toFixed(1)}%`;
    const items = [
        ['质量状态', statusLabel],
        ['重复建议', Number(quality.duplicateSuggestions || 0)],
        ['低置信', Number(quality.lowConfidence || 0)],
        ['过期', Number(quality.expired || 0)],
        ['任务积压', Number(jobs.queued || 0) + Number(jobs.running || 0)],
        ['失败任务', Number(jobs.failed || 0)],
        ['记忆有用率', rate(outcomes.helpfulRate)],
        ['记忆冲突率', rate(outcomes.conflictRate)],
        ['过期命中率', rate(outcomes.expiredHitRate)],
        ['撤销残留率', rate(outcomes.revokedResidualRate)],
        ['完整达标周期', `${Number(readiness.qualifyingPeriods || 0)}/${Number(readiness.requiredCompletedPeriods || 2)}`]
    ];
    PivotSafeHtml.setHtml(panel, items.map(([label, value]) => `
        <div class="memory-quality-card">
            <span>${escapeHtml(label)}</span>
            <strong>${escapeHtml(String(value))}</strong>
        </div>
    `).join(''));
}

function renderMemoryJobsPanel(jobsData = {}) {
    const panel = document.getElementById('memory-jobs-panel');
    if (!panel) return;
    const summary = jobsData.summary || {};
    const running = Number(summary.running || 0);
    const queued = Number(summary.queued || 0);
    const failed = Number(summary.failed || 0);
    PivotSafeHtml.setHtml(panel, `
        <div class="memory-jobs-line">
            <span>抽取任务</span>
            <strong>${queued} 排队 / ${running} 执行 / ${failed} 失败</strong>
            <button id="memory-jobs-retry-btn" class="btn-secondary" type="button">重试失败</button>
            <button id="memory-jobs-cleanup-btn" class="btn-secondary" type="button">清理旧任务</button>
        </div>
    `);
}

function renderProductMemoryRows(memories = []) {
    const body = document.getElementById('memory-list-body');
    if (!body) return;
    const colspan = 9;
    if (!memories.length) {
        PivotSafeHtml.setHtml(body, `<tr><td colspan="${colspan}" class="text-center muted">暂无长期记忆</td></tr>`);
        return;
    }
    const page = Math.max(1, Number.parseInt(pageState?.memories, 10) || 1);
    const limit = Math.max(1, Number.parseInt(pageState?.memoriesLimit || 20, 10));
    const startIndex = (page - 1) * limit;
    PivotSafeHtml.setHtml(body, memories.map((memory, index) => `
        <tr>
            <td><input type="checkbox" data-memory-select value="${memory.id}"></td>
            <td class="text-center memory-index-cell">${startIndex + index + 1}</td>
            <td><span class="memory-type-badge">${escapeHtml(ENHANCED_MEMORY_TYPE_LABELS[memory.type] || memory.type || '记忆')}</span></td>
            <td class="memory-content-cell" data-full-content="${escapeHtml(memory.content || '')}">${escapeHtml(memory.content || '')}</td>
            <td>${Number(memory.salience || 0).toFixed(2)}</td>
            <td>${Number(memory.confidence || 0).toFixed(2)}</td>
            <td>${escapeHtml(formatMemoryStatusLabel(memory.status))}</td>
            <td>${escapeHtml(memory.lastUsedAt || memory.updatedAt || '-')}</td>
            <td class="text-center memory-action-cell">
                <div class="memory-action-buttons">
                    <button class="btn-secondary memory-source-btn" data-memory-action="source" data-memory-id="${memory.id}" ${(memory.sourceMessageIds?.length || memory.hasSourceEvidence || memory.status === 'review_required') ? '' : 'disabled'}>来源</button>
                    <button class="btn-secondary" data-memory-action="usage" data-memory-id="${memory.id}">使用记录</button>
                    <button class="btn-secondary" data-memory-action="edit" data-memory-id="${memory.id}">编辑</button>
                    ${memory.status === 'deleted' || memory.revocationReason === 'superseded'
                        ? '<button class="btn-secondary" disabled>历史记录</button>'
                        : memory.status === 'active'
                        ? `<button class="btn-secondary" data-memory-action="disable" data-memory-id="${memory.id}">禁用</button>`
                        : memory.status === 'pending'
                            ? `<button class="btn-primary" data-memory-action="restore" data-memory-id="${memory.id}">确认</button>`
                        : memory.status === 'review_required'
                            ? `<button class="btn-primary" data-memory-action="review" data-memory-id="${memory.id}">复核来源</button>`
                        : String(memory.revocationReason || '').startsWith('source_missing:')
                            ? '<button class="btn-secondary" disabled title="全部来源已失效，请以新来源重新创建">来源已失效</button>'
                        : `<button class="btn-secondary" data-memory-action="restore" data-memory-id="${memory.id}">恢复</button>`}
                    <button class="btn-danger" data-memory-action="delete" data-memory-id="${memory.id}">删除</button>
                </div>
            </td>
        </tr>
    `).join(''));
    window.Pivot?.getModule?.('settings.memoryUi')?.initMemoryContentTooltips?.();
}

async function fetchMemoryQuality() {
    const res = await apiFetch(`${API_BASE}/memories/quality`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆质量摘要加载失败');
    return data.summary || {};
}

async function fetchMemoryJobs() {
    const res = await apiFetch(`${API_BASE}/memories/jobs?limit=20`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆任务加载失败');
    return data;
}

async function bulkUpdateMemoryStatus(ids, status) {
    const res = await apiFetch(`${API_BASE}/memories/status/bulk`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, status })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '批量更新失败');
    return data;
}

async function retryMemoryJobs() {
    const res = await apiFetch(`${API_BASE}/memories/jobs/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '任务重试失败');
    return data;
}

async function cleanupMemoryJobs() {
    const res = await apiFetch(`${API_BASE}/memories/jobs/cleanup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retentionDays: 30 }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '任务清理失败');
    return data;
}

function parseMemoryEvaluationIds(value) {
    return [...new Set(String(value || '').split(',')
        .map(item => Number.parseInt(item.trim(), 10))
        .filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, 100);
}

async function fetchMemoryEvaluationRuns() {
    const res = await apiFetch(`${API_BASE}/memories/evaluations/runs?limit=8`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆评测记录加载失败');
    return Array.isArray(data.runs) ? data.runs : [];
}

async function fetchMemoryEvaluationCases() {
    const res = await apiFetch(`${API_BASE}/memories/evaluations/cases?limit=100`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆评测用例加载失败');
    return Array.isArray(data.cases) ? data.cases : [];
}

function renderMemoryEvaluation(runs = []) {
    const summary = document.getElementById('memory-evaluation-summary');
    const list = document.getElementById('memory-evaluation-runs');
    const latest = runs[0]?.summary || null;
    if (summary) {
        if (!latest) {
            PivotSafeHtml.setHtml(summary, '<div class="memory-eval-empty-hint">暂无最新运行指标。点击右上角「运行评测」后即可在此查看召回与准确度分析。</div>');
        } else {
            const passRateNum = Number(latest.passRate || 0);
            const recallNum = Number(latest.recallAt8 || 0);
            const forbiddenNum = Number(latest.forbiddenHitRate || 0);
            const irrelevantNum = Number(latest.irrelevantRate || 0);
            const metrics = [
                ['评测用例', Number(latest.cases || 0), 'normal'],
                ['执行失败', Number(latest.errors || 0), latest.errors ? 'danger' : 'normal'],
                ['用例通过率', latest.passRate == null ? '-' : `${Math.round(passRateNum * 100)}%`, passRateNum >= 0.8 ? 'good' : 'warn'],
                ['Recall@8', latest.recallAt8 == null ? '-' : `${Math.round(recallNum * 100)}%`, recallNum >= 0.8 ? 'good' : 'warn'],
                ['无关注入率', latest.irrelevantRate == null ? '-' : `${Math.round(irrelevantNum * 100)}%`, irrelevantNum <= 0.1 ? 'good' : 'warn'],
                ['禁止命中率', latest.forbiddenHitRate == null ? '-' : `${Math.round(forbiddenNum * 100)}%`, forbiddenNum === 0 ? 'good' : 'danger']
            ];
            PivotSafeHtml.setHtml(summary, metrics.map(([label, value, tone]) => `
                <div class="memory-eval-metric-card ${tone}">
                    <span class="metric-label">${escapeHtml(label)}</span>
                    <strong class="metric-value">${escapeHtml(String(value))}</strong>
                </div>
            `).join(''));
        }
    }
    if (list) {
        PivotSafeHtml.setHtml(list, runs.length
            ? `<span class="memory-eval-runs-title">历次运行：</span>` + runs.map(run => `
                <span class="memory-evaluation-run" title="创建时间: ${escapeHtml(run.createdAt || '')} | 耗时: ${escapeHtml(String(run.durationMs || '-'))}ms">
                    <span class="run-badge">#${escapeHtml(String(run.id))}</span>
                    <span class="run-time">${escapeHtml(run.createdAt ? run.createdAt.slice(5, 16) : '')}</span>
                    <span class="run-score">${escapeHtml(String(run.summary?.passed || 0))}/${escapeHtml(String(run.summary?.evaluated ?? run.summary?.cases ?? 0))} 通过</span>
                </span>
            `).join('')
            : '<span class="memory-eval-runs-empty">暂无历史运行记录。创建用例后即可运行当前账号的记忆检索评测。</span>');
    }
}

function renderMemoryEvaluationCases(cases = []) {
    const container = document.getElementById('memory-evaluation-cases');
    if (!container) return;
    if (!cases.length) {
        PivotSafeHtml.setHtml(container, `
            <div class="memory-eval-empty-card">
                <div class="empty-icon">
                    <svg class="empty-svg" viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect><line x1="9" y1="12" x2="15" y2="12"></line><line x1="9" y1="16" x2="13" y2="16"></line></svg>
                </div>
                <strong class="empty-title">暂无评测用例</strong>
                <span class="empty-desc">在上方表单中配置测试问题、期望召回的记忆 ID 与禁止命中的记忆 ID，建立当前账号的检索质量回归基线。</span>
            </div>
        `);
        return;
    }
    PivotSafeHtml.setHtml(container, cases.map(item => `
        <article class="memory-evaluation-case">
            <div class="case-main">
                <div class="case-header-row">
                    <strong class="case-name">${escapeHtml(item.name || '')}</strong>
                    <div class="case-tags">
                        ${item.expectsNoMemory ? '<span class="case-tag tag-expected">不应召回</span>' : ''}
                        ${item.scope?.sessionId ? `<span class="case-tag">会话 ${escapeHtml(item.scope.sessionId)}</span>` : ''}
                        ${item.scope?.projectId ? `<span class="case-tag">项目 ${escapeHtml(item.scope.projectId)}</span>` : ''}
                        ${item.expectedMemoryIds && item.expectedMemoryIds.length ? `<span class="case-tag tag-expected">期望: ${escapeHtml(item.expectedMemoryIds.join(', '))}</span>` : ''}
                        ${item.forbiddenMemoryIds && item.forbiddenMemoryIds.length ? `<span class="case-tag tag-forbidden">禁止: ${escapeHtml(item.forbiddenMemoryIds.join(', '))}</span>` : ''}
                    </div>
                </div>
                <div class="case-query-wrap">
                    <span class="query-prefix">问题：</span>
                    <span class="case-query">${escapeHtml(item.query || '')}</span>
                </div>
            </div>
            <div class="memory-evaluation-case-actions">
                <button class="btn-secondary case-btn" type="button" data-memory-evaluation-action="edit" data-memory-evaluation-id="${Number(item.id)}">编辑</button>
                <button class="btn-danger case-btn" type="button" data-memory-evaluation-action="delete" data-memory-evaluation-id="${Number(item.id)}">删除</button>
            </div>
        </article>
    `).join(''));
}

let currentMemoryEvaluationCases = [];

function getMemoryEvaluationCase(id) {
    return currentMemoryEvaluationCases.find(item => String(item.id) === String(id)) || null;
}

async function loadMemoryEvaluations() {
    try {
        const [runs, cases] = await Promise.all([fetchMemoryEvaluationRuns(), fetchMemoryEvaluationCases()]);
        currentMemoryEvaluationCases = cases;
        renderMemoryEvaluation(runs);
        renderMemoryEvaluationCases(cases);
    } catch (error) {
        showToast(error.message || '记忆评测记录加载失败', 'error');
    }
}

async function createMemoryEvaluationCase(payload) {
    const res = await apiFetch(`${API_BASE}/memories/evaluations/cases`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆评测用例创建失败');
    return data.case;
}

async function updateMemoryEvaluationCase(id, payload) {
    const res = await apiFetch(`${API_BASE}/memories/evaluations/cases/${encodeURIComponent(String(id))}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆评测用例更新失败');
    return data.case;
}

async function deleteMemoryEvaluationCase(id) {
    const res = await apiFetch(`${API_BASE}/memories/evaluations/cases/${encodeURIComponent(String(id))}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆评测用例删除失败');
    return data;
}

function fillMemoryEvaluationForm(item) {
    const form = document.getElementById('memory-evaluation-case-form');
    if (!form || !item) return;
    document.getElementById('memory-evaluation-id').value = item.id || '';
    document.getElementById('memory-evaluation-name').value = item.name || '';
    document.getElementById('memory-evaluation-query').value = item.query || '';
    document.getElementById('memory-evaluation-empty').checked = item.expectsNoMemory === true;
    document.getElementById('memory-evaluation-session').value = item.scope?.sessionId || '';
    document.getElementById('memory-evaluation-project').value = item.scope?.projectId || '';
    document.getElementById('memory-evaluation-expected').value = (item.expectedMemoryIds || []).join(',');
    document.getElementById('memory-evaluation-forbidden').value = (item.forbiddenMemoryIds || []).join(',');
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.textContent = '更新用例';
    const resetBtn = document.getElementById('memory-evaluation-reset-btn');
    if (resetBtn) resetBtn.hidden = false;
}

function resetMemoryEvaluationForm() {
    const form = document.getElementById('memory-evaluation-case-form');
    form?.reset();
    const id = document.getElementById('memory-evaluation-id');
    if (id) id.value = '';
    const submit = form?.querySelector('button[type="submit"]');
    if (submit) submit.textContent = '添加用例';
    const resetBtn = document.getElementById('memory-evaluation-reset-btn');
    if (resetBtn) resetBtn.hidden = true;
}

async function runMemoryEvaluation() {
    const res = await apiFetch(`${API_BASE}/memories/evaluations/run`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '记忆评测运行失败');
    return data;
}

function openMemoryEvaluationsModal() {
    window.Pivot?.getModule?.('settings.memoryUi')?.ensureMemoryModalsAttached?.();
    const modal = document.getElementById('memory-evaluations-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    loadMemoryEvaluations();
}

function closeMemoryEvaluationsModal() {
    const modal = document.getElementById('memory-evaluations-modal');
    modal?.classList.add('hidden');
    modal?.setAttribute('aria-hidden', 'true');
    resetMemoryEvaluationForm();
}

async function archiveExpiredMemories() {
    const res = await apiFetch(`${API_BASE}/memories/maintenance/archive-expired`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'disabled' }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '过期记忆归档失败');
    return data;
}

function renderMemoryPagination(tab, total, currentPage) {
    const container = document.getElementById(`pagination-${tab}`);
    if (!container) return;
    const renderWorkspacePagination = window.Pivot?.moduleApi?.('chat.ui', {})?.renderWorkspacePagination;
    renderWorkspacePagination?.(container, {
        total,
        limit: pageState.memoriesLimit || 20,
        page: currentPage,
        onPageChange: targetPage => window.Pivot.legacy.loadMemories?.(targetPage)
    });
}

let memoryListRequest = 0;

window.Pivot.legacy.loadMemories = async function(page = pageState.memories || 1) {
    const toggle = document.getElementById('long-term-memory-toggle');
    const requestedPage = Math.max(1, Number.parseInt(page, 10) || 1);
    pageState.memories = requestedPage;
    const request = ++memoryListRequest;
    const owner = typeof currentUser === 'undefined' ? null : currentUser;
    const key = memoryQueryParams(requestedPage).toString();
    const current = () => request === memoryListRequest
        && owner === (typeof currentUser === 'undefined' ? null : currentUser)
        && key === memoryQueryParams(requestedPage).toString();
    try {
        const [memoriesRes, qualitySummary, jobsData, evaluationRuns, evaluationCases] = await Promise.all([
            apiFetch(`${API_BASE}/memories?${key}`),
            fetchMemoryQuality().catch(() => ({})),
            fetchMemoryJobs().catch(() => ({})),
            fetchMemoryEvaluationRuns().catch(() => []),
            fetchMemoryEvaluationCases().catch(() => [])
        ]);
        const data = await memoriesRes.json();
        if (!current()) return;
        if (!memoriesRes.ok) throw new Error(data.error || '长期记忆加载失败');
        if (toggle) toggle.checked = data.enabled !== false;
        const total = Number(data.total || 0);
        const totalPages = Math.max(1, Math.ceil(total / Number(pageState.memoriesLimit || 20)));
        if (total > 0 && requestedPage > totalPages) {
            await window.Pivot.legacy.loadMemories(totalPages);
            return;
        }
        currentLongTermMemories = Array.isArray(data.memories) ? data.memories : [];
        renderEnhancedMemorySummary(data.summary);
        renderProductMemoryRows(currentLongTermMemories);
        renderMemoryPagination('memories', total, requestedPage);
        renderMemoryQualityPanel(qualitySummary);
        renderMemoryJobsPanel(jobsData);
        renderMemoryEvaluation(evaluationRuns);
        currentMemoryEvaluationCases = evaluationCases;
        renderMemoryEvaluationCases(evaluationCases);
    } catch (e) {
        if (!current()) return;
        renderMemoryPagination('memories', 0, 1);
        showToast(e.message || '长期记忆加载失败', 'error');
    }
};

window.Pivot.legacy.exportMemories = async function() {
    try {
        const base = memoryQueryParams();
        base.set('status', document.getElementById('memory-status-filter')?.value || 'all');
        base.set('pageSize', '500');
        base.set('maxRecords', '100000');
        base.set('snapshot', 'true');
        base.delete('limit');
        base.delete('offset');
        const res = await apiFetch(`${API_BASE}/memories/export?${base.toString()}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '长期记忆一致性导出失败');
        const exportMeta = data.export || {};
        const memories = Array.isArray(exportMeta.memories) ? exportMeta.memories : [];
        if (exportMeta.consistency !== 'repeatable_read_snapshot' || exportMeta.complete !== true
            || !Number.isSafeInteger(exportMeta.total) || exportMeta.total !== memories.length) {
            throw new Error('长期记忆一致性快照无效，请重试');
        }
        const exportData = { ...exportMeta, memories, complete: true, exportedCount: memories.length };
        const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `pivot-memories-${Date.now()}.json`;
        link.click();
        URL.revokeObjectURL(url);
        showToast(`长期记忆已导出 ${memories.length} 条（一致性快照）`);
    } catch (e) {
        showToast(e.message || '长期记忆导出失败', 'error');
    }
};


window.Pivot?.exposeModule?.('settings.memory', {
    archiveExpiredMemories,
    bulkUpdateMemoryStatus,
    cleanupMemoryJobs,
    deleteMemory,
    getCurrentMemory,
    mergeMemoryPair,
    openMemoryMergeSuggestionsModal,
    closeMemoryMergeModal,
    openMemoryEditModal: (...args) => window.Pivot.legacy?.openMemoryEditModal?.(...args),
    closeMemoryEditModal: (...args) => window.Pivot.legacy?.closeMemoryEditModal?.(...args),
    openMemorySourceModal: (...args) => window.Pivot.legacy?.openMemorySourceModal?.(...args),
    closeMemorySourceModal: (...args) => window.Pivot.legacy?.closeMemorySourceModal?.(...args),
    exportMemories: (...args) => window.Pivot.legacy?.exportMemories?.(...args),
    loadMemories: (...args) => window.Pivot.legacy?.loadMemories?.(...args),
    openMemoryUsageModal,
    parseMemoryEvaluationIds,
    getMemoryEvaluationCase,
    fillMemoryEvaluationForm,
    resetMemoryEvaluationForm,
    createMemoryEvaluationCase,
    updateMemoryEvaluationCase,
    deleteMemoryEvaluationCase,
    retryMemoryJobs,
    saveMemory,
    selectedMemoryIds,
    updateMemoryStatus,
    runMemoryEvaluation,
    loadMemoryEvaluations,
    openMemoryEvaluationsModal,
    closeMemoryEvaluationsModal,
    updateLongTermMemoryEnabled: window.Pivot.legacy.updateLongTermMemoryEnabled
});
