/* 资料版本、版本差异和审核弹窗。 */
(() => {
    function createVersionPanel({ fetchKnowledge, escapeHtml, escapeAttr, accountKey, documentStatusLabel, lifecycleStatusClass, formatKnowledgeTime, loadDocuments, isActive }) {
        let versionView = null;
        let versionRequest = null;
        let versionDiffRequest = null;

        function isVersionViewCurrent(view) {
            return Boolean(view && versionView === view && accountKey() === view.account && isActive());
        }

        function closeVersionModal() {
            versionView = null;
            versionRequest?.abort();
            versionDiffRequest?.abort();
            window.Pivot.legacy.setKnowledgeModalVisibility?.(document.getElementById('knowledge-product-version-modal'), false);
        }

        async function showDocumentVersions(documentId, view = { documentId, account: accountKey() }) {
            versionView = view;
            versionRequest?.abort();
            versionDiffRequest?.abort();
            const controller = new AbortController();
            versionRequest = controller;
            const isCurrent = () => isVersionViewCurrent(view) && versionRequest === controller && !controller.signal.aborted;
            let data;
            try {
                data = await fetchKnowledge(`/knowledge/documents/${encodeURIComponent(documentId)}/versions`, { signal: controller.signal });
            } catch (error) {
                if (isCurrent()) throw error;
                return;
            }
            if (!isCurrent()) return;
            const modal = ensureVersionModal();
            const title = modal.querySelector('#knowledge-version-modal-title');
            const body = modal.querySelector('#knowledge-version-modal-body');
            const scrollTop = !modal.classList.contains('hidden') && modal.dataset.documentId === String(documentId) ? body.scrollTop : 0;
            modal.dataset.documentId = String(documentId);
            const versions = data.versions || [];
            if (title) title.textContent = data.document?.title || '文档版本';
            modal.querySelector('#knowledge-version-count').textContent = `共 ${versions.length} 个版本`;
            PivotSafeHtml.setHtml(body, versions.length ? `
                <ul class="knowledge-version-list">${versions.map((version, index) => {
                    const previous = versions[index + 1];
                    const current = data.document?.current_version_id != null && String(data.document.current_version_id) === String(version.id);
                    const reviewStatus = String(version.latest_review_status || '').toLowerCase();
                    const canPublish = version.status === 'draft' && reviewStatus === 'approved';
                    const reviewBadge = reviewStatus === 'approved' && version.status === 'draft'
                        ? '<span class="status-badge is-published">审核已通过</span>'
                        : reviewStatus === 'rejected' && version.status === 'draft'
                            ? '<span class="status-badge is-expired">审核已退回</span>'
                            : '';
                    const versionName = `v${Number(version.version_no || 0)}`;
                    const actionAttrs = `data-knowledge-version-id="${escapeAttr(version.id)}" data-knowledge-document-id="${escapeAttr(documentId)}"`;
                    return `<li class="knowledge-version-row${current ? ' is-current' : ''}">
                        <div class="knowledge-version-info">
                            <div class="knowledge-version-identity"><strong>${versionName}</strong><span class="status-badge ${lifecycleStatusClass(version.status)}">${escapeHtml(documentStatusLabel(version.status))}</span>${reviewBadge}${current ? '<span class="knowledge-version-current">当前检索版本</span>' : ''}</div>
                            <span class="knowledge-version-time">${escapeHtml(formatKnowledgeTime(version.updated_at || version.created_at))}</span>
                            ${version.change_summary?.trim() ? `<p>${escapeHtml(version.change_summary)}</p>` : ''}
                        </div>
                        <div class="workspace-toolbar">
                            ${version.status === 'draft' && reviewStatus !== 'approved' ? `<button type="button" class="btn-secondary" data-knowledge-version-action="submit" ${actionAttrs}>提交审核</button>` : ''}
                            ${version.status === 'review' ? `<button type="button" class="btn-secondary" data-knowledge-version-action="approve" ${actionAttrs}>通过审核</button><button type="button" class="btn-secondary btn-danger-outline" data-knowledge-version-action="reject" ${actionAttrs}>退回草稿</button>` : ''}
                            ${canPublish ? `<button type="button" class="btn-primary" data-knowledge-version-action="publish" ${actionAttrs}>发布</button>` : ''}
                            ${previous ? `<button type="button" class="btn-secondary" data-knowledge-version-diff data-knowledge-document-id="${escapeAttr(documentId)}" data-knowledge-from-version-id="${escapeAttr(previous.id)}" data-knowledge-to-version-id="${escapeAttr(version.id)}" aria-label="查看 v${Number(previous.version_no || 0)} 与 ${versionName} 的差异">与 v${Number(previous.version_no || 0)} 对比</button>` : ''}
                        </div>
                    </li>`;
                }).join('')}</ul>` : '<div class="knowledge-product-empty">暂无版本</div>');
            window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#knowledge-version-modal-close' });
            body.scrollTop = scrollTop;
        }

        function ensureVersionModal() {
            let modal = document.getElementById('knowledge-product-version-modal');
            if (modal) return modal;
            modal = document.createElement('div');
            modal.id = 'knowledge-product-version-modal';
            modal.className = 'modal-overlay hidden';
            modal.dataset.knowledgeModal = '1';
            modal.setAttribute('aria-hidden', 'true');
            PivotSafeHtml.setHtml(modal, `
                <div class="modal workspace-modal knowledge-version-modal" role="dialog" aria-modal="true" aria-labelledby="knowledge-version-modal-title" aria-describedby="knowledge-version-description">
                    <header class="workspace-modal-header"><h3 id="knowledge-version-modal-title">文档版本</h3><button type="button" id="knowledge-version-modal-close" class="btn-secondary btn-danger-outline workspace-modal-close" data-knowledge-modal-close>关闭</button></header>
                    <div class="knowledge-version-overview">
                        <h4>版本管理</h4><span id="knowledge-version-count"></span>
                        <p id="knowledge-version-description" class="modal-instructions">草稿需先提交审核并通过审核，通过后方可发布。发布后，新版本用于正式检索。</p>
                    </div>
                    <div id="knowledge-version-modal-body" class="workspace-modal-body" role="region" aria-label="版本历史" tabindex="0"></div>
                </div>`);
            document.body.appendChild(modal);
            modal.addEventListener('click', event => {
                if (event.target === modal || event.target.closest('#knowledge-version-modal-close')) closeVersionModal();
            });
            return modal;
        }

        async function showVersionDiff(button) {
            const view = versionView;
            if (!isVersionViewCurrent(view) || view.documentId !== button.dataset.knowledgeDocumentId) return;
            versionDiffRequest?.abort();
            const controller = new AbortController();
            versionDiffRequest = controller;
            const isCurrent = () => isVersionViewCurrent(view) && versionDiffRequest === controller && !controller.signal.aborted;
            let data;
            try {
                data = await fetchKnowledge(`/knowledge/documents/${encodeURIComponent(view.documentId)}/diff?fromVersionId=${encodeURIComponent(button.dataset.knowledgeFromVersionId)}&toVersionId=${encodeURIComponent(button.dataset.knowledgeToVersionId)}`, { signal: controller.signal });
            } catch (error) {
                if (isCurrent()) throw error;
                return;
            }
            if (!isCurrent()) return;
            const diff = data.diff || {};
            const copy = (diff.changes || []).map(item => `${item.type === 'added' ? '+' : '-'} ${item.line}: ${item.text}`).join('\n') || '两个版本内容相同';
            await window.Pivot.legacy.showAlert?.(`版本差异（${Number(diff.changed || 0)} 处）`, `${copy}${diff.truncated ? '\n…仅展示前 400 处差异' : ''}`);
        }

        async function performVersionAction(button) {
            const versionId = button.dataset.knowledgeVersionId;
            const documentId = button.dataset.knowledgeDocumentId;
            const action = button.dataset.knowledgeVersionAction;
            const view = versionView;
            if (!versionId || !action || button.disabled || !isVersionViewCurrent(view) || view.documentId !== documentId) return;
            button.disabled = true;
            try {
                if (action === 'submit') {
                    const reviewerUserId = await window.Pivot.legacy.showInputPrompt?.({ title: '提交审核', message: '输入审核人用户 ID（严格所有者隔离下仅可选择文档所有者或系统管理员）', placeholder: '输入所有者或系统管理员账号 ID' });
                    if (reviewerUserId === null || !String(reviewerUserId).trim() || !isVersionViewCurrent(view)) return;
                    await fetchKnowledge(`/knowledge/versions/${encodeURIComponent(versionId)}/submit-review`, {
                        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewerUserId: Number(reviewerUserId) })
                    });
                } else if (action === 'publish') {
                    await fetchKnowledge(`/knowledge/versions/${encodeURIComponent(versionId)}/publish`, { method: 'POST' });
                } else {
                    await fetchKnowledge(`/knowledge/versions/${encodeURIComponent(versionId)}/review`, {
                        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approved: action === 'approve' })
                    });
                }
                if (!isVersionViewCurrent(view)) return;
                const published = action === 'publish';
                if (action !== 'submit') showToast(published ? '版本已发布。' : '版本状态已更新。');
                await Promise.all([showDocumentVersions(documentId, view), loadDocuments()]);
            } catch (error) {
                if (isVersionViewCurrent(view)) throw error;
            } finally {
                if (button.isConnected) button.disabled = false;
            }
        }

        return { show: showDocumentVersions, showDiff: showVersionDiff, performAction: performVersionAction, close: closeVersionModal };
    }

    window.Pivot.exposeModule('knowledge.versions', { createVersionPanel });
})();
