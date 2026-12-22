'use strict';

(function () {
    const api = name => window.Pivot.moduleApi(name);
    const esc = value => escapeCodeHtml(String(value ?? ''));
    const duration = n => n == null ? '耗时未知' : api('chat.taskState').duration(n) || '不足 1 毫秒';

    function groups(rows) {
        const seen = new Set();
        const result = [];
        let current;
        for (const item of rows) {
            // 自动检查不需要用户介入，保留在操作详情中，避免切断同组只读回执。
            if (item.type === 'approval.auto_reviewed') continue;
            if (['approval','control','workspace_next'].includes(item.kind) || ['failed','denied','uncertain','rejected','reused'].includes(item.status) && item.kind === 'tool') {
                current = null;
                result.push({ boundary: item });
            }
            const receipt = JSON.stringify([item.operationId || item.id, item.attempt || 1]);
            if (item.kind !== 'workspace_progress' || seen.has(receipt)) continue;
            seen.add(receipt);
            const key = item.groupId || JSON.stringify([item.tree, item.revision, item.stage]);
            if (!current || key !== current.key || item.status !== 'completed') {
                current = { id: item.groupId || item.id, key, title: item.title, stage: item.stage, items: [], status: item.status };
                result.push(current);
            }
            current.items.push(item);
            if (item.status !== 'completed' || ['test','install','tree'].includes(item.stage)) current = null;
        }
        return result;
    }

    function timeline(rows, state, expanded) {
        const list = groups(rows);
        if (!list.some(group => group.items || group.boundary?.kind === 'workspace_next')) return '';
        const latest = list.at(-1);
        const automatic = rows.filter(row => row.type === 'approval.auto_reviewed');
        const audits = expanded && automatic.length
            ? `<div class="workspace-stage-group workspace-stage-audits"><details data-task-disclosure="automatic"${state.disclosures?.has('automatic') ? ' open' : ''}>
                <summary><span class="workspace-stage-title">受控操作检查</span><span class="workspace-stage-badge">${automatic.length} 次</span></summary>
                <ul class="workspace-stage-list">${automatic.map(row => {
                    const stamp = row.at ? new Date(row.at).toLocaleTimeString('zh-CN', { hour12: false }) : '';
                    return `<li class="workspace-stage-item"><span class="workspace-stage-item-main"><span class="workspace-stage-item-dot" aria-hidden="true"></span>` +
                        `<span class="workspace-stage-item-text">${esc(row.title || '')}</span>` +
                        `${row.detail ? `<span class="workspace-stage-item-detail">${esc(row.detail)}</span>` : ''}</span>` +
                        `${stamp ? `<span class="workspace-stage-item-meta">${esc(stamp)}</span>` : ''}</li>`;
                }).join('')}</ul></details></div>`
            : '';
        const timing = state.run.workspaceTiming || {};
        const timingEntries = Object.entries({ queue: '初始排队', approval: '等待审批', planning: '模型规划', local: '本机请求（含等待）' })
            .map(([key, label]) => `<span class="workspace-stage-metric"><span>${label}</span><strong>${esc(timing[key] == null ? '未知' : duration(timing[key]))}</strong></span>`).join('');
        const timingBar = expanded
            ? `<div class="workspace-stage-timing">${state.older?.hasMore ? '<span class="workspace-stage-badge">已加载部分</span>' : ''}${timingEntries}</div>`
            : '';
        const result = list.map(group => {
            if (group.boundary) {
                const row = group.boundary;
                const stamp = row.at && new Date(row.at).toLocaleTimeString('zh-CN', { hour12: false });
                const text = [stamp, row.title, row.detail].filter(Boolean).join(' · ');
                return row.kind === 'control'
                    ? `<p class="workspace-control-note"><strong>${esc(text)}</strong></p>`
                    : `<p class="workspace-stage-boundary" data-status="${esc(row.status || '')}">${esc(text)}</p>`;
            }
            const { items, stage, id, status } = group;
            const files = new Set(items.flatMap(row => stage === 'read' ? [row.operation] : row.files || []));
            const title = stage === 'modify' ? `已编辑 ${files.size} 个文件` : stage === 'read' ? `已读取 ${files.size} 个文件`
                : stage === 'test' ? '运行了 1 条测试命令' : stage === 'search' ? `已搜索 ${items.length} 次`
                    : stage === 'material' ? items[0].operation : group.title;
            const ordinal = items[0].commandAttempt;
            const attemptBadge = ordinal ? `<span class="workspace-stage-badge">同一命令第 ${esc(ordinal)} 次</span>` : '';
            const statusText = status === 'failed' ? '未通过' : status === 'uncertain' ? '结果待核对' : status === 'partial' ? '部分预览'
                : stage === 'test' ? '通过' : '';
            const statusBadge = statusText ? `<span class="workspace-stage-status" data-status="${esc(status)}">${esc(statusText)}</span>` : '';
            const totalMs = items.reduce((sum, item) => sum + (Number(item.durationMs) > 0 ? Number(item.durationMs) : 0), 0);
            const hasAnyDuration = items.some(item => item.durationMs != null && Number(item.durationMs) > 0);
            const totalHint = items.length > 1 && hasAnyDuration ? `<span class="workspace-stage-count">${esc(duration(totalMs))}</span>` : '';
            const open = state.disclosures?.has(id) || group === latest && !state.run.terminal && !state.workspaceClosed?.has(id) || status !== 'completed' && !state.workspaceClosed?.has(id);
            const description = items.at(-1).note || (stage === 'test' && status === 'failed' ? `测试未通过，${items[0].detail || '请核对诊断。'}`
                : stage === 'tree' ? `已建立隔离工作树 ${items[0].tree || ''}` : stage === 'review' ? '已获取当前工作树差异。'
                    : stage === 'modify' && files.size ? `已写入 ${[...files].slice(0, 3).join('、')}${files.size > 3 ? ' 等文件。' : '。'}` : '');
            const details = items.map(item => {
                const dur = duration(item.durationMs);
                const metaParts = [item.location, dur].filter(Boolean);
                return `<li class="workspace-stage-item" data-status="${esc(item.status || status || '')}">` +
                    `<span class="workspace-stage-item-main">` +
                    `<span class="workspace-stage-item-dot" aria-hidden="true"></span>` +
                    `${item.tree ? `<span class="workspace-stage-item-tree">${esc(item.tree)}</span>` : ''}` +
                    `${item.operation ? `<span class="workspace-stage-item-op">${esc(item.operation)}</span>` : ''}` +
                    `${item.detail ? `<span class="workspace-stage-item-detail">${esc(item.detail)}</span>` : ''}` +
                    `</span>` +
                    `${metaParts.length ? `<span class="workspace-stage-item-meta">` +
                        `${item.location ? `<span class="workspace-stage-item-loc">${esc(item.location)}</span>` : ''}` +
                        `${dur ? `<span class="workspace-stage-item-dur">${esc(dur)}</span>` : ''}` +
                        `</span>` : ''}` +
                    `</li>`;
            }).join('');
            return `<div class="workspace-stage-group" data-status="${esc(status)}" data-stage="${esc(stage || '')}">` +
                `<details data-task-disclosure="${escapeAttrValue(id)}" data-status="${esc(status)}"${open ? ' open' : ''}>` +
                `<summary><span class="workspace-stage-dot" aria-hidden="true"></span>` +
                `<span class="workspace-stage-title">${esc(title)}</span>${attemptBadge}${statusBadge}${totalHint}</summary>` +
                `<ul class="workspace-stage-list">${details}</ul></details>` +
                `${description ? `<p class="workspace-stage-note">${esc(description)}</p>` : ''}` +
                `</div>`;
        });
        const visible = expanded ? result : result.filter((_, index) => {
            const item = list[index];
            return item.boundary?.kind === 'control' || item.items && state.disclosures?.has(item.id)
                || !state.run.terminal && (index >= result.length - 2 || ['uncertain','failed','partial'].includes(item.status));
        });
        if (!visible.length) return '';
        return `<section class="workspace-stages" aria-label="编程进度">` +
            `${timingBar}${visible.join('')}${audits}` +
            `${!expanded && latest.items && latest.status === 'failed' ? '<p class="workspace-stage-alert" role="status">检查失败，请查看诊断。</p>' : ''}` +
            `</section>`;
    }

    function changes(run, state, button) {
        const data = run.turnChanges;
        const previews = (run.workspaceImages || []).map((id, i) => button('workspace-image', '查看截图 ' + (i + 1),
            '重新核对权限并查看截图 ' + (i + 1), 'btn-secondary', 'data-file-index="' + id + '"')).join('');
        const source = run.workspaceSource ? button('workspace-source', '查看来源轮次', '查看接续前的任务') : '';
        if (!data?.files?.length) return previews + source;
        const counts = files => files.some(f => f.externalEdits || f.additions == null || f.deletions == null)
            ? '行数待核对' : '+' + files.reduce((sum, f) => sum + f.additions, 0) + ' −' + files.reduce((sum, f) => sum + f.deletions, 0);
        const rows = data.files.map((f, i) => '<li>' + button('workspace-round', f.path, '查看本轮差异 ' + f.path, 'btn-secondary',
            'data-file-index="' + i + '"') + '<span>' + esc(f.externalEdits ? '含外部修改' : f.status === '无净变化' ? f.status : f.status + ' ' + counts([f])) + '</span></li>');
        return previews + source + '<section class="workspace-turn-files" aria-label="本轮文件变更"><strong>本轮涉及 ' + rows.length + ' 个文件 · ' + counts(data.files) + '</strong>' +
            '<ul>' + rows.slice(0,3).join('') + '</ul>' + (rows.length > 3 ? '<details data-task-disclosure="files"' +
                (state.disclosures?.has('files') ? ' open' : '') + '><summary>其余 ' + (rows.length - 3) + ' 个文件</summary><ul>' +
                rows.slice(3).join('') + '</ul></details>' : '') + '<div class="chat-task-actions">' +
            button('workspace-round', '查看本轮变更', '查看本轮前后版本') + button('workspace-total', '累计差异与审查', '查看工作树累计变更、测试和审查') +
            (run.terminal ? button('workspace-undo', '预览撤销', '核对可撤销文件及检查影响') : '') + '</div></section>';
    }

    async function authorize(target, valid) {
        const dialog = document.createElement('dialog');
        dialog.className = 'workspace-modal workspace-permissions';
        dialog.setAttribute('aria-label', '限时授权');
        PivotSafeHtml.setHtml(dialog, `<form method="dialog">
            <div class="workspace-modal-header"><strong>限时授权 · ${esc(target.worktreeName)}</strong></div>
            <div class="workspace-modal-body">
            <p>仅限当前对话。仍需确认读取权限。源码片段、差异与测试诊断可能发给所选模型。可随时在输入框撤销。</p>
            <label>可修改文件（每行一个相对路径）<textarea class="form-input" rows="3" name="paths" placeholder="src/order.js"></textarea></label>
            <label><input type="checkbox" name="create"> 允许在所列路径新建文件</label>
            <label>断网测试（每行一条，参数用空格分隔）<textarea class="form-input" rows="2" name="commands" placeholder="node_test tests/order.test.js"></textarea></label>
            <label><input type="checkbox" name="postgres"> 每条测试启用独立 PostgreSQL</label>
            <label>有效时间<select name="minutes" class="form-input"><option value="10">10 分钟</option><option value="30">30 分钟</option><option value="60">60 分钟</option></select></label>
            </div><div class="workspace-modal-footer"><button type="button" class="btn-secondary">取消</button>
            <button class="btn-primary" type="submit">在本机确认</button></div></form>`);
        document.body.append(dialog);
        const form = dialog.querySelector('form');
        form.querySelector('button').onclick = () => dialog.close();
        form.onsubmit = event => { event.preventDefault(); dialog.close('ok'); };
        try {
            await new Promise(resolve => { dialog.onclose = resolve; dialog.showModal(); });
            if (dialog.returnValue !== 'ok' || !valid()) return;
            const field = name => form.elements.namedItem(name);
            const lines = name => field(name).value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            const commands = lines('commands').map(line => {
                const [command, ...args] = line.split(/\s+/);
                return { command, args, postgres: field('postgres').checked };
            });
            await window.pivotDesktop.workspaceProjectAction({ ...target, action: 'authorize', paths: lines('paths'), commands,
                create: field('create').checked, minutes: Number(field('minutes').value) });
        } finally { dialog.remove(); }
    }

    window.Pivot.exposeModule('chat.workspaceTimeline', { timeline, changes, groups, authorize });
}());
