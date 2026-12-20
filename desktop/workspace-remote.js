'use strict';

const { execFile } = require('node:child_process');
const os = require('node:os');

function targetFromUrl(url, provider) {
    const match = /^(?:https:\/\/|ssh:\/\/git@|git@)([a-z0-9.-]+)(?:\/|:)([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+)$/i.exec(url);
    const repo = match?.[2].replace(/\.git$/i, '');
    const host = match?.[1].toLowerCase();
    if (!repo || !['github_cli', 'gitlab_cli'].includes(provider) || !/^[a-z0-9]/.test(host)
        || repo.split('/').some(part => !/^[a-z0-9_]/i.test(part))
        || (provider === 'github_cli' && (host !== 'github.com' || repo.split('/').length !== 2))) {
        throw new Error('请在项目设置中选择匹配的远程服务，并核对 origin 仓库地址。');
    }
    return { url, host, repo, gitlab: provider === 'gitlab_cli' };
}

function cli(target, method, endpoint, body) {
    // 使用操作系统已登录的 CLI，禁止从项目目录或 Pivot 进程继承服务密钥。
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|HOME|USER|USERNAME|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles|TEMP|TMP|SystemRoot|WINDIR|LANG|XDG_CONFIG_HOME|DBUS_SESSION_BUS_ADDRESS)$/i.test(key)));
    const args = ['api', '--hostname', target.host, '--method', method, endpoint];
    if (body) args.push('--input', '-', '--header', 'Content-Type: application/json');
    return new Promise((resolve, reject) => {
        const child = execFile(target.gitlab ? 'glab' : 'gh', args, { cwd: os.homedir(), windowsHide: true,
            timeout: 30000, maxBuffer: 2 * 1024 * 1024, env: { ...env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' } },
        (error, stdout) => {
            if (!error) {
                try { return resolve(JSON.parse(stdout)); } catch (_) { /* 响应无法核实，不能登记成功。 */ }
            }
            reject(new Error(method === 'GET' ? '远程查询失败，请核对网络、CLI 安装和登录状态。'
                : '远程操作结果未确认，请先在代码托管平台核对，切勿重复提交。'));
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end(body ? JSON.stringify(body) : '');
    });
}

async function remoteStatus(target, branch, call = cli) {
    const { repo, gitlab } = target;
    const prefix = gitlab ? 'projects/' + encodeURIComponent(repo) : 'repos/' + repo;
    const source = encodeURIComponent(branch);
    const url = gitlab ? prefix + '/merge_requests?scope=all&state=all&source_branch=' + source + '&order_by=updated_at'
        : prefix + '/pulls?state=all&head=' + repo.split('/')[0] + ':' + source + '&sort=updated&direction=desc';
    const rows = await call(target, 'GET', url);
    if (!Array.isArray(rows)) throw new Error('远程请求列表格式无效。');
    const candidates = rows.filter(r => gitlab ? r.source_branch === branch && r.source_project_id === r.target_project_id
        : r.head?.ref === branch && r.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase());
    const item = candidates.find(r => ['open', 'opened'].includes(r.state)) || candidates[0];
    if (!item) return { state: 'none', checks: [], remote: target.host + '/' + repo };
    const number = gitlab ? item.iid : item.number;
    const sha = gitlab ? item.sha : item.head.sha;
    if (!Number.isSafeInteger(number) || !/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('远程提交标识无效。');
    const description = String((gitlab ? item.description : item.body) || '');
    const pr = { number, sha, body: description.slice(0, 12000), oversized: description.length > 12000 || String(item.title || '').length > 240, title: String(item.title || '').slice(0, 240), remote: target.host + '/' + repo,
        state: item.merged_at ? 'merged' : item.state === 'opened' ? 'open' : item.state,
        baseSha: gitlab ? null : item.base?.sha, base: gitlab ? item.target_branch : item.base?.ref, checks: [], reviewDecision: '', comments: [] };
    try {
        if (gitlab) {
            const path = prefix + '/merge_requests/' + number;
            const [detail, notes, approvals] = await Promise.all(['', '/discussions', '/approvals'].map(s => call(target, 'GET', path + s)));
            if (detail.sha !== sha || detail.target_branch !== pr.base) throw new Error();
            pr.baseSha = (await call(target, 'GET', prefix + '/repository/branches/' + encodeURIComponent(pr.base))).commit?.id;
            pr.incomplete = notes.length >= 20 || !!detail.has_conflicts || !!detail.draft;
            pr.reviewDecision = approvals.approved && approvals.approved_by?.length ? 'approved' : 'pending';
            pr.comments = notes.flatMap(d => d.notes || []).filter(n => !n.system && n.position).slice(0, 40)
                .map(n => ({ path: n.position.new_path, line: n.position.new_line, body: String(n.body).slice(0, 1000), resolved: n.resolved }));
            const pipeline = detail.head_pipeline;
            if (pipeline?.sha === sha && Number.isSafeInteger(pipeline.id)) {
                const jobs = await call(target, 'GET', prefix + '/pipelines/' + pipeline.id + '/jobs?per_page=100');
                pr.incomplete ||= jobs.length >= 100;
                pr.checks = [{ name: '流水线', result: pipeline.status }, ...jobs.map(j => ({ name: j.name, result: j.status, detail: String(j.failure_reason || '').slice(0, 360) }))];
            }
        } else {
            const [runs, status, reviews, notes] = await Promise.all(['/commits/' + sha + '/check-runs?per_page=100',
                '/commits/' + sha + '/status?per_page=100', '/pulls/' + number + '/reviews?per_page=100',
                '/pulls/' + number + '/comments?per_page=100'].map(s => call(target, 'GET', prefix + s)));
            pr.checks = runs.check_runs.map(c => ({ name: c.name, result: c.conclusion || c.status, detail: String(c.output?.title || c.output?.summary || '').slice(0, 360) }))
                .concat(status.statuses.map(c => ({ name: c.context, result: c.state, detail: String(c.description || '').slice(0, 360) })));
            const decisions = new Map();
            for (const r of reviews) if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) decisions.set(r.user?.id, r);
            const latest = [...decisions.values()];
            pr.reviewDecision = latest.some(r => r.state === 'CHANGES_REQUESTED') ? 'changes_requested'
                : latest.some(r => r.state === 'APPROVED' && r.commit_id === sha) ? 'approved' : 'pending';
            pr.comments = notes.filter(n => n.commit_id === sha && n.line).slice(0, 40)
                .map(n => ({ path: n.path, line: n.line, body: String(n.body).slice(0, 1000) }));
            pr.incomplete = !!item.draft || !Number.isInteger(runs.total_count) || runs.total_count > runs.check_runs.length
                || status.total_count > status.statuses.length || status.statuses.length >= 100 || reviews.length >= 100 || notes.length >= 100;
        }
    } catch (_) { pr.incomplete = true; }
    return pr;
}

async function updateRemote(target, action, input, branch, head, call = cli, validate) {
    const pr = await remoteStatus(target, branch, call);
    const { repo, gitlab } = target;
    const path = gitlab ? 'projects/' + encodeURIComponent(repo) + '/merge_requests' : 'repos/' + repo + '/pulls';
    const create = action === 'create';
    if (create ? pr.state === 'open' : pr.number !== input.number || pr.state !== 'open' || pr.sha !== head) {
        throw new Error('远程请求与当前提交不符，请刷新并核对分支。');
    }
    if (action === 'update' && (pr.oversized || input.previousTitle !== pr.title || input.previousBody !== pr.body)) {
        throw new Error('远程标题、说明已变化或超过编辑上限，请到托管平台核对。');
    }
    if (!create && action !== 'close' && input.base !== pr.base) throw new Error('远程目标分支已变化，请核对后重新操作。');
    if (action === 'mergeRemote') {
        if (pr.incomplete || pr.reviewDecision !== 'approved' || !pr.checks.length || !pr.baseSha || input.primaryHead !== pr.baseSha
            || pr.checks.some(check => check.result !== 'success')) {
            throw new Error('远程合并要求基线一致、请求已批准、检查完整且全部成功。请先处理阻塞项。');
        }
        await validate?.();
        const response = await call(target, 'PUT', path + '/' + pr.number + '/merge', { sha: head });
        if (gitlab ? response.state !== 'merged' : response.merged !== true) throw new Error('合并结果未确认，请到代码托管平台核对。');
        return { number: pr.number, merged: true };
    }
    const data = action === 'close' ? (gitlab ? { state_event: 'close' } : { state: 'closed' })
        : gitlab ? { title: input.title, description: input.body, target_branch: input.base, ...(create ? { source_branch: branch } : {}) }
            : { title: input.title, body: input.body, base: input.base, ...(create ? { head: branch } : {}) };
    await validate?.();
    const result = await call(target, create ? 'POST' : gitlab ? 'PUT' : 'PATCH', path + (create ? '' : '/' + pr.number), data);
    const id = gitlab ? result.iid : result.number;
    if (!Number.isSafeInteger(id) || (!create && id !== pr.number) || (gitlab ? result.sha : result.head?.sha) !== head
        || (action === 'close' ? result.state !== 'closed' : !['open', 'opened'].includes(result.state))) {
        throw new Error('未取得匹配的远程回执，请先核对托管平台。');
    }
    return { number: id, state: result.state, url: 'https://' + target.host + '/' + repo + (gitlab ? '/-/merge_requests/' : '/pull/') + id };
}

module.exports = { targetFromUrl, remoteStatus, updateRemote };
