import { scene } from './sandbox-model-construction.mjs';
import { nodeTitle, patchSummary } from './sandbox-model-scene-editor.mjs';
import { showChanges } from './sandbox-model-changes.mjs';
import { names } from './geometry.mjs';

const el = id => document.getElementById(id);

function prompts(node, count, tour) {
    if (count > 1) return [['一起移动', '将选中的所有对象沿 X 轴平移 5，保持相对位置'], ['建立分组', '将选中的对象放入一个新分组']];
    if (!node) return [['安装底板', '创建一块宽 80、深 48、高 16 的底板，中心开直径 24 的通孔'],
        ['园区漫游', '创建带湖泊、森林和办公楼的园区草模，航拍 6 秒，720p'],
        ['双人访谈', '临江会客厅，女主持与男嘉宾双人访谈，缓慢推进，720p，6 秒']];
    const options = node.type === 'Group' ? [[node.visible === false ? '显示分组' : '隐藏分组', (node.visible === false ? '显示' : '隐藏') + '当前分组']]
        : scene.cast.includes(node.model) ? [['微笑', '将选中人物的表情调整为微笑'], ['挥手', '让选中人物向观众挥手，视线朝前'],
            ['讲解', '让选中人物做讲解手势并启用口型，保留已有对白标记']]
        : scene.external(node) ? [['调整位置', '将选中对象沿 X 轴平移 2'], ['调整角度', '将选中对象绕 Z 轴旋转 30 度']]
        : [['修改尺寸', '将选中构件高度增加 20%，保留其他参数'], ['金属材质', '将选中构件改为银色拉丝钢，金属度 0.85'],
            ['阵列', '将选中构件沿 X 方向排列 4 次，间距为当前宽度的 1.5 倍']];
    return [...options, ['灯光', '采用摄影棚环境贴图和柔和灯光，开启柔和阴影'], [tour ? '调整运镜' : '环绕漫游', tour
        ? '将漫游时间改为 8 秒，保留现有路线' : '设置 6 秒环绕漫游，720p，24 帧每秒']];
}

