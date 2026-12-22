'use strict';

(function () {
    const esc = value => escapeAppsHtml(value);
    const button = (key, label, disabled = false, extra = '') => `<button type="button" class="btn-secondary btn-sm" data-review="${key}" ${disabled ? 'disabled' : ''} ${extra}>${esc(label)}</button>`;
    const states = { open: '已打开', merged: '已合并', closed: '已关闭', approved: '已批准', pending: '待处理', changes_requested: '要求修改',
        success: '通过', failed: '失败', failure: '失败', running: '运行中', in_progress: '运行中', completed: '完成', checked: '已人工核对',
        confirmed: '已确认执行', uncertain: '结果待核对', skipped: '跳过', canceled: '已取消', cancelled: '已取消', queued: '排队中' };
    const actions = { commit: '提交', sync: '同步', abort: '中止同步', resolve: '解决冲突', cleanup: '移除工作树', merge: '合入主目录',
        mergeRemote: '远程合并', create: '创建请求', update: '更新请求', close: '关闭请求', push: '推送' };
    const patchName = patch => String(patch.newFileName === '/dev/null' ? patch.oldFileName : patch.newFileName).replace(/^[ab]\//, '');
    function lines(hunks, split) {
        const result = [];
        for (const h of hunks) {
            let old = h.oldStart, next = h.newStart;
            const left = [], right = [];
            const flush = () => {
                for (let i = 0; i < Math.max(left.length, right.length); i++) result.push([left[i], right[i]]);
                left.length = right.length = 0;
            };
            result.push([{ marker: `@@ -${old},${h.oldLines} +${next},${h.newLines} @@` }]);
            for (const line of h.lines) {
                const item = { line, old: line[0] === '+' ? 0 : old, next: line[0] === '-' ? 0 : next };
                if (line[0] === '\\') continue;
                if (item.old) old++;
                if (item.next) next++;
                if (!split) result.push([item]);
                else if (line[0] === '-') left.push(item);
                else if (line[0] === '+') right.push(item);
                else { flush(); result.push([item, item]); }
            }
            flush();
        }
        return result;
    }

    function renderDiff(root, info, state) {
        const file = info.patches[state.index];
        const rows = lines(file?.hunks || [], state.split);
        const offset = state.page * 200;
        const threads = info.threads.filter(t => t.diffDigest === info.diffDigest && t.path === patchName(file || {}));
        const cell = (item, index) => {
            if (!item) return '<span></span>';
            if (item.marker) return `<span class="cw-marker">${esc(item.marker)}</span>`;
            const side = state.split ? index ? 'new' : 'old' : item.next ? 'new' : 'old';
            const number = side === 'new' ? item.next : item.old;
            const mark = threads.some(t => t.side === side && t.line === number) ? ' ●' : '';
            const label = state.split ? number : (item.old || ' ') + ' ' + (item.next || ' ');
            const type = item.line[0] === '+' ? 'added' : item.line[0] === '-' ? 'removed' : 'same';
            const sideLabel = side === 'old' ? '原' : '新';
            if (info.historical) return `<span class="cw-line ${type}"><code>${esc(label)}  ${esc(item.line)}</code></span>`;
            return `<span class="cw-line ${type}">${button('line', label + mark, false,
                `data-line="${number}" data-side="${side}" aria-label="${sideLabel}文件第 ${number} 行添加评论"`)}<code>${esc(item.line)}</code></span>`;
        };
        PivotSafeHtml.setHtml(root, `<div class="cw-toolbar">
            <select class="form-input" data-file aria-label="变更文件">${info.patches.map((patch, i) => `<option value="${i}" ${state.index === i ? 'selected' : ''}>${esc(patchName(patch))}</option>`).join('')}</select>
            ${button('layout', state.split ? '统一视图' : '并排视图')}
            ${button('previous', '上一页', !offset)}${state.page + 1} / ${Math.max(1, Math.ceil(rows.length / 200))}${button('next', '下一页', rows.length <= offset + 200)}
            </div><div class="cw-code ${state.split ? 'split' : ''}" tabindex="0" aria-label="代码差异">
            ${rows.slice(offset, offset + 200).map(row => `<div>${row.map(cell).join('')}</div>`).join('') || '此文件没有可逐行显示的变更，请查看原始差异。'}</div>`);
    }

    function showRemote(pr, info) {
        if (pr.state === 'none') return '<p>当前分支没有合并请求。</p>';
        return `<p>${esc(pr.remote)} #${esc(pr.number)} · ${esc(pr.title)} · ${esc(states[pr.state] || pr.state)}
            · ${esc(states[pr.reviewDecision] || '审查未知')} · ${pr.sha === info.head ? '匹配当前提交' : '与本机提交不同'}</p>
            ${pr.incomplete ? '<p>部分远程记录不可用，需到托管平台复核。</p>' : ''}
            <ul>${pr.checks.map(check => `<li>${esc(check.name)} · ${esc(states[check.result] || check.result)} ${esc(check.detail)}</li>`).join('') || '<li>暂无持续集成回执</li>'}</ul>
            ${pr.comments.map((note, i) => `<p>${esc(note.path)} · 第 ${esc(note.line)} 行　${esc(note.body)}
                ${button('remoteFix', '带入修复要求', pr.sha !== info.head || note.resolved, `data-index="${i}"`)}</p>`).join('')}`;
    }

    async function showRound(root, options) {
        const { name, file, invoke, active } = options;
        const info = await invoke({ action: 'round' });
        if (!active()) return;
        const panel = document.createElement('section');
        panel.className = 'cw-review';
        root.replaceChildren(panel);
        const title = info.undone ? '本轮已撤销，请重新复测和审查' : info.externalEdits ? '含外部修改，按助手实际写入分段显示' : '本轮变更';
        const preview = info.paths.map(path => '<li>' + esc(path) + '</li>').join('');
        PivotSafeHtml.setHtml(panel, `<h4 tabindex="-1">${esc(title)} · ${esc(name)}</h4>
            <div data-changes></div><h5>撤销预览</h5><ul>${preview}</ul>
            <p>${esc(info.blocked || '将使原测试、独立审查和交付资格失效，需重新复测。')}</p>
            <div class="cw-toolbar">${button('total', '查看累计差异与讨论')}
            ${button('copy', '恢复到副本')}${info.partial ? button('finishUndo', '继续撤销剩余文件') + button('cancelUndo', '还原到撤销前') : info.interrupted ? button('reconcile', '核对中断结果') : ''}
            ${!info.blocked ? '<button type="button" class="btn-danger" data-review="undo">撤销本轮</button>' : ''}</div>
            <p role="status" data-result></p>`);
        const state = { index: Math.max(0, info.patches.findIndex(p => p.newFileName === file)), page: 0, split: false };
        const draw = () => renderDiff(panel.querySelector('[data-changes]'), { ...info, threads: [], historical: true }, state);
        draw();
        panel.querySelector('h4').focus();
        panel.onchange = event => {
            if (!event.target.matches('[data-file]')) return;
            state.index = Number(event.target.value);
            state.page = 0;
            draw();
            panel.querySelector('[data-file]').focus();
        };
        let busy = false;
        panel.onclick = async event => {
            const item = event.target.closest('[data-review]');
            if (!item || busy || !active()) return;
            const action = item.dataset.review;
            busy = true;
            try {
                if (action === 'total') return await show(root, { ...options, round: false });
                if (['layout','previous','next'].includes(action)) {
                    if (action === 'layout') { state.split = !state.split; state.page = 0; }
                    else state.page += action === 'next' ? 1 : -1;
                    draw();
                    panel.querySelector('[data-review="' + action + '"]:not(:disabled)')?.focus();
                    return;
                }
                const result = await invoke({ action, preview: info.preview });
                if (!active() || !panel.isConnected || result.canceled) return;
                if (result.directory) panel.querySelector('[data-result]').textContent = '副本保存在 ' + result.directory;
                else await showRound(root, options);
            } catch (error) {
                if (active()) panel.querySelector('[data-result]').textContent = error.message || '请重新核对本机结果。';
            } finally { busy = false; }
        };
    }

    async function show(root, options) {
        if (options.round) return showRound(root, options);
        const { task, name, provider, active, invoke, feedback, refresh } = options;
        const panel = document.createElement('section');
        root.replaceChildren(panel);
        panel.className = 'cw-review';
        panel.textContent = '正在核对工作树、源码和交付回执…';
        const valid = () => active() && panel.isConnected;
        let info, pr, selection, conflict, busy;
        const state = { index: 0, page: 0, split: false };
        const get = selector => panel.querySelector(selector);
        const review = task.reviews.find(item => item.worktreeName === name);
        const call = (action, fields = {}) => invoke({ action, diffDigest: info?.diffDigest, primaryHead: info?.primaryHead,
            head: info?.head, sourceDigest: info?.sourceDigest, ...fields });
        const canRepair = ['completed', 'needs_input', 'partial'].includes(task.status);
        const lineInfo = (path, line) => path + ' 第 ' + line + ' 行';
        async function load() {
            info = await call('diff');
            if (!valid()) return;
            selection = conflict = pr = null;
            const outdated = review && (review.sourceDigest !== info.sourceDigest || review.diffDigest !== info.diffDigest);
            const oldResult = task.tests.some(item => item.worktreeName === name && item.sourceDigest !== info.sourceDigest);
            const uncertain = ['confirmed', 'uncertain'].includes(info.events.at(-1)?.state);
            const blocked = !!info.blocked || info.dirty || info.needsSync || uncertain;
            const remote = ['github_cli', 'gitlab_cli'].includes(provider);
            if (!info.patches[state.index]) state.index = state.page = 0;
            PivotSafeHtml.setHtml(panel, `<div class="cw-toolbar"><strong>${esc(name)} → ${esc(info.primaryBranch)}</strong>
                <code>${esc(info.head.slice(0, 12))}</code>${button('refresh', '重读差异')}${button('dismiss', '收起')}</div>
                <p role="status">${esc(info.warning || info.blocked || '当前版本通过测试和独立审查')}${oldResult ? ' · 测试结果已过期' : ''}${outdated ? ' · 原审查已过期' : ''}
                ${info.needsSync ? ' · 主分支已更新' : ''}${info.dirty ? ' · 有未提交修改' : ''}</p>
                <details><summary>全部变更 · ${info.changes.length}</summary>
                ${info.renames.map(r => `<p>改名　${esc(r.from)} → ${esc(r.to)}</p>`).join('')}
                <ul>${info.changes.map(c => `<li>${esc(({ A: '新增', M: '修改', D: '删除', U: '冲突' })[c.status] || c.status)}　${esc(c.path)}</li>`).join('')}</ul></details>
                <div data-code></div><details><summary>原始差异</summary><pre data-raw></pre></details>
                <h4>行级讨论 · 仅保存在本机</h4>
                ${(review?.findings || []).map((f, i) => `<p>${esc(f.path)} 第 ${esc(f.line)} 行　${esc(f.detail)}
                ${button('locate', '定位', outdated, `data-index="${i}"`)}${button('finding', '带入修复要求', outdated, `data-index="${i}"`)}</p>`).join('')}
                ${info.threads.map((t, i) => `<details><summary>${t.resolved ? '已解决' : '待处理'} · ${esc(t.path)} · ${t.side === 'new' ? '新' : '原'}文件第 ${esc(t.line)} 行
                ${t.diffDigest !== info.diffDigest ? ' · 旧版' : ''}</summary>
                ${t.entries.map(entry => `<p>${esc(new Date(entry.at).toLocaleString())}　${esc(entry.text)}</p>`).join('')}
                <div class="cw-toolbar">${['reply', 'fix', t.resolved ? 'reopen' : 'resolveThread'].map(key =>
                    button(key, ({ reply: '回复', fix: '带入修复要求', reopen: '重新打开', resolveThread: '标为已解决' })[key], false, `data-index="${i}"`)).join('')}</div></details>`).join('')}
                <label><span data-location>点击差异行号添加评论，或直接填写修复要求。</span><textarea class="form-input" rows="2" maxlength="1000" data-note></textarea></label>
                <div class="cw-toolbar">${button('comment', '保存评论', true)}${button('repair', '交给 AI 修复并复审', !canRepair)}
                ${button('retest', '重新测试与审查', !canRepair)}</div>
                <p>修复要求和选中的定位将发送到原任务模型，原有工具范围、审批和剩余额度继续生效。</p>
                <h4>本机交付</h4>
                ${uncertain ? `<p>上次交付未取得完整回执，请检查本机及远程仓库。${button('acknowledge', '已核对实际结果')}</p>` : ''}
                <div class="cw-toolbar">${button('sync', '同步主分支', !info.needsSync || info.dirty || !!info.merging)}
                ${info.merging ? button('abort', '中止同步') : ''}${button('merge', '人工确认合入', blocked)}
                ${button('cleanup', '清理已合入工作树', info.dirty)}</div>
                ${info.conflicts.map((file, i) => button('conflict', '处理冲突 · ' + file, false, `data-index="${i}"`)).join('')}
                <div data-conflict></div>
                <details ${info.dirty ? 'open' : ''}><summary>提交清单 · ${info.pending.length} 个路径</summary>
                <ul>${info.pending.map(file => `<li>${esc(file)}</li>`).join('')}</ul>
                <label>提交说明<input class="form-input" maxlength="240" data-message value="${esc(task.title.slice(0, 240))}"></label>
                ${button('commit', '核对并提交', !!info.conflicts.length || (!info.merging && (!info.dirty || !!info.blocked)))}</details>
                <p>合入后请在主目录复核并完成合并提交。确认合并提交后再清理工作树，分支与审查记录保留。</p>
                ${remote ? `<h4>${provider === 'github_cli' ? 'GitHub PR' : 'GitLab MR'} · origin</h4>
                <div class="cw-toolbar">${button('remote', '查询请求及 CI')}${button('push', '推送已审查提交', blocked)}</div>
                <div data-remote></div>
                <label>标题<input class="form-input" maxlength="240" data-title value="${esc(task.title.slice(0, 240))}"></label>
                <label>说明<textarea class="form-input" rows="3" data-body maxlength="12000"></textarea></label>
                <div class="cw-toolbar">${button('create', '创建合并请求', blocked)}${button('update', '更新标题与说明', true)}${button('close', '关闭合并请求', true)}${button('mergeRemote', '人工确认远程合并', true)}</div>`
                : '<p>如需远程交付，请在当前项目设置授权 GitHub 或 GitLab CLI。</p>'}
                <details><summary>本机交付记录</summary>${info.events.slice().reverse().map(e =>
                    `<p>${esc(new Date(e.at).toLocaleString())} · ${esc(actions[e.action])} · ${esc(states[e.state])} · ${esc(e.head.slice(0, 12))}</p>`).join('') || '尚无交付'}</details>
                <div role="status" data-feedback></div>`);
            get('[data-raw]').textContent = info.diff;
            renderDiff(get('[data-code]'), info, state);
            panel.scrollIntoView({ block: 'nearest' });
        }
        function compose(item, text = '') {
            selection = item;
            get('[data-location]').textContent = item.path + ' · 第 ' + item.line + ' 行';
            get('[data-note]').value = text;
            get('[data-note]').focus();
            get('[data-review="comment"]').disabled = !item.side && !item.threadId;
        }
        panel.addEventListener('change', event => {
            if (!event.target.matches('[data-file]')) return;
            state.index = Number(event.target.value);
            state.page = 0;
            renderDiff(get('[data-code]'), info, state);
        });
        panel.addEventListener('click', async event => {
            const node = event.target.closest('[data-review]');
            if (!node || !valid() || busy) return;
            const key = node.dataset.review, i = Number(node.dataset.index);
            busy = true;
            node.disabled = true;
            try {
                if (key === 'dismiss') return panel.remove();
                if (key === 'refresh') return await load();
                if (['layout', 'previous', 'next', 'locate'].includes(key)) {
                    if (key === 'layout') { state.split = !state.split; state.page = 0; }
                    else if (key === 'locate') {
                        const f = review.findings[i];
                        const index = info.patches.findIndex(p => patchName(p) === f.path);
                        if (index < 0) throw new Error('该位置不在当前文本差异中。');
                        const offset = lines(info.patches[index].hunks, state.split).findIndex(row => row.some(cell => cell?.next === f.line));
                        if (offset < 0) throw new Error('该行不在差异片段中，请在编辑器中核对。');
                        state.index = index;
                        state.page = Math.floor(offset / 200);
                    } else state.page += key === 'next' ? 1 : -1;
                    renderDiff(get('[data-code]'), info, state);
                    if (key === 'locate') get(`[data-line="${review.findings[i].line}"][data-side="new"]`)?.focus();
                    return;
                }
                if (key === 'line') return compose({ line: Number(node.dataset.line), side: node.dataset.side, path: patchName(info.patches[state.index]) });
                if (key === 'reply' || key === 'fix') {
                    const t = info.threads[i];
                    return compose({ path: t.path, line: t.line, threadId: t.id }, key === 'fix' ? (t.entries?.[0]?.text || '') : '');
                }
                if (key === 'finding' || key === 'remoteFix') {
                    const f = key === 'finding' ? review.findings[i] : pr.comments[i];
                    return compose({ path: f.path, line: f.line }, f.detail || f.body);
                }
                if (key === 'repair' || key === 'retest') {
                    const text = get('[data-note]').value.trim();
                    if (key === 'repair' && !text) throw new Error('请先填写或选择一条修复要求。');
                    const live = await call('diff');
                    if (!valid() || live.sourceDigest !== info.sourceDigest || live.diffDigest !== info.diffDigest) throw new Error('差异已变化，请重新核对。');
                    const location = selection ? lineInfo(selection.path, selection.line) : '';
                    return await feedback(`在原工作树 ${name} 核对当前差异。${key === 'repair' ? location + ' 修复要求为 ' + text : '核对外部保存或提交后的内容，不修改代码。'}
                        重新执行原检查和必测命令，再次查看 git_diff 并独立审查。不得自动推送或合并。`, key);
                }
                if (key === 'remote') {
                    const result = await call(key);
                    if (!valid() || result.canceled) return;
                    pr = result;
                    PivotSafeHtml.setHtml(get('[data-remote]'), showRemote(pr, info));
                    const open = pr.state === 'open' && pr.sha === info.head;
                    const uncertain = ['confirmed', 'uncertain'].includes(info.events.at(-1)?.state);
                    const blocked = !!info.blocked || info.dirty || info.needsSync || uncertain;
                    if (open) {
                        get('[data-title]').value = pr.title;
                        get('[data-body]').value = pr.body;
                    }
                    get('[data-review="close"]').disabled = !open;
                    get('[data-review="mergeRemote"]').disabled = !open || blocked
                        || pr.incomplete || pr.base !== info.primaryBranch || pr.baseSha !== info.primaryHead || pr.reviewDecision !== 'approved'
                        || !pr.checks.length || pr.checks.some(c => c.result !== 'success');
                    get('[data-review="update"]').disabled = !open || pr.oversized || blocked;
                    get('[data-review="create"]').disabled = pr.state === 'open' || blocked;
                    return;
                }
                if (key === 'conflict') {
                    conflict = await call(key, { path: info.conflicts[i] });
                    if (!valid()) return;
                    PivotSafeHtml.setHtml(get('[data-conflict]'), `<details open><summary>${esc(conflict.path)} · 基线 / 本方 / 主分支</summary>
                        ${[conflict.base, conflict.ours, conflict.theirs].map(v => `<pre>${esc(v)}</pre>`).join('')}
                        <textarea aria-label="冲突解决文本" class="form-input" data-resolution rows="10"></textarea>${button('resolve', '保存并暂存')}</details>`);
                    get('[data-resolution]').value = conflict.current;
                    return;
                }
                if (key === 'comment' && !get('[data-note]').value.trim()) throw new Error('请先填写评论内容。');
                if (key === 'commit' && !get('[data-message]').value.trim()) throw new Error('请先填写提交说明。');
                const fields = key === 'comment' ? { ...selection, text: get('[data-note]').value }
                    : key === 'resolve' ? { path: conflict.path, expectedDigest: conflict.digest, content: get('[data-resolution]').value }
                    : { threadId: info.threads[i]?.id, message: get('[data-message]').value.trim(), title: get('[data-title]')?.value,
                        body: get('[data-body]')?.value, base: info.primaryBranch, number: pr?.number, previousTitle: pr?.title, previousBody: pr?.body, eventAt: info.events.at(-1)?.at };
                const result = await call(key, fields);
                if (!valid() || result.canceled) return;
                showToast(result.requiresResolution ? '工作树存在冲突，请逐项核对。' : '操作已完成。', 'success');
                if (key === 'cleanup') return await refresh();
                await load();
            } catch (error) {
                if (valid()) showToast(error.message || '执行失败，请刷新并核对交付记录。', 'error');
            } finally { busy = false; node.disabled = false; }
        });
        try { await load(); }
        catch (error) { if (valid()) panel.textContent = error.message || '读取工作树失败，请重试。'; }
    }
    window.Pivot.exposeModule('apps.workspaceReview', { show });
}());
