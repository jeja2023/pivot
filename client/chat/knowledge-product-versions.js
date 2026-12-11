/* 资料版本、版本差异和审核弹窗。 */
(() => {
    function createVersionPanel({ fetchKnowledge, escapeHtml, accountKey, documentStatusLabel, loadDocuments, isActive }) {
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
            if (title) title.textContent = data.document?.title || '文档版本';
            if (body) PivotSafeHtml.setHtml(body, (data.versions || []).map((version, index, all) => `
                <article class="knowledge-product-row">
                    <div><strong>v${Number(version.version_no || 0)} · ${escapeHtml(documentStatusLabel(version.status))}</strong><span>${escapeHtml(version.change_summary || '无变更说明')} · ${escapeHtml(version.updated_at || '')}</span></div>
                    <div class="knowledge-product-row-actions">
                        ${version.status === 'draft' ? `<button type="button" class="btn-secondary" data-knowledge-version-action="submit" data-knowledge-version-id="${version.id}" data-knowledge-document-id="${documentId}">提交审核</button>` : ''}
                        ${version.status === 'review' ? `<button type="button" class="btn-secondary" data-knowledge-version-action="approve" data-knowledge-version-id="${version.id}" data-knowledge-document-id="${documentId}">通过审核</button><button type="button" class="btn-danger-outline" data-knowledge-version-action="reject" data-knowledge-version-id="${version.id}" data-knowledge-document-id="${documentId}">退回草稿</button>` : ''}
                        ${['draft', 'review'].includes(version.status) ? `<button type="button" class="btn-primary" data-knowledge-version-action="publish" data-knowledge-version-id="${version.id}" data-knowledge-document-id="${documentId}">发布</button>` : ''}
                        ${all[index + 1] ? `<button type="button" class="btn-secondary" data-knowledge-version-diff data-knowledge-document-id="${documentId}" data-knowledge-from-version-id="${all[index + 1].id}" data-knowledge-to-version-id="${version.id}">差异</button>` : ''}
                    </div>
                </article>`).join('') || '<div class="knowledge-product-empty">暂无版本</div>');
            window.Pivot.legacy.setKnowledgeModalVisibility?.(modal, true, { focusSelector: '#knowledge-version-modal-close' });
        }

        function ensureVersionModal() {
            let modal = document.getElementById('knowledge-product-version-modal');
            if (modal) return modal;
            modal = document.createElement('div');
            modal.id = 'knowledge-product-version-modal';
            modal.className = 'modal-overlay hidden rag-detail-modal-overlay knowledge-product-version-modal-overlay';
            modal.style.zIndex = '6200';
            modal.dataset.knowledgeModal = '1';
            modal.setAttribute('aria-hidden', 'true');
            PivotSafeHtml.setHtml(modal, `
                <div class="modal rag-detail-modal knowledge-version-modal" role="dialog" aria-modal="true" aria-labelledby="knowledge-version-modal-title">
                    <div class="rag-detail-header"><div><h3 id="knowledge-version-modal-title">文档版本</h3><p class="model-modal-desc">草稿需审核或由所有者直接发布；发布会原子切换正式检索版本。</p></div><button type="button" id="knowledge-version-modal-close" class="btn-danger-outline" data-knowledge-modal-close>关闭</button></div>
                    <div id="knowledge-version-modal-body" class="knowledge-product-list"></div>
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