export function assistantPanel({ action, current, update, remote, send, save, paint, applyEdits, status, resize, open, choose, play, capture }) {
    const field = el('instruction'), log = el('conversation');
    let history = [], proposal, waiting, queued, drawing = false, lastScope, failedText;
    function feedback(text = '', error = false) {
        const box = el('assistant-feedback');
        box.textContent = text;
        box.hidden = !text;
        box.toggleAttribute('data-error', error);
        if (text) status(text, error);
    }
    function message(role, content) {
        const item = document.createElement('p');
        const who = document.createElement('strong');
        who.textContent = role === 'user' ? '我' : role === 'assistant' ? '助手' : '状态';
        item.className = role;
        item.append(who, document.createTextNode(content));
        log.append(item);
        while (log.childElementCount > 24) log.firstElementChild.remove();
        log.parentElement.scrollTop = log.parentElement.scrollHeight;
        log.scrollTop = log.scrollHeight;
    }
    function fill(text) {
        field.value = text;
        resize();
        field.focus();
    }
    function scope({ model, selected, ids, project, dirty }) {
        const node = model?.nodes[selected];
        const title = node ? nodeTitle(node, selected, names) : '空白场景';
        const revision = project?.revision ? '第 ' + project.revision + ' 版' : '尚未保存';
        const state = proposal ? (proposal.originalShown ? '原模型' : '待确认') : dirty ? '有手动改动' : project?.revision ? '已保存' : '';
        el('assistant-target').textContent = !model ? '本地模型' : (ids.length > 1 ? '已选 ' + ids.length + ' 项 · 主对象 ' : '') + title;
        el('assistant-context').textContent = !model ? '导入的网格只在本机编辑，不会发送给助手。'
            : [revision, state, model.nodes.length + ' 个节点', node?.dimensions?.join(' × '), model.unit === 'unit' ? '' : model.unit,
                node?.location && '位置 ' + node.location.join('，')].filter(Boolean).join(' · ');
        const key = [node?.id, node?.visible, node?.model, ids.length, !!model?.tour, !!model].join('|');
        if (key === lastScope) return;
        lastScope = key;
        const group = el('quick-prompts');
        group.replaceChildren();
        if (!model) return;
        for (const [name, text] of prompts(node, ids.length, model.tour)) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'btn-secondary';
            button.textContent = name;
            button.title = text;
            button.onclick = () => {
                const next = field.value ? field.value + '\n' + text : text;
                if (next.length > field.maxLength) return feedback('要求过长，请先精简输入。', true);
                fill(next);
                field.dispatchEvent(new Event('input'));
            };
            group.append(button);
        }
    }
    function sync(locked) {
        const data = current();
        const block = locked || drawing;
        scope(data);
        const unavailable = !data.model || !!proposal?.originalShown;
        el('assistant-choose').disabled = !data.ids.length || block || !!proposal?.originalShown;
        el('submit-ai').disabled = block || unavailable;
        el('submit-ai').hidden = !!waiting;
        el('stop-ai').hidden = !waiting;
        el('save-and-ask').hidden = !data.model || !!proposal || (!data.dirty && !!data.project);
        el('save-and-ask').disabled = block;
        el('retry-ai').hidden = !failedText || field.value.trim() !== failedText;
        el('retry-ai').disabled = block || unavailable;
        field.disabled = !data.model;
        el('quick-prompts').hidden = unavailable || !!waiting;
        el('pending-patch').hidden = !proposal;
        el('preview-badge').hidden = !proposal;
        if (!proposal) return;
        const original = proposal.originalShown;
        el('preview-badge').textContent = original ? '原模型 · 返回建议' : proposal.preview ? '建议预览 · 未保存' : '建议待确认';
        el('compare-patch').hidden = !proposal.preview;
        el('compare-patch').textContent = original ? '返回建议预览' : '对比原模型';
        const route = proposal.preview?.parameters.tour;
        const cast = proposal.preview && scene.visible(proposal.preview.parameters).some(n => scene.cast.includes(n.model));
        el('preview-route').hidden = original || !route && !cast || data.restricted;
        el('preview-route').textContent = route ? '预览运镜' : '预览表演';
        el('apply-patch').textContent = (data.project?.revision ? '应用并保存' : '确认创建') + '（' + proposal.patch.operationCount + ' 步）';
        for (const id of ['apply-patch', 'discard-patch', 'refine-patch', 'compare-patch', 'preview-route', 'preview-badge']) {
            el(id).disabled = block || (original && id === 'apply-patch');
        }
    }
    async function ask(withSave = false) {
        const instruction = field.value.trim();
        if (!instruction) { field.focus(); return feedback('请先输入建模要求。', true); }
        if (current().locked || !current().model || waiting || proposal?.originalShown) return;
        await applyEdits();
        const { model, ids, selected, project, revision, dirty, locked } = current();
        if (locked || !model || waiting) return;
        if (dirty || !project) {
            if (!withSave) return feedback('请先保存手动改动，或点击“保存并发送”。', true);
            queued = { instruction, revision };
            feedback('保存成功后将发送本次要求…');
            save();
            return;
        }
        failedText = null;
        waiting = instruction;
        remote('assistant', { instruction, revision, projectId: project.id, baseRevision: project.revision,
            selectedId: model.nodes[selected]?.id ?? null, selectedIds: ids.length > 1 ? ids : undefined,
            pendingPatch: proposal?.patch, history: history.slice(-6).map(item => ({ ...item, content: item.content.slice(0, 500) })) });
        message('user', instruction);
        field.value = '';
        resize();
        feedback(proposal ? '正在继续调整当前预览…' : '正在生成建模建议…');
    }
    function failure(text) {
        if (waiting) {
            failedText = waiting;
            if (!field.value.trim()) fill(waiting);
            waiting = null;
        }
        queued = null;
        feedback(text, true);
        update();
    }
    async function draw(fn) {
        drawing = true;
        update();
        try { await fn(); }
        catch (error) { failure(error.message || '无法生成预览，请调整参数后重试。'); }
        finally { drawing = false; update(); }
    }
    async function receive({ revision, value, instruction }) {
        if (instruction) {
            waiting = instruction;
            message('user', instruction);
        }
        const data = current();
        if (revision !== data.revision || !data.model || data.dirty || value.patch && value.patch.baseRevision !== data.project?.revision) {
            return failure('场景已变化，未应用较早的建议。请按当前模型重试。');
        }
        const prompt = waiting;
        await draw(async () => {
            if (value.patch) {
                const original = proposal?.original || { ...data, camera: capture() };
                const preview = value.preview;
                if (preview) {
                    const next = scene.validate(preview.parameters);
                    const keep = data.ids.filter(id => next.nodes.some(n => n.id === id));
                    const ids = keep.length > 1 ? keep : [preview.selectedId || keep[0] || next.nodes[0]?.id].filter(Boolean);
                    await paint(next, ids, original);
                }
                proposal = { original, patch: value.patch, preview, priorHistory: proposal?.priorHistory || history.slice() };
                el('patch-summary').textContent = patchSummary(original.model, value.patch, names);
                showChanges(el('patch-diff'), original.model, preview?.parameters);
            }
            if (prompt) history.push({ role: 'user', content: prompt });
            history.push({ role: 'assistant', content: value.answer });
            history = history.slice(-6);
            waiting = null;
            message('assistant', value.answer);
            feedback(!value.patch ? (proposal ? '仍保留上轮预览。' : '已收到助手回复。')
                : value.preview ? '正在预览，继续输入可调整。确认后保存一个新版本。' : '未提供画面预览，请核对操作后确认。');
        });
    }
    async function compare() {
        if (!proposal?.preview || drawing) return;
        await draw(async () => {
            const { original, preview, originalShown } = proposal;
            if (!originalShown) proposal.ids = current().ids;
            await paint(originalShown ? preview.parameters : original.model, originalShown ? proposal.ids : original.ids, original);
            proposal.originalShown = !originalShown;
            feedback(originalShown ? '已返回建议预览。' : '正在查看原模型，返回预览后可继续修改。');
        });
    }
    action('submit-ai', () => ask());
    action('save-and-ask', () => ask(true));
    action('retry-ai', () => ask());
    action('stop-ai', () => send('stop-ai'));
    action('assistant-choose', choose);
    action('compare-patch', compare);
    action('preview-route', () => play(proposal.preview.parameters.tour
        || { points: [], height: 720, sky: 'day', seconds: 6, fps: 24 }));
    action('preview-badge', async () => { open(); if (proposal?.originalShown) await compare(); });
    action('refine-patch', async () => {
        if (proposal?.originalShown) await compare();
        field.focus();
    });
    action('discard-patch', () => draw(async () => {
        const { original, originalShown, preview, priorHistory } = proposal;
        if (preview && !originalShown) await paint(original.model, original.ids, original);
        proposal = null;
        history = priorHistory;
        failedText = null;
        message('note', '已放弃本次建议。');
        feedback('已放弃建议，原场景未变。');
    }));
    action('apply-patch', () => {
        const { revision, project, dirty } = current();
        if (!proposal || proposal.original.revision !== revision || dirty || proposal.originalShown) return failure('场景已变化，请核对当前版本。');
        remote('patch', { patch: proposal.patch, revision, projectId: project.id });
        feedback('正在校验并保存建议…');
    });
    field.oninput = () => { resize(); el('retry-ai').hidden = !failedText || field.value.trim() !== failedText; };
    field.onkeydown = event => {
        if (event.key === 'Enter' && !event.isComposing && !event.shiftKey) { event.preventDefault(); el('submit-ai').click(); }
    };
    return {
        sync, receive, failure,
        get proposal() { return proposal; },
        get drawing() { return drawing; },
        get sending() { return !!waiting || !!queued; },
        saved(changed) {
            if (!queued) return;
            if (changed || queued.revision !== current().revision || queued.instruction !== field.value.trim()) {
                failure('已保存，输入或画布已变化，请核对后重新发送。');
            } else queued.ready = true;
        },
        idle() {
            if (queued?.ready) {
                queued = null;
                void ask().catch(error => failure(error.message));
            }
        },
        committed(version) {
            proposal = null;
            const text = '补丁已保存为第 ' + version + ' 版。撤销后保存可恢复。';
            if (history.length) history[history.length - 1].content = '已确认保存至第 ' + version + ' 版。' + history[history.length - 1].content;
            message('note', '已保存为第 ' + version + ' 版。');
            feedback(text);
        },
        reset() {
            proposal = waiting = queued = failedText = null;
            history = [];
            log.replaceChildren();
            field.value = '';
            feedback();
        }
    };
}
