(function () {
    'use strict';
    const byId = id => document.getElementById(id);
    const statuses = {
        draft: { label: '草稿', hint: '当前文稿可继续编辑。保存时系统重新检查内容。' },
        needs_attention: { label: '需处理', hint: '上次保存时发现阻断问题。打开文稿运行质量检查，修复并保存后可恢复为草稿。' },
        ready: { label: '已完成', hint: '此文稿已被标记为完成。再次编辑保存会重新评估状态。' },
        archived: { label: '已归档', hint: '此文稿已被标记为归档。' }
    };
    function setupStatusFilter(selected) {
        const filter = byId('presentation-library-status');
        if (!filter) return;
        filter.replaceChildren(new Option('全部状态', ''), ...Object.entries(statuses).map(([value, { label }]) => new Option(label, value)));
        filter.value = selected;
    }
    function render(state, options) {
        const { templateById, apiFetch, API } = options;
        setupStatusFilter(state.libraryFilters?.status || '');
        if (!(state.coverUrls instanceof Map)) state.coverUrls = new Map();
        state.coverUrls.forEach(url => URL.revokeObjectURL(url)); state.coverUrls.clear();
        const tableBody = byId('presentation-library-table-body'), legacyList = byId('presentation-library-list');
        if (legacyList) legacyList.replaceChildren();
        if (!tableBody) return;
        const focused = tableBody.contains(document.activeElement) ? document.activeElement : null;
        tableBody.replaceChildren();
        const total = state.libraryTotal ?? state.documents.length, limit = Math.max(Number(state.libraryLimit) || 15, 1);
        const totalPages = Math.max(Math.ceil(total / limit), 1);
        state.libraryPage = Math.min(Math.max(Number(state.libraryPage) || 1, 1), totalPages);
        const startIndex = (state.libraryPage - 1) * limit;
        const pageDocs = state.documents;
        if (!total) {
            const tr = document.createElement('tr'), td = document.createElement('td');
            td.colSpan = 9; td.className = 'text-center presentation-table-empty';
            td.textContent = '暂无演示文稿。可从 AI 创建、空白创建或调整筛选条件开始。';
            tr.appendChild(td); tableBody.appendChild(tr);
            renderLibraryPagination(state, 0, limit, 1, options);
            return;
        }
        pageDocs.forEach((doc, idx) => {
            const isNative = Boolean(doc.nativeDocument || doc.nativeShared);
            const action = isNative ? 'open-native' : doc.masterDraft ? 'open-master' : 'open';
            const tr = document.createElement('tr'); tr.dataset.presentationDocId = doc.id;
            const archived = doc.status === 'archived';
            if (doc.masterDraft) tr.dataset.presentationMasterDocument = 'true';
            if (isNative) tr.dataset.presentationNativeDocument = doc.nativeDocumentId || doc.id;
            if (doc.favorite) tr.classList.add('is-favorite');
            const tdIdx = document.createElement('td'); tdIdx.className = 'text-center'; tdIdx.textContent = String(startIndex + idx + 1);
            const tdTitle = document.createElement('td'), wrap = document.createElement('div'); wrap.className = 'presentation-table-title-cell';
            const dot = document.createElement('span'); dot.className = 'presentation-theme-dot';
            dot.style.backgroundColor = templateById(doc.template?.id)?.definition?.theme?.colors?.primary || 'var(--primary)';
            dot.title = templateById(doc.template?.id)?.name || doc.template?.name || '默认主题';
            wrap.appendChild(dot);
            const titleBtn = document.createElement('button'); titleBtn.type = 'button'; titleBtn.className = 'presentation-table-title-btn'; titleBtn.dataset.presentationAction = action; titleBtn.dataset.presentationId = doc.id; titleBtn.textContent = doc.title || '未命名演示文稿'; titleBtn.title = doc.title || '未命名演示文稿';
            wrap.appendChild(titleBtn);
            if (archived) {
                titleBtn.disabled = true;
                titleBtn.title = '请先恢复此文稿';
            }
            if (doc.favorite) { const fav = document.createElement('span'); fav.className = 'presentation-favorite-badge'; PivotSafeHtml.setHtml(fav, '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>'); fav.title = '已收藏'; wrap.appendChild(fav); }
            tdTitle.appendChild(wrap);
            const tdTpl = document.createElement('td'); const tplName = templateById(doc.template?.id)?.name || doc.template?.name || '自定义主题'; tdTpl.textContent = tplName; tdTpl.title = tplName;
            const tdVer = document.createElement('td'); tdVer.className = 'text-center';
            tdVer.textContent = doc.masterDraft ? (doc.nativeVersion > 1 ? 'v' + doc.nativeVersion : '原交付稿') : 'v' + (doc.version || 1);
            const tdSt = document.createElement('td'), pill = document.createElement('span');
            tdSt.className = 'text-center';
            const status = doc.status || 'draft', { label, hint } = statuses[status] || statuses.draft;
            const pending = doc.generation?.pending.length;
            pill.className = 'presentation-status-pill ' + status;
            pill.textContent = pending ? `待补齐 ${pending} 页` : label;
            pill.title = pending ? '打开文稿并点击「补齐缺页」。' : hint;
            tdSt.appendChild(pill);
            const tdRole = document.createElement('td'); tdRole.className = 'text-center'; const badge = document.createElement('span');
            if (doc.isOwner !== false) { badge.className = 'presentation-role-badge is-owner'; badge.textContent = '我创建的'; }
            else { badge.className = 'presentation-role-badge is-shared'; const rt = ({ editor: '可编辑', commenter: '可评论', viewer: '只读' }[doc.collaboratorRole] || '协作者'); badge.textContent = '共享 · ' + rt; badge.title = '共享文档（' + rt + '）'; }
            tdRole.appendChild(badge);
            const tdTags = document.createElement('td'); const tags = Array.isArray(doc.tags) ? doc.tags : [];
            if (tags.length) { const sp = document.createElement('span'); sp.className = 'presentation-tag-text'; sp.textContent = tags.map(t => '#' + t).join(' '); sp.title = tags.join(', '); tdTags.appendChild(sp); }
            else { const em = document.createElement('span'); em.className = 'presentation-empty-dash'; em.textContent = '-'; tdTags.appendChild(em); }
            const tdTime = document.createElement('td'); const ft = formatTime(doc.updatedAt); tdTime.textContent = ft; tdTime.title = ft;
            const tdAct = document.createElement('td'); tdAct.className = 'text-center'; const acts = document.createElement('div'); acts.className = 'presentation-row-actions';
            const commands = archived ? [['恢复', 'restore', 'btn-primary']] : [['打开', action, 'btn-primary']];
            if (archived) {
                if (doc.isOwner !== false) commands.push(['彻底删除', 'purge', 'btn-danger']);
            } else if (isNative) {
                if (doc.isOwner !== false) commands.push(['归档', 'delete', 'btn-secondary']);
            } else {
                commands.push([doc.favorite ? '取消收藏' : '收藏', 'favorite', 'btn-secondary']);
                if (doc.isOwner !== false || doc.collaboratorRole === 'editor') commands.push(['标签', 'tags', 'btn-secondary']);
                if (doc.isOwner !== false) {
                    commands.push(['复制', 'duplicate', 'btn-secondary']);
                    commands.push(['归档', 'delete', 'btn-secondary']);
                }
            }
            commands.forEach(([lbl, act, cls]) => {
                const btn = document.createElement('button'); btn.type = 'button'; btn.className = cls; btn.textContent = lbl; btn.dataset.presentationAction = act; btn.dataset.presentationId = doc.id; btn.dataset.presentationFavorite = doc.favorite ? 'true' : 'false'; btn.dataset.presentationTags = JSON.stringify(tags);
                if (act === 'duplicate' && doc.masterDraft && doc.nativeVersion > 1) {
                    btn.dataset.presentationDuplicateChoices = String(doc.nativeVersion);
                }
                acts.appendChild(btn);
            });
            if (commands.length > 1) {
                const more = document.createElement('button');
                more.type = 'button';
                more.className = 'btn-secondary presentation-row-more';
                more.textContent = '更多';
                more.setAttribute('aria-expanded', 'false');
                more.addEventListener('click', () => {
                    const open = acts.classList.toggle('is-expanded');
                    more.setAttribute('aria-expanded', String(open));
                    more.textContent = open ? '收起' : '更多';
                });
                acts.firstChild.after(more);
            }
            tdAct.appendChild(acts);
            tr.append(tdIdx, tdTitle, tdTpl, tdVer, tdSt, tdRole, tdTags, tdTime, tdAct); tableBody.appendChild(tr);
            if (!archived && doc.coverAssetRef) {
                apiFetch(API + '/assets/content/by-ref?ref=' + encodeURIComponent(doc.coverAssetRef) + '&presentationId=' + encodeURIComponent(doc.id)).then(res => res.ok ? res.blob() : null).then(blob => {
                    if (!blob || !tr.isConnected) return; const url = URL.createObjectURL(blob); state.coverUrls.set(doc.id, url); dot.style.backgroundImage = 'url(\"' + url + '\")'; dot.style.backgroundSize = 'cover'; dot.style.backgroundPosition = 'center';
                }).catch(() => { });
            }
        });
        renderLibraryPagination(state, total, limit, state.libraryPage, options);
        if (focused) {
            const replacement = [...tableBody.querySelectorAll('button')].find(button => button.dataset.presentationId === focused.dataset.presentationId
                && button.dataset.presentationAction === focused.dataset.presentationAction && button.className === focused.className);
            replacement?.focus({ preventScroll: true });
        }
    }
    function renderLibraryPagination(state, total, limit, page, options) {
        const pager = byId('presentation-library-pagination');
        if (!pager) return;
        const fn = window.Pivot?.legacy?.renderWorkspacePagination || window.Pivot?.moduleApi?.('chat.ui', {})?.renderWorkspacePagination;
        if (typeof fn !== 'function') { pager.replaceChildren(); return; }
        fn(pager, { total, limit, page, onPageChange: options.onPageChange });
    }
    function formatTime(value) {
        if (!value) return '刚刚更新';
        const date = new Date(String(value).replace(' ', 'T'));
        return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN', { hour12: false });
    }

    function chooseDuplicateSource(nativeVersion) {
        return new Promise(resolve => {
            const overlay = document.createElement('div');
            overlay.className = 'modal-overlay';
            overlay.addEventListener('click', event => { if (event.target === overlay) event.stopPropagation(); });
            const modal = document.createElement('section');
            modal.className = 'workspace-modal';
            modal.style.maxWidth = '420px';
            modal.setAttribute('role', 'dialog');
            modal.setAttribute('aria-modal', 'true');
            modal.setAttribute('aria-label', '选择复制版本');
            const head = document.createElement('div');
            head.className = 'workspace-modal-header';
            const title = document.createElement('h3');
            title.textContent = '选择要复制的版本';
            head.appendChild(title);
            const body = document.createElement('div');
            body.className = 'workspace-modal-body';
            const desc = document.createElement('p');
            desc.textContent = `此文稿在原生编辑器中已更新至 v${nativeVersion}，请选择要基于哪个版本创建副本：`;
            const footer = document.createElement('div');
            footer.style.display = 'flex';
            footer.style.justifyContent = 'flex-end';
            footer.style.gap = '8px';
            footer.style.marginTop = '16px';
            const finish = value => {
                overlay.remove();
                resolve(value);
            };
            const mkBtn = (text, cls, val) => {
                const b = document.createElement('button');
                b.type = 'button'; b.className = cls; b.textContent = text;
                b.addEventListener('click', () => finish(val));
                return b;
            };
            const cancelBtn = mkBtn('取消', 'btn-secondary', null);
            const deliveryBtn = mkBtn('复制原交付稿', 'btn-secondary', 'delivery');
            const latestBtn = mkBtn(`复制最新版（v${nativeVersion}）`, 'btn-primary', 'latest');
            footer.append(cancelBtn, deliveryBtn, latestBtn);
            body.append(desc, footer);
            modal.append(head, body);
            overlay.appendChild(modal);
            overlay.addEventListener('keydown', event => {
                if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(null); }
            });
            document.body.appendChild(overlay);
            latestBtn.focus();
        });
    }

    async function runAction(button, { API, requestJson, loadDocuments, openPresentation, toast }) {
        const { presentationId: id, presentationAction: action } = button.dataset;
        const master = button.closest('[data-presentation-master-document]');
        const nativeRow = button.closest('[data-presentation-native-document]');
        const openMaster = (docId, trigger) => {
            const viewer = window.Pivot.moduleApi?.('apps.presentations.legacyViewer');
            if (viewer?.openLegacyMaster) return viewer.openLegacyMaster(docId);
            return window.Pivot.moduleApi('apps.presentations.master').openDraft(docId, trigger);
        };
        if (action === 'open-native') {
            const viewer = window.Pivot.moduleApi?.('apps.presentations.legacyViewer');
            const docId = nativeRow?.dataset.presentationNativeDocument || id;
            if (viewer?.openLegacyNative) return viewer.openLegacyNative(docId);
            const title = nativeRow?.querySelector('.presentation-table-title-btn')?.textContent || '';
            return window.Pivot.moduleApi('apps.presentations.native').open({ nativeDocumentId: docId, title }, { trigger: button });
        }
        if (action === 'open-master') return openMaster(id, button);
        if (action === 'open') return openPresentation(id);
        const url = API + (master ? '/master/tasks/' : '/') + encodeURIComponent(id);
        const json = (method, data) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        if (button.disabled) return;
        button.disabled = true;
        try {
            if (action === 'favorite') {
                const favorite = button.dataset.presentationFavorite !== 'true';
                await requestJson(url + (master ? '/library' : '/favorite'), json(master ? 'PATCH' : 'PUT', { favorite }));
            } else if (action === 'tags') {
                const values = JSON.parse(button.dataset.presentationTags || '[]');
                const tags = await window.Pivot.legacy.showInputPrompt?.({ title: '编辑文稿标签', message: '用逗号分隔，最多 12 个', value: values.join(', '), width: 520 });
                if (tags === undefined || tags === null) return;
                await requestJson(url + (master ? '/library' : ''), json('PATCH', { tags: tags.split(/[，,]/u).map(item => item.trim()).filter(Boolean) }));
            } else if (action === 'duplicate' || action === 'duplicate-delivery') {
                let source = action === 'duplicate-delivery' ? 'delivery' : 'latest';
                const choicesVersion = Number(button.dataset.presentationDuplicateChoices || 0);
                if (action === 'duplicate' && master && choicesVersion > 1) {
                    const picked = await chooseDuplicateSource(choicesVersion);
                    if (!picked) return;
                    source = picked;
                }
                const { presentation } = await requestJson(url + '/duplicate', json('POST', master ? { source } : {}));
                await loadDocuments();
                if (presentation.nativeDocument) {
                    await window.Pivot.moduleApi('apps.presentations.native').open({ nativeDocumentId: presentation.id, title: presentation.title }, { trigger: button });
                } else if (master) {
                    const entry = Array.from(byId('presentation-library-table-body')?.querySelectorAll('.presentation-table-title-btn') || [])
                        .find(item => item.dataset.presentationId === presentation.id);
                    await openMaster(presentation.id, entry || button);
                } else await openPresentation(presentation.id);
                toast('已创建演示文稿副本。');
                return;
            } else if (action === 'restore') {
                if (master) await requestJson(url + '/library', json('PATCH', { archived: false }));
                else await requestJson((nativeRow ? API + '/native/documents/' + encodeURIComponent(nativeRow.dataset.presentationNativeDocument || id) : url) + '/restore-archive', json('POST', {}));
                toast('文稿已恢复，请在“全部状态”中查看。');
            } else if (action === 'purge') {
                const notice = '彻底删除后该文稿记录将从文稿库永久移除，无法恢复。确定彻底删除吗？';
                if (!await window.Pivot.legacy.showConfirm?.('彻底删除演示文稿', notice)) return;
                if (nativeRow) await requestJson(API + '/native/documents/' + encodeURIComponent(nativeRow.dataset.presentationNativeDocument || id) + '?permanent=true', { method: 'DELETE' });
                else if (master) await requestJson(url + '/library?permanent=true', { method: 'DELETE' });
                else await requestJson(url + '?permanent=true', { method: 'DELETE' });
                toast('演示文稿记录已彻底删除。');
            } else if (action === 'delete') {
                const notice = '归档后将从当前列表移除。可在“已归档”中恢复或彻底删除，恢复后原有协作关系仍保留。';
                if (!await window.Pivot.legacy.showConfirm?.('归档演示文稿', notice)) return;
                if (nativeRow) await requestJson(API + '/native/documents/' + encodeURIComponent(nativeRow.dataset.presentationNativeDocument || id), { method: 'DELETE' });
                else await requestJson(url + (master ? '/library' : ''), master ? json('PATCH', { archived: true }) : { method: 'DELETE' });
                toast('演示文稿已归档。');
            }
            await loadDocuments();
        } finally { button.disabled = false; }
    }

    async function openRequestedDocument(options, { openPresentation, nativeEditor, openCreateModal, creation }) {
        if (options?.presentationId) await openPresentation(options.presentationId);
        else if (options?.localPptx && options.localPptx instanceof File && /\.pptx$/iu.test(options.localPptx.name)) {
            await nativeEditor().open({ localFile: options.localPptx, title: options.localPptx.name.slice(0, -5) });
        } else if (options?.masterTaskId) {
            await window.Pivot.moduleApi('apps.presentations.legacyViewer')?.openLegacyMaster(options.masterTaskId);
        } else if (options?.nativeDocumentId) {
            await nativeEditor().open({ nativeDocumentId: options.nativeDocumentId, title: options.title || '' });
        } else if (options?.handoff) {
            byId('presentation-library')?.classList.remove('hidden');
            byId('presentation-editor')?.classList.add('hidden');
            openCreateModal();
            creation?.applyHandoff?.(options.handoff);
        } else return false;
        return true;
    }

    window.Pivot.exposeModule('apps.presentations.library', { render, formatTime, runAction, openRequestedDocument });
})();
