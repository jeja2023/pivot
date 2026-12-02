(function () {
    'use strict';
    const API = '/api/apps/presentations/master/outlines';
    const byId = id => document.getElementById(id);
    const node = (tag, text) => Object.assign(document.createElement(tag), { textContent: text || '' });
    const post = (body, signal) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });

    function create(requestJson) {
        let templates, recent;
        async function mount(selected) {
            const result = await (templates ||= requestJson(API + '/templates').catch(error => { templates = null; throw error; }));
            const select = byId('presentation-create-master-template');
            if (!select) return;
            select.replaceChildren(...result.templates.map(template => new Option(template.name, template.id)));
            select.value = result.templates.some(template => template.id === selected) ? selected : result.defaultId;
        }
        async function mountModels(preferredId) {
            const select = byId('presentation-outline-master-model');
            if (!select) return;
            const preferred = preferredId ? String(preferredId) : '';
            let list = [];
            let defaultId = '';
            try {
                const loaded = await window.Pivot?.legacy?.loadSelectableModels?.();
                if (Array.isArray(loaded?.models) && loaded.models.length) {
                    list = loaded.models.map(item => ({ id: String(item.id), name: item.name || item.model_name || String(item.id) }));
                    defaultId = loaded.defaultModelId ? String(loaded.defaultModelId) : '';
                }
            } catch (_) { /* 降级复用创建表单模型下拉框 */ }
            if (!list.length) {
                const sourceSelect = byId('presentation-create-model');
                if (sourceSelect) {
                    list = Array.from(sourceSelect.options)
                        .filter(opt => opt.value)
                        .map(opt => ({ id: String(opt.value), name: opt.textContent || String(opt.value) }));
                    defaultId = sourceSelect.value ? String(sourceSelect.value) : '';
                }
            }
            if (!list.length && preferred) list = [{ id: preferred, name: preferred }];
            select.replaceChildren(...list.map(item => new Option(item.name, item.id)));
            if (preferred && list.some(item => item.id === preferred)) select.value = preferred;
            else if (defaultId && list.some(item => item.id === defaultId)) select.value = defaultId;
            else if (list.length) select.value = list[0].id;
        }
        function selectedModel() {
            return byId('presentation-outline-master-model')?.value || '';
        }
        async function mountRecent() {
            const { plans } = await requestJson(API);
            recent = plans;
            const select = byId('presentation-create-recent-plan');
            const field = byId('presentation-create-recent-plan-field');
            if (!select || !field) return;
            select.replaceChildren(new Option('选择已确认大纲…', ''), ...plans.map(plan => new Option(plan.title, plan.id)));
            field.dataset.hasPlans = recent.length ? 'true' : 'false';
            const reviewing = !byId('presentation-outline-review')?.classList.contains('hidden');
            field.classList.toggle('hidden', !recent.length || reviewing);
        }
        function renderEvidence(result, { editIssue, recheck, rewrite, changes, availableMaterials } = {}) {
            const host = byId('presentation-outline-evidence');
            if (!host) return;
            host.replaceChildren();
            host.classList.toggle('hidden', !result);
            if (!result) return;
            const rewriteButton = rewrite && (!availableMaterials || result.issues.some(issue => issue.field !== 'visual'))
                ? Object.assign(node('button', '按现有材料制作'), { type: 'button', className: 'btn-secondary presentation-outline-evidence-action-btn' }) : null;
            rewriteButton?.addEventListener('click', () => rewrite(rewriteButton));
            if (changes?.length) {
                const summary = Object.assign(node('p', `AI 已改写 ${changes.length} 处。请确认以下改写及大纲后再制作。`), { className: 'presentation-outline-evidence-reason' });
                summary.setAttribute('role', 'status');
                const list = Object.assign(node('ol'), { className: 'presentation-outline-evidence-list' });
                for (const change of changes) {
                    const location = change.page ? `第 ${change.page} 页` : '文稿名称';
                    const item = Object.assign(node('li'), { className: 'presentation-outline-evidence-item' });
                    item.append(node('strong', location), node('p', `原文　${change.before}`), node('p', `改写　${change.after}`));
                    list.appendChild(item);
                }
                const card = Object.assign(node('section'), { className: 'presentation-outline-evidence-card is-ok' });
                card.append(summary, list);
                host.appendChild(card);
            }
            if (result.issues.length) {
                const card = Object.assign(document.createElement('div'), { className: 'presentation-outline-evidence-card is-warning' });
                const head = Object.assign(document.createElement('div'), { className: 'presentation-outline-evidence-head' });
                const title = Object.assign(node('strong', `${new Set(result.issues.map(item => item.page)).size} 处页面位置有 ${result.issues.length} 项证据待核对`), { className: 'presentation-outline-evidence-title' });
                const badge = Object.assign(node('span', '待核对'), { className: 'presentation-outline-evidence-badge' });
                head.append(title, badge);
                const list = Object.assign(document.createElement('ol'), { className: 'presentation-outline-evidence-list' });
                for (const issue of result.issues) {
                    const location = issue.page ? '第 ' + issue.page + ' 页' : '文稿名称';
                    const field = issue.field === 'title' ? '标题' : issue.field === 'visual' ? '版式' : '第 ' + issue.field.split('-')[1] + ' 项正文';
                    const row = Object.assign(document.createElement('li'), { className: 'presentation-outline-evidence-item' });
                    const itemTop = Object.assign(document.createElement('div'), { className: 'presentation-outline-evidence-item-top' });
                    itemTop.append(
                        Object.assign(node('span', `${location} · ${field}`), { className: 'presentation-outline-evidence-loc' }),
                        Object.assign(node('span', issue.text), { className: 'presentation-outline-evidence-claim' })
                    );
                    if (editIssue && (issue.page || issue.field !== 'visual')) {
                        const edit = Object.assign(node('button', issue.page ? '定位并编辑' : '编辑文稿标题'), { type: 'button', className: 'btn-secondary presentation-outline-evidence-edit-btn' });
                        edit.setAttribute('aria-label', `编辑${location}${field}`);
                        edit.addEventListener('click', () => editIssue(issue));
                        itemTop.appendChild(edit);
                    }
                    const reason = Object.assign(node('p', issue.reason), { className: 'presentation-outline-evidence-reason' });
                    const replacement = Object.assign(document.createElement('p'), { className: 'presentation-outline-evidence-replacement' });
                    replacement.append(
                        Object.assign(node('span', '初稿处理方式'), { className: 'presentation-outline-evidence-replacement-label' }),
                        Object.assign(node('span', issue.replacement), { className: 'presentation-outline-evidence-replacement-value' })
                    );
                    row.append(itemTop, reason, replacement);
                    list.appendChild(row);
                }
                const placeholder = document.createElement('input');
                placeholder.id = 'presentation-outline-accept-placeholders';
                placeholder.type = 'checkbox';
                const label = Object.assign(document.createElement('label'), { className: 'presentation-outline-evidence-confirm' });
                label.append(placeholder, node('span', '按上述处理方式制作初稿'));
                const actions = Object.assign(node('div'), { className: 'presentation-outline-evidence-actions' });
                if (rewriteButton) actions.append(rewriteButton);
                actions.append(label);
                card.append(head, list, actions);
                host.appendChild(card);
            } else {
                const ok = Object.assign(document.createElement('div'), { className: 'presentation-outline-evidence-card is-ok is-status-bar' });
                const message = availableMaterials ? '现有材料核对完成。请确认大纲后再制作。'
                    : result.evidence.length ? '当前大纲中的业务数字已有匹配材料。' : '当前大纲没有需要核对的业务数字。';
                const statusText = Object.assign(node('p', message), { className: 'presentation-outline-evidence-ok-text' });
                ok.append(statusText);
                if (rewriteButton) ok.append(rewriteButton);
                host.appendChild(ok);
            }
            if (result.evidence.length) {
                const details = Object.assign(document.createElement('details'), { className: 'presentation-outline-evidence-matched' });
                const summary = Object.assign(document.createElement('summary'), { className: 'presentation-outline-evidence-matched-summary' });
                summary.append(
                    node('span', '查看已匹配的材料原文'),
                    Object.assign(node('span', `共 ${result.evidence.length} 条`), { className: 'presentation-outline-evidence-matched-count' })
                );
                details.appendChild(summary);
                const list = Object.assign(document.createElement('ul'), { className: 'presentation-outline-evidence-matched-list' });
                result.evidence.forEach(item => list.appendChild(node('li', `${item.page ? '第 ' + item.page + ' 页' : '文稿名称'} · ${item.title} · 第 ${item.line} 行 · ${item.quote}`)));
                details.appendChild(list);
                host.appendChild(details);
            }
            const supplementCard = Object.assign(document.createElement('div'), { className: 'presentation-outline-supplement-card' });
            const supplementHead = Object.assign(document.createElement('div'), { className: 'presentation-outline-supplement-head' });
            const supplementTitleGroup = Object.assign(document.createElement('div'), { className: 'presentation-outline-supplement-title-group' });
            const label = Object.assign(document.createElement('label'), {
                htmlFor: 'presentation-outline-supplement',
                className: 'presentation-label-text presentation-outline-supplement-label',
                textContent: '补充核对材料'
            });
            const hint = Object.assign(node('span', '可选 · 粘贴补充原文后点击右侧重新核对'), { className: 'presentation-outline-supplement-hint' });
            supplementTitleGroup.append(label, hint);
            supplementHead.appendChild(supplementTitleGroup);
            if (recheck) {
                const button = Object.assign(node('button', '重新核对'), { type: 'button', className: 'btn-secondary presentation-outline-recheck-btn' });
                button.addEventListener('click', () => recheck(button));
                supplementHead.appendChild(button);
            }
            const source = Object.assign(document.createElement('textarea'), {
                id: 'presentation-outline-supplement',
                className: 'form-input presentation-outline-supplement-textarea',
                rows: 2,
                maxLength: 12000,
                placeholder: '可补充粘贴包含对应数字、单位和统计口径的原始材料，便于生成前重新核对。'
            });
            supplementCard.append(supplementHead, source);
            host.append(supplementCard);
        }
        async function selected() {
            const id = byId('presentation-create-master-template')?.value;
            const result = await templates;
            return result?.templates.find(template => template.id === id);
        }
        return {
            mount, mountModels, mountRecent, renderEvidence, selected, selectedModel,
            preview: (body, signal) => requestJson(API + '/preview', post(body, signal)),
            rewrite: (body, options) => requestJson('/api/apps/presentations/ai/outline/available-materials', { ...options, body: JSON.stringify(body) }),
            editableDraft: (plan, signal) => requestJson(API + '/' + encodeURIComponent(plan.id) + '/editable-draft',
                post({ revision: plan.revision, digest: plan.digest }, signal)),
            async confirm(body, signal) {
                const { plan } = await requestJson(API, post(body, signal));
                return plan;
            },
            async start(plan, template, signal, modelId) {
                const { task } = await requestJson(API + '/' + encodeURIComponent(plan.id) + '/produce', post({
                    revision: plan.revision, digest: plan.digest,
                    ...(template?.id ? { templateId: template.id, templateVersion: template.version } : {}),
                    ...(modelId ? { modelId: String(modelId) } : {})
                }, signal));
                return task;
            },
            read: (id, signal) => requestJson(API + '/' + encodeURIComponent(id), { signal })
        };
    }
    window.Pivot.exposeModule('apps.presentations.outlineProduction', { create });
})();
