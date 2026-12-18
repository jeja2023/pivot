/* 三维文件由隔离页直接选取，宿主页只接收受控导出和关闭请求。 */
(function (scope) {
    'use strict';
    function mount(content, signal, active, close) {
        const token = Array.from(scope.crypto.getRandomValues(new Uint32Array(4))).join('-');
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.title = '三维建模预览与编辑';
        const current = () => active() && content.contains(frame) && frame.isConnected;
        const theme = ['dark-mode', 'light-mode'].find(item => document.body.classList.contains(item)) || '';
        const html = scope.Pivot.moduleApi('chat.sandboxOffline').buildOfflineSandboxDocument(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<link rel="stylesheet" href="/common/sandbox-assets/model/theme.css">
<link rel="stylesheet" href="/common/sandbox-assets/model/viewer.css">
</head><body class="${theme}">
<main>
    <section aria-label="三维视图">
        <div class="view-actions">
            <button type="button" class="btn-secondary" id="fit">复位视角</button>
            <button type="button" class="btn-secondary" id="wire" aria-pressed="false">线框</button>
            <button type="button" class="btn-secondary" id="grid" aria-pressed="true">网格</button>
        </div>
        <div id="viewport"><canvas tabindex="0" aria-label="三维视图，方向键旋转，加减键缩放"></canvas></div>
        <div class="view-details"><strong id="model-name">正在加载模型…</strong><span id="stats"></span></div>
    </section>
    <aside aria-label="模型设置">
        <div class="settings">
            <button type="button" class="btn-secondary" id="open">打开本地模型</button>
            <input type="file" hidden id="file" accept=".glb,.gltf,.obj,.stl,.ply">
            <p>支持 GLB、内嵌 glTF、OBJ、STL 和 PLY。限静态网格，最多 16 MiB、30 万个三角面。</p>
            <fieldset>
                <legend>参数建模</legend>
                <label>主体<select class="form-input" id="shape"><option value="box">长方体</option><option value="round">圆柱体</option></select></label>
                <div class="pair">
                    <label><span id="width-label">宽度</span><input class="form-input" id="width" type="number" min="1" max="10000" value="80" step="any"></label>
                    <label id="depth-field">深度<input class="form-input" id="depth" type="number" min="1" max="10000" value="48" step="any"></label>
                    <label>高度<input class="form-input" id="height" type="number" min="1" max="10000" value="16" step="any"></label>
                    <label id="diameter-field">工具直径<input class="form-input" id="diameter" type="number" min="0.1" max="10000" value="24" step="any"></label>
                </div>
                <label>圆柱工具<select class="form-input" id="operation">
                    <option value="subtract">贯穿孔（差集）</option><option value="add">凸台（并集）</option>
                    <option value="intersect">保留相交体（交集）</option><option value="none">无</option>
                </select></label>
                <button type="button" class="btn-secondary" id="generate">按参数生成</button>
                <p>生成会替换当前模型。尺寸采用模型单位。</p>
            </fieldset>
            <fieldset>
                <legend>调整当前模型</legend>
                <div class="pair">
                    <label>缩放倍数<input class="form-input" id="scale" type="number" min="0.01" max="100" value="1" step="any"></label>
                    <label>竖轴旋转（度）<input class="form-input" id="angle" type="number" min="-360" max="360" value="0" step="any"></label>
                </div>
                <button type="button" class="btn-secondary" id="transform">应用调整</button>
            </fieldset>
        </div>
        <div class="download">
            <select aria-label="导出格式" class="form-input" id="format">
                <option value="glb">GLB 模型</option><option value="gltf">glTF 模型</option><option value="obj">OBJ 网格</option>
                <option value="stl">STL 网格</option><option value="ply">PLY 网格</option><option value="usdz">USDZ 模型</option>
            </select>
            <button type="button" class="btn-primary" id="save" disabled>导出模型</button>
        </div>
    </aside>
</main>
<footer id="status" role="status" aria-live="polite">正在准备三维视图…</footer>
<script type="module">
    import('/common/sandbox-assets/model/viewer.mjs').catch(() => {
        document.getElementById('status').textContent = '三维组件加载失败，请关闭后重试，或检查站点资源是否完整。';
    });
</script></body></html>`, { origin: scope.location.origin, exportToken: token }).html;
        let delivered = false;
        const timer = scope.setTimeout(() => {
            if (current() && !delivered) content.textContent = '三维预览启动超时，请关闭后重试。';
        }, 20000);
        signal.addEventListener('abort', () => scope.clearTimeout(timer), { once: true });
        scope.addEventListener('message', event => {
            if (!current() || event.source !== frame.contentWindow || event.origin !== 'null' || event.data?.token !== token) return;
            if (event.data.type === 'pivot-model-close') return close();
            if (delivered || event.data.type !== 'pivot-sandbox-ready') return;
            delivered = true;
            scope.clearTimeout(timer);
            frame.contentWindow.postMessage({ type: 'pivot-sandbox-load', token, html }, '*');
        }, { signal });
        scope.Pivot.moduleApi('chat.sandboxDelivery').bindFrame(frame, token, current);
        frame.src = '/common/sandbox-runner.html#' + token;
        content.replaceChildren(frame);
    }

    let session = null;
    function suspend() {
        if (!session) return false;
        session.controller.abort();
        session.content.replaceChildren();
        session.content.classList.add('hidden');
        session = null;
        return true;
    }

    function show() {
        const content = document.getElementById('modeling-3d-view');
        const api = scope.Pivot.moduleApi('workspaces.apps');
        const available = scope.Pivot.moduleApi('apps.availability');
        const owner = scope.Pivot.legacy.currentUser?.id;
        if (!content || !owner || !available.isEnabled('modeling-3d')) throw new Error('三维建模暂不可用，请刷新应用中心。');
        if (session?.content === content && session.owner === owner && !content.classList.contains('hidden')) return;
        suspend();
        session = { owner, content, controller: new AbortController() };
        const { signal } = session.controller;
        const active = () => !signal.aborted && document.body.dataset.activeWorkspace === 'apps'
            && owner === scope.Pivot.legacy.currentUser?.id && available.isEnabled('modeling-3d');
        const back = document.getElementById('apps-back-btn');
        const close = () => { if (active()) back?.click(); };
        const options = { signal };
        scope.addEventListener('pagehide', suspend, options);
        document.addEventListener('pivot:app-shown', () => {
            if (owner !== scope.Pivot.legacy.currentUser?.id) suspend();
        }, options);
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !event.defaultPrevented) close();
        }, options);
        for (const sibling of content.parentElement.children) {
            if (sibling !== content && sibling.id.endsWith('-view')) sibling.classList.add('hidden');
        }
        content.classList.remove('hidden');
        back?.classList.remove('hidden');
        api.setAppsTitle('三维建模', '文件仅在本机处理。离开前请先导出模型。');
        api.setStoredAppsActiveApp('modeling-3d');
        mount(content, signal, active, close);
        back?.focus();
    }

    scope.Pivot.exposeModule('apps.modeling3d', { show, suspend });
})(window);
