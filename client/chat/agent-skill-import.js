/* 技能单文件导入：先核对内容和工具，再沿用现有个人发布门禁。 */
/* global API_BASE, apiFetch */
(() => {
    let bound = false;
    let proposal = null;
    let sourceText = '';
    let bundledResources = [];
    let sourceFileName = '';
    let templateId = '';
    let templateToolNames = null;
    let draftId = '';
    let stage = '';
    let preparedSnapshot = '';
    let publishAttempted = false;
    let creationAttempted = false;
    let busy = false;
    let toolsGeneration = 0;
    let fileGeneration = 0;
    let toolsFingerprint = '';
    let toolsLoading = null;
    let cachedTools = [];
    let modalSelected = new Set();
    function updateToolsPreview() {
        const preview = document.getElementById('agent-skill-tools-tags-preview');
        const badge = document.getElementById('agent-skill-tools-count-badge');
        const sel = document.getElementById('agent-skill-import-tools');
        if (!preview) return;
        const selected = sel ? [...sel.selectedOptions].map(o => o.value) : [];
        if (badge) { badge.hidden = !selected.length; badge.textContent = selected.length ? `已选 ${selected.length}` : ''; badge.className = 'agent-skill-tools-badge' + (selected.length ? ' has-selection' : ''); }
        if (!selected.length) { PivotSafeHtml.setHtml(preview, '<span class="agent-skill-tools-empty-hint">暂未选择工具（点击左侧按钮配置）</span>'); return; }
        PivotSafeHtml.setHtml(preview, selected.map(function(name) {
            const tool = cachedTools.find(function(t) { return t.name === name; });
            const label = tool ? (tool.title || tool.name) : name;
            return `<span class="agent-skill-tool-tag" title="${name}"><span>${label}</span><button type="button" class="btn-secondary agent-skill-tool-tag-remove" data-tool-name="${name}" aria-label="移除 ${label}">×</button></span>`;
        }).join(''));
        preview.querySelectorAll('.agent-skill-tool-tag-remove').forEach(btn => { btn.addEventListener('click', e => { e.stopPropagation(); const sel2 = document.getElementById('agent-skill-import-tools'); if (sel2) { const opt = sel2.querySelector(`option[value="${btn.dataset.toolName}"]`); if (opt) opt.selected = false; } modalSelected.delete(btn.dataset.toolName); updateToolsPreview(); invalidate(); }); });
    }
    function updateModalSummary() {
        const el = document.getElementById('agent-skill-tools-selected-summary');
        if (el) el.textContent = modalSelected.size ? `已选 ${modalSelected.size} 个工具` : '未选择工具';
        const count = document.getElementById('agent-skill-tools-modal-count');
        if (count) count.textContent = `已选 ${modalSelected.size} / ${cachedTools.length}`;
    }
    function renderToolsGrid(filter) {
        const grid = document.getElementById('agent-skill-tools-grid');
        if (!grid) return;
        const q = (filter || '').trim().toLowerCase();
        const visible = cachedTools.filter(t => !q || (t.name || '').toLowerCase().includes(q) || (t.title || '').toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q));
        if (!visible.length) { PivotSafeHtml.setHtml(grid, '<p class="agent-skill-tools-modal-empty">没有匹配的工具</p>'); return; }
        PivotSafeHtml.setHtml(grid, visible.map(t => { const isSel = modalSelected.has(t.name); return `<label class="agent-skill-tool-card${isSel ? ' is-selected' : ''}"><input type="checkbox" class="agent-skill-tool-checkbox" value="${t.name}"${isSel ? ' checked' : ''}><div class="agent-skill-tool-card-content"><div class="agent-skill-tool-card-head"><strong>${t.title || t.name}</strong>${t.approvalRequired ? '<span class="agent-skill-tool-badge-approval">需审批</span>' : ''}</div><div class="agent-skill-tool-card-name">${t.name}</div>${t.description ? `<div class="agent-skill-tool-card-desc">${t.description}</div>` : ''}</div></label>`; }).join(''));
        grid.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.addEventListener('change', () => { if (cb.checked) modalSelected.add(cb.value); else modalSelected.delete(cb.value); const card = cb.closest('.agent-skill-tool-card'); if (card) card.classList.toggle('is-selected', cb.checked); updateModalSummary(); }); });
    }
    function setToolsModalVisibility(visible) {
        const modal = document.getElementById('agent-skill-tools-modal');
        if (!modal) return;
        if (visible) {
            const sel = document.getElementById('agent-skill-import-tools');
            modalSelected = new Set(sel ? [...sel.selectedOptions].map(o => o.value) : []);
            modal.classList.remove('hidden');
            renderToolsGrid(document.getElementById('agent-skill-tools-filter')?.value || '');
            updateModalSummary();
        } else { modal.classList.add('hidden'); }
    }
    function confirmToolsSelection() {
        const sel = document.getElementById('agent-skill-import-tools');
        if (sel) { [...sel.options].forEach(o => { o.selected = modalSelected.has(o.value); }); }
        setToolsModalVisibility(false);
        updateToolsPreview();
        invalidate();
    }
    const element = id => document.getElementById(id);
    const status = text => { const target = element('agent-skill-import-status'); if (target) target.textContent = text; };
    const riskText = value => ({ low: '低', medium: '中', high: '高', critical: '高' }[value] || '未标注');
    function invalidate() {
        proposal = null;
        preparedSnapshot = '';
        if (!draftId && !creationAttempted) {
            element('agent-skill-import-submit').disabled = true;
            element('agent-skill-import-review').textContent = '';
        }
        if (!busy) status('内容或工具已更改，请重新预览。');
    }
    function lockInputs(locked) {
        ['agent-skill-import-folder', 'agent-skill-import-template', 'agent-skill-import-source', 'agent-skill-import-title', 'agent-skill-import-description', 'agent-skill-import-tools', 'agent-skill-import-preview', 'agent-skill-tools-picker-open-btn'].forEach(id => { const target = element(id); if (target) target.disabled = locked; });
    }
    async function request(url, options = {}) {
        const response = await apiFetch(url, options);
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const details = [...(data.manifest?.errors || []), ...(data.declarative?.errors || []), ...(data.supplyChain?.errors || []), data.sandbox?.result?.stderr].filter(Boolean);
            const error = new Error(data.error || data.message || details.join('；') || `请求失败（${response.status}）`);
            error.status = response.status;
            throw error;
        }
        return data;
    }
    const post = (url, body) => request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    async function findDraft() {
        const versions = await request(`${API_BASE}/agents/skills/versions?limit=200`, { cache: 'no-store' });
        return (versions.data || []).find(item => String(item.name) === proposal.name && String(item.version) === '1.0.0');
    }
    function renderToolOptions(tools, previous = new Set()) {
        const select = element('agent-skill-import-tools');
        cachedTools = tools;
        select.replaceChildren();
        for (const tool of tools) {
            const option = document.createElement('option');
            option.value = tool.name;
            option.textContent = `${tool.title || tool.name}（${tool.name}）${tool.approvalRequired ? ' · 需要审批' : ''}`;
            option.selected = previous.has(tool.name);
            select.append(option);
        }
        updateToolsPreview();
    }
    async function useTemplate() {
        if (busy || draftId || creationAttempted) return;
        invalidate();
        const sequence = ++fileGeneration;
        const selected = element('agent-skill-import-template').value;
        ++toolsGeneration;
        templateId = ''; templateToolNames = null; sourceText = ''; sourceFileName = ''; bundledResources = [];
        element('agent-skill-import-source').value = '';
        const folder = element('agent-skill-import-folder');
        if (folder) folder.value = '';
        element('agent-skill-import-title').value = '';
        element('agent-skill-import-description').value = '';
        updateFileDropzoneUI(null);
        updateFolderDropzoneUI(null);
        renderToolOptions([]);
        if (toolsLoading) await toolsLoading;
        if (sequence !== fileGeneration) return;
        if (!selected) { await loadTools(); return; }
        status('正在读取代码审查模板和当前可用的只读工具…');
        try {
            const data = await request(`${API_BASE}/agents/skills/import/templates/${encodeURIComponent(selected)}`, { cache: 'no-store' });
            if (sequence !== fileGeneration) return;
            templateId = data.template.id;
            templateToolNames = new Set(data.tools.map(tool => tool.name));
            sourceText = data.template.markdown; sourceFileName = `${templateId}.md`;
            element('agent-skill-import-title').value = data.template.title;
            element('agent-skill-import-description').value = data.template.description;
            renderToolOptions(data.tools, templateToolNames);
            const title = element('agent-skill-file-title');
            if (title) title.textContent = `已选择：${data.template.title}`;
            const desc = element('agent-skill-file-desc');
            if (desc) desc.textContent = '可直接预览，或上传自己的技能文件';
            status(data.tools.length ? '模板已就绪，已选当前账号可用的只读工具，请预览并核对后添加。' : '暂无可用的工作区只读工具，请先连接并授权本机工作区，再重新选择模板。');
        } catch (error) {
            if (sequence === fileGeneration) status(error.message || '模板读取失败，请重新选择。');
        }
    }
    async function loadTools() {
        const select = element('agent-skill-import-tools');
        if (!select || draftId || busy || creationAttempted) return;
        if (toolsLoading) return toolsLoading;
        const sequence = ++toolsGeneration;
        const previous = new Set([...select.selectedOptions].map(option => option.value));
        toolsLoading = (async () => { try {
            const data = await request(`${API_BASE}/agents/skills/import/tools`, { cache: 'no-store' });
            if (sequence !== toolsGeneration || draftId || busy || creationAttempted) return;
            const nextFingerprint = JSON.stringify([...(data.tools || [])].sort((a, b) => String(a.name).localeCompare(String(b.name))));
            if (toolsFingerprint && toolsFingerprint !== nextFingerprint) invalidate();
            toolsFingerprint = nextFingerprint;
            renderToolOptions((data.tools || []).filter(tool => !templateToolNames || templateToolNames.has(tool.name)), previous);
            const templates = element('agent-skill-import-template');
            if (templates && !templates.options.length) {
                const blank = document.createElement('option');
                blank.value = ''; blank.textContent = '上传技能文件，或选择内置模板'; templates.append(blank);
                for (const template of data.templates || []) {
                    const option = document.createElement('option');
                    option.value = template.id; option.textContent = template.title; templates.append(option);
                }
            }
            if (!select.options.length) status('当前没有可用工具，请先在工具库配置或授权。');
        } catch (_) {
            if (sequence === toolsGeneration) status('工具列表暂不可用，刷新技能列表后可重试。');
        } finally { toolsLoading = null; } })();
        return toolsLoading;
    }
    function updateFileDropzoneUI(file) {
        const dropzone = element('agent-skill-file-dropzone');
        const titleEl = element('agent-skill-file-title');
        const descEl = element('agent-skill-file-desc');
        if (!dropzone) return;
        if (file) {
            dropzone.classList.add('has-file');
            if (titleEl) titleEl.textContent = file.name;
            if (descEl) descEl.textContent = `${(file.size / 1024).toFixed(1)} KB · 文件已就绪`;
        } else {
            dropzone.classList.remove('has-file');
            if (titleEl) PivotSafeHtml.setHtml(titleEl, '点击或拖拽上传 <strong>SKILL.md</strong>');
            if (descEl) descEl.textContent = '支持 Markdown、JSON、YAML，大小不超过 272 KB';
        }
    }
    function updateFolderDropzoneUI(summary) {
        const dropzone = element('agent-skill-folder-dropzone');
        const titleEl = element('agent-skill-folder-title');
        const descEl = element('agent-skill-folder-desc');
        if (!dropzone) return;
        if (summary) {
            dropzone.classList.add('has-file');
            if (titleEl) titleEl.textContent = summary.name;
            if (descEl) descEl.textContent = `${summary.resourceCount} 个配套文件 · ${(summary.size / 1024).toFixed(1)} KB · 目录已就绪`;
        } else {
            dropzone.classList.remove('has-file');
            if (titleEl) PivotSafeHtml.setHtml(titleEl, '点击选择技能目录（根目录含 <strong>SKILL.md</strong>）');
            if (descEl) descEl.textContent = '支持 references、assets、templates 中的文本和图片，最多 32 个配套文件、合计 4 MiB；脚本和宿主行为需另行适配';
        }
    }
    async function startUpload(sequence, otherInput) {
        const wasTemplate = Boolean(templateId || element('agent-skill-import-template')?.value);
        templateId = ''; templateToolNames = null;
        sourceText = ''; bundledResources = []; sourceFileName = '';
        if (otherInput) otherInput.value = '';
        if (element('agent-skill-import-template')) element('agent-skill-import-template').value = '';
        if (wasTemplate) {
            element('agent-skill-import-title').value = '';
            element('agent-skill-import-description').value = '';
            renderToolOptions([]);
            if (toolsLoading) await toolsLoading;
            if (sequence !== fileGeneration) return;
            await loadTools();
        }
    }
    async function readFile() {
        if (busy || draftId || creationAttempted) return;
        invalidate();
        const sequence = ++fileGeneration;
        await startUpload(sequence, element('agent-skill-import-folder'));
        if (sequence !== fileGeneration) return;
        const file = element('agent-skill-import-source').files?.[0];
        updateFileDropzoneUI(file);
        updateFolderDropzoneUI(null);
        if (!file) return;
        if (file.size > 272 * 1024) { status('技能文件过大，请选择不超过 272 KB 的文件。'); return; }
        try {
            const text = await file.text();
            if (sequence !== fileGeneration) return;
            sourceText = text; sourceFileName = file.name || 'SKILL.md';
            status('文件已读取，正在识别技能格式…');
            try {
                const result = await post(`${API_BASE}/agents/skills/import/inspect`, { markdown: sourceText, fileName: sourceFileName });
                if (sequence !== fileGeneration || proposal || draftId || busy) return;
                const { identity, compatibility } = result.inspection;
                if (!element('agent-skill-import-title').value.trim()) element('agent-skill-import-title').value = String(identity.title || '').slice(0, 120);
                if (!element('agent-skill-import-description').value.trim()) element('agent-skill-import-description').value = String(identity.description || '').slice(0, 800);
                status(`已识别：${compatibility.formatLabel}。${compatibility.status === 'adaptation_required' ? '资源或宿主行为需要适配，预览中将列出详情。' : '请选择当前账号可用的工具，再预览转换结果。'}`);
            } catch (error) {
                if (sequence !== fileGeneration || proposal || draftId || busy) return;
                if (Number(error.status) >= 400 && Number(error.status) < 500) { sourceText = ''; status(error.message); }
                else status('格式自动识别暂不可用，可填写名称并选择工具后重新预览。');
            }
        } catch (_) { if (sequence === fileGeneration) status('无法读取技能文件，请重新选择。'); }
    }
    async function readFolder() {
        if (busy || draftId || creationAttempted) return;
        invalidate();
        const generation = ++fileGeneration;
        await startUpload(generation, element('agent-skill-import-source'));
        if (generation !== fileGeneration) return;
        const files=[...(element('agent-skill-import-folder')?.files||[])];
        try{
            if(!files.length||files.length>33)throw new Error('请选择包含SKILL.md和最多32个配套文件的技能目录。');
            const root=files[0].webkitRelativePath.split('/')[0]+'/';
            const names=files.map(file=>({file,path:file.webkitRelativePath.slice(root.length)}));
            const source=names.find(item=>item.path==='SKILL.md');if(!source||source.file.size>272*1024)throw new Error('技能目录根目录必须包含不超过272 KB的SKILL.md。');
            const resources=[];let total=0;
            for(const item of names){if(item===source)continue;
                if(!/^(references|assets|templates)\//.test(item.path)||! /\.(md|txt|csv|tsv|json|ya?ml|xml|html|css|svg|png|jpe?g|webp)$/i.test(item.path))throw new Error('目前只导入references、assets、templates目录的文本和图片；请移除或另行适配脚本等文件。');
                total+=item.file.size;if(item.file.size>2*1024*1024||total>4*1024*1024)throw new Error('配套文件总量最多4 MiB，单文件最多2 MiB。');
                const bytes=new Uint8Array(await item.file.arrayBuffer());let binary='';for(let offset=0;offset<bytes.length;offset+=8192)binary+=String.fromCharCode(...bytes.subarray(offset,offset+8192));
                resources.push({path:item.path,encoding:'base64',content:window.btoa(binary)});
            }
            const markdown=await source.file.text();if(generation!==fileGeneration)return;
            sourceText=markdown;sourceFileName='SKILL.md';bundledResources=resources;
            updateFileDropzoneUI(null);
            updateFolderDropzoneUI({ name: root.replace(/\/$/, '') || '技能目录', resourceCount: resources.length, size: total + source.file.size });
            const inspected=await post(`${API_BASE}/agents/skills/import/inspect`,{markdown:sourceText,fileName:sourceFileName});if(generation!==fileGeneration)return;
            if(inspected.inspection?.identity?.title)element('agent-skill-import-title').value=inspected.inspection.identity.title;
            if(inspected.inspection?.identity?.description)element('agent-skill-import-description').value=inspected.inspection.identity.description.slice(0,800);
            status('目录已读取。请选择业务工具及两个“当前技能资源”只读工具，再预览完整指引和资源摘要。');
        }catch(error){if(generation===fileGeneration){sourceText='';bundledResources=[];updateFolderDropzoneUI(null);status(error.message||'目录读取失败，请重新选择。');}}
    }
    function snapshot() {
        return JSON.stringify({ sourceText, sourceFileName, templateId, bundledResources, title: element('agent-skill-import-title').value.trim(), description: element('agent-skill-import-description').value.trim(), tools: [...element('agent-skill-import-tools').selectedOptions].map(option => option.value) });
    }
    function compatibilityLines(report) {
        if (!report) return [];
        const handling = { mapped: '已转换', preserved: '保留来源', permission_review: '重新核对授权', unsupported: '宿主行为未适配' };
        const requirement = { resource: '配套文件未导入', environment: '环境尚未验证', host_feature: '宿主功能未适配', metadata: '描述字段需核对' };
        return [`识别格式：${report.formatLabel} · 适配器 ${report.adapterVersion}`,
            ...(report.readiness?.bundledResources==='available'?['配套资料：已绑定内容摘要，可按需读取']:[]),
            `文件类型：${({ markdown: 'Markdown', json: 'JSON', yaml: 'YAML' })[report.container] || '待识别'}`,
            `兼容状态：${report.status === 'adaptation_required' ? '可转换指引，完整运行仍需适配' : '指引格式可兼容，工具授权单独校验'}`,
            ...(report.fields || []).map(item => `字段 ${item.field}：${handling[item.handling] || '需核对'}；${item.message}`),
            ...(report.requirements || []).map(item => `${requirement[item.kind] || '待适配'}：${item.name}`),
            ...(report.declaredTools?.length ? ['原技能工具声明仅供核对，不会自动授予：' + report.declaredTools.join('、')] : []),
            ...(report.declaredCapabilities?.length ? ['原技能能力/权限声明仅供核对，不会自动授予：' + report.declaredCapabilities.join('、')] : [])];
    }
    async function preview() {
        if (busy || draftId) return;
        invalidate();
        const title = element('agent-skill-import-title').value.trim();
        const tools = [...element('agent-skill-import-tools').selectedOptions].map(option => option.value);
        if (!sourceText || !title || !tools.length) return status('请先选择模板或文件、填写技能名称并选择至少一个可用工具。');
        const expectedSnapshot = snapshot();
        busy = true; lockInputs(true); status('正在检查技能文件和工具…');
        try {
            const result = await post(`${API_BASE}/agents/skills/import/preview`, { markdown: sourceText, fileName: sourceFileName, templateId, title, resources: bundledResources, description: element('agent-skill-import-description').value.trim(), tools });
            if (snapshot() !== expectedSnapshot) throw new Error('文件或工具已变化，请重新预览');
            proposal = result.proposal;
            preparedSnapshot = expectedSnapshot;
            creationAttempted = false;
            publishAttempted = false;
            const lines = [
                `技能名称：${title}`,
                ...compatibilityLines(proposal.compatibility),
                ...proposal.tools.map(item => `工具：${item.title}（${item.name}） · 能力：${item.capabilities.join('、')} · 风险：${riskText(item.risk)}${item.approvalRequired ? ' · 需要审批' : ''}`),
                ...proposal.warnings.map(item => `提示：${item}`),
                ...(proposal.preview.errors || []).map(item => `校验问题：${item}`),
                '', '以下为将要保存的完整技能内容，请核对：', proposal.markdown
            ];
            element('agent-skill-import-review').textContent = lines.join('\n');
            element('agent-skill-import-submit').disabled = !proposal.preview.valid;
            status(proposal.preview.valid ? '请核对工具、权限和完整工作指引，然后确认添加。' : '配置尚未通过检查，请调整后重新预览。');
        } catch (error) { invalidate(); status(error.message || '预览失败，请检查文件。'); }
        finally { busy = false; lockInputs(false); }
    }
    async function submit(refresh) {
        if (busy || (!proposal && !draftId)) return;
        if (!draftId && !creationAttempted && snapshot() !== preparedSnapshot) { invalidate(); return; }
        busy = true; lockInputs(true); element('agent-skill-import-submit').disabled = true;
        try {
            stage = '核对工具';
            const current = await request(templateId ? `${API_BASE}/agents/skills/import/templates/${encodeURIComponent(templateId)}` : `${API_BASE}/agents/skills/import/tools`, { cache: 'no-store' });
            const currentByName = new Map((current.tools || []).map(tool => [tool.name, tool]));
            const comparable = tool => tool && ({ name: tool.name, title: tool.title, description: tool.description, risk: tool.risk, approvalRequired: tool.approvalRequired, capabilities: [...(tool.capabilities || [])].sort() });
            const changed = (proposal?.tools || []).some(tool => JSON.stringify(comparable(currentByName.get(tool.name))) !== JSON.stringify(comparable(tool)));
            if (changed) {
                if (!draftId && !creationAttempted) {
                    proposal = null;
                    element('agent-skill-import-review').textContent = '';
                    toolsFingerprint = '';
                    throw new Error('可用工具或授权已变化，请重新预览');
                }
                throw new Error('所选工具或授权已变化，请在技能列表核对草稿');
            }
            if (!draftId) {
                stage = '创建草稿'; status('正在创建个人草稿…');
                let result;
                if (creationAttempted) {
                    const found = await findDraft();
                    if (!found) throw new Error('上次创建结果尚未确认，请在技能列表核对后再操作');
                    result = { version: found };
                }
                creationAttempted = true;
                try { if (!result) result = await post(`${API_BASE}/agents/skills/source`, { markdown: proposal.markdown, resources: bundledResources }); }
                catch (error) {
                    const statusVal = Number(error.status) || 0;
                    if (Math.floor(statusVal / 100) === 4 && statusVal !== 408) {
                        creationAttempted = false;
                        throw error;
                    }
                    // 请求可能已落库但响应丢失；按预览中的唯一标识先核对，避免重复创建。
                    const found = await findDraft();
                    if (!found) throw error;
                    result = { version: found };
                }
                draftId = String(result.version?.id || '');
                if (!draftId) throw new Error('未获得草稿标识，请刷新列表检查。');
            }
            let alreadyPublished = false;
            if (publishAttempted) {
                const releases = await request(`${API_BASE}/agents/skills/releases?limit=200`, { cache: 'no-store' });
                alreadyPublished = (releases.data || []).some(item => String(item.skill_version_id) === draftId && item.status === 'published' && item.rollout_scope === 'personal');
                if (!alreadyPublished) {
                    const versions = await request(`${API_BASE}/agents/skills/versions?limit=200`, { cache: 'no-store' });
                    const version = (versions.data || []).find(item => String(item.id) === draftId);
                    if (!version || version.status === 'published' || releases.data?.length >= 200 || versions.data?.length >= 200) {
                        throw new Error('上次发布结果尚未确认，请在技能列表核对后再操作');
                    }
                    publishAttempted = false;
                }
            }
            if (!alreadyPublished) {
                stage = '验证'; status('正在验证技能…');
                await post(`${API_BASE}/agents/skills/versions/${encodeURIComponent(draftId)}/validate`, {});
                stage = '发布'; status('正在发布个人技能…');
                publishAttempted = true;
                try { await post(`${API_BASE}/agents/skills/versions/${encodeURIComponent(draftId)}/publish`, { scope: 'personal' }); }
                catch (error) {
                    const statusVal = Number(error.status) || 0;
                    if (Math.floor(statusVal / 100) === 4 && statusVal !== 408) publishAttempted = false;
                    throw error;
                }
            }
            if (templateId) {
                renderToolOptions([]);
                toolsFingerprint = '';
            }
            draftId = ''; proposal = null; sourceText = ''; bundledResources = []; preparedSnapshot = '';
            templateId = ''; templateToolNames = null; sourceFileName = '';
            if (element('agent-skill-import-template')) element('agent-skill-import-template').value = '';
            publishAttempted = false;
            creationAttempted = false;
            element('agent-skill-import-source').value = '';
            const folder = element('agent-skill-import-folder');
            if (folder) folder.value = '';
            updateFileDropzoneUI(null);
            updateFolderDropzoneUI(null);
            element('agent-skill-import-title').value = '';
            element('agent-skill-import-description').value = '';
            element('agent-skill-import-review').textContent = '';
            element('agent-skill-import-submit').textContent = '确认并添加个人技能';
            status('个人技能已添加并发布，可在任务中选择。');
            try { await refresh?.(); } catch (_) { status('个人技能已发布；列表刷新失败，请点击刷新。'); }
        } catch (error) {
            status(`${stage}未完成：${error.message}。${draftId ? '草稿已保留，可重试或在列表中管理。' : '请检查列表后重试，避免重复创建。'}`);
            try { await refresh?.(); } catch (_) {}
            element('agent-skill-import-submit').disabled = !proposal && !draftId;
            element('agent-skill-import-submit').textContent = publishAttempted ? '重新核对发布结果' : draftId ? '重试验证并发布' : creationAttempted ? '重新核对创建结果' : '确认并添加个人技能';
        } finally {
            busy = false;
            if (!draftId && !creationAttempted) {
                lockInputs(false);
                if (!toolsFingerprint) void loadTools();
            }
            else { element('agent-skill-import-submit').disabled = false; }
        }
    }
    function bind({ refresh } = {}) {
        if (bound || !element('agent-skill-import-source')) return;
        bound = true;
        element('agent-skill-import-folder')?.addEventListener('change', readFolder);
        element('agent-skill-import-source').addEventListener('change', readFile);
        element('agent-skill-import-template')?.addEventListener('change', useTemplate);
        ['agent-skill-import-title', 'agent-skill-import-description', 'agent-skill-import-tools'].forEach(id => element(id).addEventListener('input', invalidate));
        element('agent-skill-import-tools').addEventListener('change', invalidate);
        element('agent-skill-import-preview').addEventListener('click', preview);
        element('agent-skill-import-submit').addEventListener('click', () => submit(refresh));
        element('agent-skill-tools-picker-open-btn')?.addEventListener('click', () => setToolsModalVisibility(true));
        element('agent-skill-tools-modal-confirm')?.addEventListener('click', confirmToolsSelection);
        element('agent-skill-tools-modal-cancel')?.addEventListener('click', () => setToolsModalVisibility(false));
        element('agent-skill-tools-modal-close-btn')?.addEventListener('click', () => setToolsModalVisibility(false));
        element('agent-skill-tools-modal')?.addEventListener('click', event => { if (event.target === element('agent-skill-tools-modal')) setToolsModalVisibility(false); });
        element('agent-skill-tools-filter')?.addEventListener('input', event => renderToolsGrid(event.target.value));
        element('agent-skill-tools-select-all')?.addEventListener('click', () => { cachedTools.forEach(t => modalSelected.add(t.name)); renderToolsGrid(element('agent-skill-tools-filter')?.value || ''); updateModalSummary(); });
        element('agent-skill-tools-clear-all')?.addEventListener('click', () => { modalSelected.clear(); renderToolsGrid(element('agent-skill-tools-filter')?.value || ''); updateModalSummary(); });
        updateToolsPreview();
    }
    document.addEventListener('click', event => {
        const isNavOrSkillsRefresh = Boolean(event.target.closest?.('[data-agent-harness-nav="skills"], #agent-harness-skills-refresh'));
        const isWorkspaceRefresh = Boolean(event.target.closest?.('#agent-refresh-btn'))
            && Boolean(document.querySelector('[data-agent-harness-section="skills"]:not(.hidden)'));
        if (!isNavOrSkillsRefresh && !isWorkspaceRefresh) return;
        bind({ refresh: () => window.Pivot.moduleApi('agent.harness')?.loadAgentHarnessSkills?.() });
        void loadTools();
    });
    document.addEventListener('focusin', event => {
        if (!event.target.closest?.('[data-agent-harness-section="skills"]')) return;
        if (!bound) {
            bind({ refresh: () => window.Pivot.moduleApi('agent.harness')?.loadAgentHarnessSkills?.() });
            void loadTools();
        }
    });
    window.Pivot.exposeModule('agent.skillImport', { bind, loadTools });
})();
