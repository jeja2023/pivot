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
            select.replaceChildren(new Option('选择已确认大纲…', ''), ...plans.map(plan => new Option(plan.title, plan.id)));
            byId('presentation-create-recent-plan-field').classList.toggle('hidden', !recent.length);
        }
        function renderEvidence(result) {
            const host = byId('presentation-outline-evidence');
            if (!host) return;
            host.replaceChildren();
            host.classList.toggle('hidden', !result);
            if (!result) return;
            if (result.issues.length) {
                host.append(node('strong', `${new Set(result.issues.map(item => item.page)).size} 处页面位置有 ${result.issues.length} 项证据待核对`));
                const list = document.createElement('ol');
                for (const issue of result.issues) {
                    const location = issue.page ? '第 ' + issue.page + ' 页' : '文稿名称';
                    const field = issue.field === 'title' ? '标题' : issue.field === 'visual' ? '版式' : '第 ' + issue.field.split('-')[1] + ' 项正文';
                    const row = node('li', `${location} ${field}　${issue.text}。 ${issue.reason}`);
                    row.appendChild(node('p', (issue.field === 'visual' ? '初稿处理方式　' : '初稿拟显示　') + issue.replacement));
                    list.appendChild(row);
                }
                const placeholder = document.createElement('input');
                placeholder.id = 'presentation-outline-accept-placeholders';
                placeholder.type = 'checkbox';
                const label = document.createElement('label');
                label.append(placeholder, document.createTextNode(' 按上述处理方式制作初稿'));
                host.append(list, label);
        } else host.append(node('p', result.evidence.length ? '当前大纲中的业务数字已有匹配材料。' : '当前大纲没有需要核对的业务数字。'));
            if (result.evidence.length) {
                const details = document.createElement('details');
                details.appendChild(node('summary', '查看已匹配的材料原文'));
                const list = document.createElement('ul');
                result.evidence.forEach(item => list.appendChild(node('li', `${item.page ? '第 ' + item.page + ' 页' : '文稿名称'} · ${item.title} · 第 ${item.line} 行 · ${item.quote}`)));
                details.appendChild(list);
                host.appendChild(details);
            }
            const label = Object.assign(node('label', '补充核对材料'), { className: 'presentation-create-label' });
            const source = Object.assign(document.createElement('textarea'), { id: 'presentation-outline-supplement', className: 'form-input', rows: 2, maxLength: 12000 });
            label.appendChild(source);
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
