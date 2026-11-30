/* 应用服务配置目录，复用各服务既有配置和测试入口。 */
/* global API_BASE, apiFetch, PivotSafeHtml, escapeHtml, isSuperAdminUser, showToast */
(function () {
    'use strict';
    const byId = id => document.getElementById(id);
    let settings = {}, sequence = 0, controller = null;
    const active = () => byId('tab-content-app-services') && !byId('tab-content-app-services').classList.contains('hidden') && !byId('admin-container')?.classList.contains('hidden');
    const account = () => window.Pivot?.legacy?.currentUser?.id;
    function ocrCard() {
        const ocr = settings.ocrConfig || {}, engine = settings.ocrEngineStatus?.http, vl = settings.ocrVlStatus;
        const ready = engine ? engine.available === true : null, manager = isSuperAdminUser();
        const address = manager ? ocr.serviceUrl || '未配置服务地址' : ocr.configured || ocr.serviceUrl ? '********' : '未配置服务地址';
        const status = ready === true ? '服务可用' : ready === false ? '服务未就绪，请测试连接或检查运行状态' : '已保存的连接将在识别时使用';
        const vlConfigured = Boolean(ocr.vlServiceUrl || ocr.vlConfigured || vl?.configured);
        const vlReady = vlConfigured && vl && vl.configured ? vl.available === true : null;
        const vlAddress = manager ? ocr.vlServiceUrl || '未配置服务地址' : vlConfigured ? '********' : '未配置服务地址';
        const vlBadge = !vlConfigured ? '未配置' : vlReady === true ? '可用' : vlReady === false ? '未就绪' : '已配置';
        const vlStatus = !vlConfigured
            ? '文档解析（VL）未配置'
            : vlReady === true
                ? '文档解析（VL）可用'
                : vlReady === false
                    ? '文档解析（VL）未就绪，请测试连接或检查运行状态'
                    : '文档解析（VL）已配置';
        return `<article class="retrieval-model-service-card ${ready === true ? 'is-ready' : ready === false ? 'is-warning' : ''}">
            <strong>OCR识别服务</strong><span title="${escapeHtml(address)}">${escapeHtml(address)}</span><small data-ocr-status-text title="${escapeHtml(status)}">${escapeHtml(status)}</small>
            <div class="ocr-vl-service-row ${vlReady === true ? 'is-ready' : vlReady === false ? 'is-warning' : ''}" data-ocr-vl-card>
                <div class="ocr-vl-service-head"><strong>文档解析（VL）</strong><em class="ocr-vl-status-badge" data-ocr-vl-badge>${escapeHtml(vlBadge)}</em></div>
                <span title="${escapeHtml(vlAddress)}">${escapeHtml(vlAddress)}</span>
                <small data-ocr-vl-status-text title="${escapeHtml(vlStatus)}">${escapeHtml(vlStatus)}</small>
            </div>
            <div class="retrieval-model-service-actions">${manager ? `<button class="btn-secondary" type="button" data-retrieval-model-test="ocr">测试</button>${vlConfigured ? '<button class="btn-secondary" type="button" data-retrieval-model-test="ocr-vl">测试 VL</button>' : ''}<button class="btn-secondary" type="button" data-retrieval-model-config-open="ocr">配置</button>` : '<small>由系统admin账号统一维护</small>'}</div></article>`;
    }
    const services = [
        { id: 'ocr', name: '文字识别 OCR', description: '扫描材料、图片和文档识别共用。', render: ocrCard },
        { id: 'speech', name: '语音识别', description: '语音输入与实时语音共用。', render: () => window.Pivot.moduleApi('settings.speech', {}).renderCard?.(settings.speechConfig) || '' },
        { id: 'ppt-master', name: 'PPT Master', description: '完整PPT制作、原稿编辑和页面视频；标准制作可独立使用。', render: () => window.Pivot.moduleApi('settings.pptMaster', {}).renderCard?.(settings.pptMasterConfig) || '' }
    ];
    function render(value = settings) {
        if (!active()) return;
        const target = byId('application-services-body');
        for (const service of services) {
            let entry = target.querySelector(`[data-application-service="${service.id}"]`);
            const fresh = !entry;
            if (!entry) { entry = document.createElement('section'); entry.className = 'settings-service-entry'; entry.dataset.applicationService = service.id; target.appendChild(entry); }
            if (fresh || (service.id === 'ocr' ? value.ocrConfig || value.ocrEngineStatus || Object.hasOwn(value, 'ocrVlStatus') : service.id === 'speech' ? value.speechConfig : value.pptMasterConfig)) {
                PivotSafeHtml.setHtml(entry, `<h4>${escapeHtml(service.name)}</h4><p class="model-modal-desc">${escapeHtml(service.description)}</p>${service.render()}`);
            }
        }
        window.Pivot.legacy.bindEmbeddingModalEvents?.();
        if (value.speechConfig) void window.Pivot.moduleApi('settings.speech', {}).refreshStatus?.();
    }
    function renderFromSettings(value = {}) {
        settings = { ...settings, ...value };
        if (value.ocrConfig) window.Pivot.ocrConfig = value.ocrConfig;
        if (Object.hasOwn(value, 'ocrEngineStatus')) window.Pivot.ocrEngineStatus = value.ocrEngineStatus;
        render(value);
    }

    async function saveOcrSettings(button, close) {
        const status = byId('setting-ocr-save-status');
        const setStatus = (message, tone) => {
            if (!status) return;
            status.className = `model-modal-desc retrieval-config-status ${tone}`;
            status.textContent = message;
        };
        const serviceUrl = byId('setting-ocr-service-url').value.trim();
        const vlServiceUrl = byId('setting-ocr-vl-service-url')?.value.trim() || '';
        const label = button.textContent;
        button.disabled = true;
        button.textContent = '保存中…';
        setStatus('正在保存 OCR 服务地址…', 'is-loading');
        let saved;
        try {
            const response = await apiFetch(`${API_BASE}/settings/ocr`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serviceUrl, vlServiceUrl }) });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.settings) throw new Error(data.error || 'OCR 服务保存失败，请重试。');
            saved = data.settings;
        } catch (error) {
            const message = error.code === 'CLIENT_REQUEST_TIMEOUT'
                ? '保存请求超时，请刷新应用服务确认地址是否已保存。'
                : error.message || 'OCR 服务保存失败，请重试。';
            setStatus(message, 'is-error');
            showToast(message, 'error');
            return;
        } finally {
            button.disabled = false;
            button.textContent = label;
        }
        const ocrEngineStatus = saved.serviceUrl === window.Pivot.ocrConfig?.serviceUrl ? window.Pivot.ocrEngineStatus : null;
        const ocrVlStatus = saved.vlServiceUrl === window.Pivot.ocrConfig?.vlServiceUrl ? settings.ocrVlStatus : null;
        if (status) status.textContent = '';
        close();
        showToast('OCR 识别服务配置已保存', 'success');
        renderFromSettings({ ocrConfig: saved, ocrEngineStatus, ocrVlStatus });
    }
    function leave() { ++sequence; controller?.abort(); controller = null; }
    async function load() {
        leave(); const requestId = sequence, owner = account(); controller = new AbortController(); const signal = controller.signal;
        const panel = byId('tab-content-app-services'); if (!panel) return;
        settings = {};
        const loading = document.createElement('p'); loading.id = 'application-services-loading'; loading.className = 'model-modal-desc'; loading.textContent = '正在读取应用服务配置…';
        byId('application-services-body').replaceChildren(loading);
        if (!panel.dataset.boundApplicationServices) {
            panel.dataset.boundApplicationServices = '1';
            byId('application-services-refresh').addEventListener('click', () => void window.Pivot.legacy.loadTabData?.('app-services'));
        }
        const current = () => requestId === sequence && owner === account() && active();
        try {
            const capabilities = apiFetch(`${API_BASE}/apps/ocr/capabilities`, { signal, cache: 'no-store' }).then(result => result.ok ? result.json() : null).catch(() => null);
            const response = await apiFetch(`${API_BASE}/settings`, { signal, cache: 'no-store' });
            const data = await response.json(); if (!response.ok) throw new Error(data.error || '应用服务配置读取失败，请重试。');
            if (!current()) return;
            settings = {};
            byId('application-services-loading')?.remove();
            renderFromSettings(data);
            const status = await capabilities;
            const engine = status?.capabilities?.engine;
            const vl = status?.capabilities?.modes?.document_vl || null;
            if (current() && engine && settings.ocrConfig?.serviceUrl === data.ocrConfig?.serviceUrl) {
                renderFromSettings({ ocrEngineStatus: { http: engine }, ocrVlStatus: vl });
            }
        } catch (error) { if (!signal.aborted && current()) throw error; }
    }
    function updateOcrCardStatus(documentVl, isReady, statusText = '') {
        if (documentVl) {
            const vlRow = document.querySelector('[data-ocr-vl-card]');
            if (!vlRow) return;
            vlRow.classList.toggle('is-ready', isReady);
            vlRow.classList.toggle('is-warning', !isReady);
            const badge = vlRow.querySelector('[data-ocr-vl-badge]');
            if (badge) badge.textContent = isReady ? '可用' : '未就绪';
            const statusSmall = vlRow.querySelector('[data-ocr-vl-status-text]');
            if (statusSmall && statusText) {
                statusSmall.textContent = statusText;
                statusSmall.title = statusText;
            }
            return;
        }
        const card = document.querySelector('[data-retrieval-model-test="ocr"]')?.closest('.retrieval-model-service-card');
        if (!card) return;
        card.classList.toggle('is-ready', isReady);
        card.classList.toggle('is-warning', !isReady);
        const statusSmall = card.querySelector('[data-ocr-status-text]') || card.querySelector('small');
        if (statusSmall && statusText) {
            statusSmall.textContent = statusText;
            statusSmall.title = statusText;
        }
    }
    window.Pivot.exposeModule('settings.applicationServices', { load, leave, renderFromSettings, saveOcrSettings, updateOcrCardStatus });
})();
