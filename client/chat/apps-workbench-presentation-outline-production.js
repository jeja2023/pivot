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
        function renderEvidence(result) {
            const host = byId('presentation-outline-evidence');
            if (!host) return;
            host.replaceChildren();
            host.classList.toggle('hidden', !result);
            if (!result) return;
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
                    const reason = Object.assign(node('p', issue.reason), { className: 'presentation-outline-evidence-reason' });
                    const replacement = Object.assign(document.createElement('p'), { className: 'presentation-outline-evidence-replacement' });
                    replacement.append(
                        Object.assign(node('span', issue.field === 'visual' ? '初稿处理方式' : '初稿拟显示'), { className: 'presentation-outline-evidence-replacement-label' }),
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
                card.append(head, list, label);
                host.appendChild(card);
            } else {
                const ok = Object.assign(document.createElement('div'), { className: 'presentation-outline-evidence-card is-ok' });
                ok.appendChild(node('p', result.evidence.length ? '当前大纲中的业务数字已有匹配材料。' : '当前大纲没有需要核对的业务数字。'));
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
            const label = Object.assign(document.createElement('label'), { className: 'presentation-create-label presentation-outline-supplement-field' });
            const labelText = Object.assign(node('span', '补充核对材料'), { className: 'presentation-label-text' });
            const source = Object.assign(document.createElement('textarea'), {
                id: 'presentation-outline-supplement',
                className: 'form-input presentation-outline-supplement-textarea',
                rows: 3,
                maxLength: 12000,
                placeholder: '可补充粘贴包含对应数字、单位和统计口径的原始材料，便于生成前重新核对。'
            });
            label.append(labelText, source);
            host.append(label);
        }
        async function selected() {
            const id = byId('presentation-create-master-template')?.value;
            const result = await templates;
            return result?.templates.find(template => template.id === id);
        }
        return {
            mount, mountRecent, renderEvidence, selected,
            preview: (body, signal) => requestJson(API + '/preview', post(body, signal)),
            async confirm(body, signal) {
                const { plan } = await requestJson(API, post(body, signal));
                return plan;
            },
            async start(plan, template, signal) {
                const { task } = await requestJson(API + '/' + encodeURIComponent(plan.id) + '/produce', post({
                    revision: plan.revision, digest: plan.digest,
                    ...(template?.id ? { templateId: template.id, templateVersion: template.version } : {})
                }, signal));
                return task;
            },
            read: (id, signal) => requestJson(API + '/' + encodeURIComponent(id), { signal })
        };
    }
    window.Pivot.exposeModule('apps.presentations.outlineProduction', { create });
})();
