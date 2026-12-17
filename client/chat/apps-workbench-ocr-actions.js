(function () {
    const pivotLegacy = window.Pivot?.legacy;
    if (!pivotLegacy) return;

    function create({ api, state, requestJson, toast, renderDetail, loadDetail, loadJobs, closeDetailPanel, renderEngines, draftForPage, vlMode: VL_MODE }) {
        async function submitUpload(form, suppliedFiles = null, { ocrMode, watched = false } = {}) {
            const inputFiles = Array.from(document.getElementById('ocr-file-input')?.files || []);
            const files = suppliedFiles ? Array.from(suppliedFiles) : (inputFiles.length ? inputFiles : Array.from(state.handoffFiles || []));
            if (!files.length) {
                toast('请选择文件', 'warning');
                return;
            }
            const data = watched ? new FormData() : new FormData(form);
            data.delete('files');
            files.forEach(file => data.append('files', file));
            const mode = ocrMode || document.getElementById('ocr-mode-select')?.value || 'text';
            data.set('ocrMode', mode);
            data.set('language', document.getElementById('ocr-language-select')?.value || 'ch');
            data.set('dpi', document.getElementById('ocr-dpi-input')?.value || '220');
            data.set('maxRenderPages', document.getElementById('ocr-pages-input')?.value || '10');
            data.set('maxOcrPages', document.getElementById('ocr-pages-input')?.value || '10');
            data.set('pages', watched ? '' : document.getElementById('ocr-pages-range-input')?.value || '');
            data.set('password', watched ? '' : document.getElementById('ocr-password-input')?.value || '');
            const btn = watched ? null : document.getElementById('ocr-submit-btn');
            const text = btn?.textContent || '';
            if (btn) {
                btn.disabled = true;
                btn.textContent = '创建中';
            }
            try {
                const preflight = await requestJson(`${api}/preflight`, { method: 'POST', body: data });
                const entries = preflight.preflight?.files || [];
                const rejected = Number(preflight.preflight?.rejected || 0);
                const warnings = entries.flatMap(item => (item.warnings || []).map(w => item.originalName + '：' + w));
                if (rejected) {
                    const valid = files.filter((_file, index) => entries[index]?.supported);
                    if (!valid.length) throw new Error(warnings.join('；') || '文件未通过预检。');
                    data.delete('files');
                    valid.forEach(file => data.append('files', file));
                }
                if ((warnings.length || rejected) && !window.confirm(warnings.join('\n') + '\n是否仅提交通过预检的文件？')) return;
                const created = await requestJson(`${api}/jobs`, { method: 'POST', body: data });
                if (created.failures?.length) toast(created.failures.map(f => f.name + '：' + f.message).join('；'), 'warning');
                if (created.batch && !created.batch.acceptedFiles) throw new Error('没有文件成功入队，请核对提示后重试。');
                const currentFiles = document.getElementById('ocr-file-input')?.files;
                const selectionUnchanged = inputFiles.length === currentFiles?.length && inputFiles.every((file, index) => file === currentFiles[index]);
                if (!watched && !suppliedFiles && selectionUnchanged) {
                    form.reset();
                    clearHandoff?.({ keepReturn: true });
                    renderModes(VL_MODE);
                    renderEngines();
                    state.page = 1;
                    state.status = '';
                    state.scope = 'mine';
                    document.getElementById('ocr-scope').value = 'mine';
                    document.getElementById('ocr-status-filter').value = '';
                }
                const label = mode === VL_MODE ? '文档解析（VL）' : '文字识别';
                toast(created.batch ? `已创建 ${created.batch.acceptedFiles} 个${label}任务` : `${label}任务已创建`, 'success');
                await loadJobs({ keepActive: true });
            } finally {
                if (btn) {
                    btn.disabled = false;
                    btn.textContent = text;
                }
            }
        }

        function currentJobText() {
            const pages = Array.isArray(state.detail?.pages) ? state.detail.pages : [];
            return pages.map((page, index) => {
                const text = String(page.text || '').trim();
                if (!text) return '';
                return ['[第 ' + Number(page.pageNumber || index + 1) + ' 页]', text].join('\n');
            }).filter(Boolean).join('\n\n').trim();
        }

        function appendToChatInput(text) {
            const input = document.getElementById('user-input') || document.querySelector('textarea[name="message"], textarea.chat-input');
            if (!input) return false;
            const prefix = input.value && !input.value.endsWith('\n') ? '\n\n' : '';
            input.value = String(input.value || '') + prefix + text;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
            return true;
        }

        async function copyText(text) {
            try {
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(text);
                    return true;
                }
            } catch (_error) {}
            return false;
        }

        function appendToOfficialWritingMaterial(text) {
            const textarea = typeof getOfficialWritingTextarea === 'function'
                ? getOfficialWritingTextarea('source')
                : document.getElementById('official-writing-source');
            if (textarea) {
                const prefix = textarea.value && !textarea.value.endsWith('\n') ? '\n\n' : '';
                textarea.value = String(textarea.value || '') + prefix + text;
                textarea.dispatchEvent(new Event('input', { bubbles: true }));
                return true;
            }
            return false;
        }

        async function shareResult(target) {
            if (!state.activeJobId) return;
            const job = state.detail.job;
            if (!['succeeded', 'partial_success'].includes(job.status)) throw new Error('请先完成本次复核。');
            const partial = job.status === 'partial_success' || job.failedPageCount > 0;
            if (partial && target !== 'knowledge') throw new Error('请先补齐失败页。');
            if (partial && !window.confirm('当前存在缺失页，仅将已完成页面及缺页说明放入知识库，是否继续？')) return;
            const text = currentJobText();
            if (!text) {
                toast('暂无可分发的 OCR 文本', 'warning');
                return;
            }
            let contextText;
            if (target === 'chat' || target === 'official-writing') {
                const context = await requestJson(`${api}/jobs/${encodeURIComponent(job.id)}/context?expectedRevision=${job.contentRevision}`);
                if (String(job.id) !== state.activeJobId || state.owner !== owner()) return;
                contextText = String(context.context?.text || '');
                if (!contextText) throw new Error('当前版本没有可分发的文字。');
            }
            if (target === 'chat') {
                if (appendToChatInput(contextText)) { toast('已放入聊天输入框，已保留任务和页码来源', 'success'); void returnToChat?.(); }
                else {
                    const copied = await copyText(contextText);
                    toast(copied ? '未找到聊天输入框，已复制带来源的文本' : '未找到聊天输入框，请手动复制文本', 'warning');
                }
                return;
            }
            if (target === 'official-writing') {
                const direct = appendToOfficialWritingMaterial(contextText);
                const copied = direct ? false : await copyText(contextText);
                if (direct) toast('已写入公文材料', 'success');
                else if (copied) toast('未打开公文材料，已复制文本', 'warning');
                else toast('未打开公文材料，也无法自动复制，请手动复制文本', 'warning');
                return;
            }
            const data = await requestJson(api + '/jobs/' + encodeURIComponent(state.activeJobId) + '/share', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ target, expectedRevision: job.contentRevision, confirmPartial: partial })
            });
            const share = data.share || {};
            if (share.target === 'knowledge') toast('已分发到知识库', 'success');
            else if (share.target === 'regulations') toast('已分发到法规库', 'success');
            else toast('分发已完成', 'success');
        }

        async function saveReview(pageId) {
            if (!pageId) return;
            const draft = draftForPage(pageId);
            const jobId = state.activeJobId;
            if (draft && draft.baseRevision !== state.detail?.job?.contentRevision) throw new Error('请先核对并处理草稿冲突。');
            const revisedText = document.getElementById('ocr-review-text')?.value || '';
            const lowConfidenceConfirmed = document.getElementById('ocr-low-confidence-confirm')?.checked === true;
            const result = await requestJson(`${api}/pages/${encodeURIComponent(pageId)}/review`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ revisedText, lowConfidenceConfirmed, reviewStatus: 'reviewed', expectedRevision: draft?.baseRevision ?? state.detail?.job?.contentRevision })
            }).catch(async error => {
                if (error.status === 409 && state.activeJobId === jobId) await loadDetail(jobId, { silent: true, openPanel: false });
                throw error;
            });
            if (draftForPage(pageId) === draft) delete state.drafts[String(pageId)];
            if (jobId !== state.activeJobId) return;
            for (const [id, other] of Object.entries(state.drafts)) {
                if (other.jobId === jobId && other.baseRevision === result.job?.contentRevision - 1 &&
                    result.pages?.some(p => String(p.id) === id && p.text === other.baseText)) other.baseRevision = result.job.contentRevision;
            }
            toast('复核已保存', 'success');
            await loadDetail(jobId, { silent: true, openPanel: false });
            await loadJobs();
        }

        function renderModes(vlMode) {
            const selector = document.getElementById('ocr-mode-select');
            const hint = document.getElementById('ocr-mode-hint');
            if (!selector || !hint) return;
            const vl = state.capabilities?.modes?.[vlMode];
            const option = selector.querySelector(`option[value="${vlMode}"]`);
            option.disabled = vl?.configured !== true;
            const vlSelected = selector.value === vlMode;
            const input = document.getElementById('ocr-file-input');
            if (input) input.accept = vlSelected ? '.pdf,.png,.jpg,.jpeg,.webp,.bmp' : '.pdf,.ofd,.png,.jpg,.jpeg,.gif,.webp,.bmp';
            if (!vl?.configured) hint.textContent = '文档解析（VL）需管理员配置服务后启用。';
            else if (vlSelected) hint.textContent = vl.available ? '保留标题、表格等排版，支持图片和 PDF。' : 'VL 服务当前未就绪，请检查服务后再提交。';
            else hint.textContent = '';
        }

        async function requireDesktopCapability(type, label) {
            const desktop = window.pivotDesktop;
            if (typeof desktop?.getLocalAuthorizationStatus !== 'function') {
                throw new Error(`当前桌面客户端不支持${label}，请升级 Pivot 客户端后重试。`);
            }
            const status = await desktop.getLocalAuthorizationStatus();
            const supportedTypes = Array.isArray(status?.supportedTypes) ? status.supportedTypes : [];
            if (!supportedTypes.includes(type)) {
                const error = new Error(`当前桌面客户端不支持${label}，请升级至 Pivot v0.2.23 或更高版本后重试。`);
                error.code = 'PIVOT_DESKTOP_CLIENT_UPDATE_REQUIRED';
                throw error;
            }
            return status;
        }

        async function extractFields(jobId) {
            const data = await requestJson(`${api}/jobs/${encodeURIComponent(jobId)}/fields`);
            const fields = data.fields?.fields || {};
            const target = document.getElementById('ocr-field-result');
            if (!target) return;
            const labels = { documentNumber: '文号', issueDate: '日期', issuer: '发布单位', amount: '金额' };
            const entries = Object.entries(fields);
            target.textContent = entries.length
                ? entries.map(([key, field]) => `${labels[key] || key}：${field.value}（第 ${field.pageNumber} 页候选）`).join('；')
                : '未识别到可直接提取的公文字段，请人工复核原文。';
            target.classList.remove('hidden');
        }

        async function openReviewers(jobId) {
            if (state.isReviewerPanelOpen && String(state.activeJobId) === String(jobId)) {
                state.isReviewerPanelOpen = false;
                renderDetail();
                return;
            }
            const [data, active] = await Promise.all([
                requestJson(`${api}/jobs/${encodeURIComponent(jobId)}/reviewer-candidates`),
                requestJson(`${api}/jobs/${encodeURIComponent(jobId)}/reviewers`)
            ]);
            if (String(state.activeJobId) !== String(jobId)) return;
            const candidates = Array.isArray(data.candidates) ? data.candidates : [];
            state.reviewCandidates = candidates;
            state.reviewPanelInfo = {
                ownerUnit: data.ownerUnit || '',
                reason: data.reason || (candidates.length ? '' : 'NO_COLLEAGUES')
            };
            state.selectedReviewerIds = new Set((active.assignments || []).map(item => String(item.reviewerUserId)));
            state.isReviewerPanelOpen = true;
            renderDetail();
            if (!candidates.length) {
                if (data.reason === 'NO_OWNER_UNIT' || !data.ownerUnit) {
                    toast('当前账号未设置所属单位，无法分派复核人。请在用户管理中配置单位。', 'warning');
                } else {
                    toast(`所属单位「${data.ownerUnit}」暂无可分派的协同同事。`, 'info');
                }
            } else {
                toast(`已加载 ${candidates.length} 位同单位复核候选人，请勾选后分派`, 'info');
            }
        }

        async function saveReviewers(jobId) {
            const reviewerUserIds = Array.from(state.selectedReviewerIds).map(value => Number(value));
            if (!reviewerUserIds.length) {
                toast('请至少选择一位复核人', 'warning');
                return;
            }
            await requestJson(`${api}/jobs/${encodeURIComponent(jobId)}/reviewers`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewerUserIds }) });
            state.isReviewerPanelOpen = false;
            state.reviewCandidates = [];
            state.reviewPanelInfo = null;
            state.selectedReviewerIds = new Set();
            toast('复核人已分派', 'success');
            await loadDetail(jobId, { silent: true });
        }

        async function recognizeSelectedRegion(pageId) {
            const selection = state.regionSelection;
            if (!selection || String(selection.pageId) !== String(pageId)) return;
            const revision = state.detail?.job?.contentRevision;
            const data = await requestJson(`${api}/pages/${encodeURIComponent(pageId)}/regions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ region: { x: selection.x, y: selection.y, width: selection.width, height: selection.height } }) });
            if (state.regionSelection !== selection || state.activePageId !== String(pageId) || revision !== state.detail?.job?.contentRevision) return;
            const page = state.detail.pages.find(item => String(item.id) === String(pageId));
            if (String(data.candidate?.pageId) !== String(pageId) || Number(data.candidate?.contentRevision) !== Number(page?.contentRevision)) return;
            state.regionCandidate = data.candidate;
            toast('区域识别候选已生成，请人工核对后使用', 'success');
            renderDetail();
        }

        async function submitFeedback(pageId) {
            const correctedText = document.getElementById('ocr-review-text')?.value || '';
            const confirmed = typeof window.confirm !== 'function' || window.confirm('将该页原始识别与修订文本作为脱敏评测候选提交给管理员审核。确认已获得材料使用授权吗？');
            if (!confirmed) return;
            await requestJson(`${api}/pages/${encodeURIComponent(pageId)}/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ correctedText, feedbackType: 'correction', consented: true }) });
            toast('纠错反馈已提交，等待管理员审核', 'success');
        }

        async function captureDesktopScreenshot() {
            if (typeof window.pivotDesktop?.executeLocalMcpTool !== 'function') throw new Error('当前不是支持本机截图的桌面客户端，请直接粘贴图片或上传文件。');
            await requireDesktopCapability('local_desktop_control', '截取已授权窗口');
            const result = await window.pivotDesktop.executeLocalMcpTool({ toolName: 'desktop.screenshot', input: {} });
            const screenshot = result?.screenshot;
            if (!screenshot?.dataBase64 || !String(screenshot.mimeType || '').startsWith('image/')) throw new Error('未获得有效截图，请确认已授权当前前台窗口。');
            const bytes = Uint8Array.from(globalThis.atob(screenshot.dataBase64), char => char.charCodeAt(0));
            const extension = screenshot.mimeType === 'image/png' ? 'png' : 'jpg';
            const file = new File([bytes], `桌面截图-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`, { type: screenshot.mimeType });
            const form = document.getElementById('ocr-upload-form');
            if (!form) throw new Error('文字识别上传表单未加载。');
            await submitUpload(form, [file]);
        }

        const pendingFiles = new Map();
        let watching = false;
        let watchGeneration = 0;
        const owner = () => String(pivotLegacy.currentUser?.id || '');

        async function authorizeWatchDirectory() {
            if (typeof window.pivotDesktop?.requestLocalAuthorization !== 'function') throw new Error('当前不是支持本机目录授权的桌面客户端。');
            await requireDesktopCapability('local_ocr_watch_dir', '监控目录授权');
            const result = await window.pivotDesktop.requestLocalAuthorization('local_ocr_watch_dir');
            if (result?.canceled) return false;
            pendingFiles.clear();
            watchGeneration++;
            toast('已授权。停留在文字识别时自动收件，切换应用期间的文件将在本次会话返回时处理。', 'success');
            return true;
        }

        async function revokeWatchDirectory() {
            if (typeof window.pivotDesktop?.revokeLocalAuthorization !== 'function') throw new Error('当前不是支持本机目录授权的桌面客户端。');
            await requireDesktopCapability('local_ocr_watch_dir', '监控目录监听');
            await window.pivotDesktop.revokeLocalAuthorization('local_ocr_watch_dir');
            watchGeneration++;
            pendingFiles.clear();
            toast('已停止文字识别目录监听', 'success');
        }

        async function flushWatchFiles() {
            if (watching || !pendingFiles.size) return;
            watching = true;
            try {
                while (pendingFiles.size && pivotLegacy.getAppsSessionValue?.('pivot_apps_active_app') === 'ocr') {
                    const [name, entry] = pendingFiles.entries().next().value;
                    if (entry.owner !== owner() || entry.generation !== watchGeneration) {
                        pendingFiles.delete(name);
                        continue;
                    }
                    try {
                        const result = await window.pivotDesktop.executeLocalMcpTool({ toolName: 'ocr.watch.read', input: { fileName: name } });
                        if (pendingFiles.get(name) !== entry || entry.owner !== owner()) continue;
                        if (pivotLegacy.getAppsSessionValue?.('pivot_apps_active_app') !== 'ocr') break;
                        const file = result?.file;
                        if (!file?.dataBase64) throw new Error('未能读取授权文件，请重新选择。');
                        const bytes = Uint8Array.from(globalThis.atob(file.dataBase64), char => char.charCodeAt(0));
                        const upload = new File([bytes], file.originalName, { type: file.mimeType || 'application/octet-stream' });
                        await submitUpload(document.getElementById('ocr-upload-form'), [upload], { ocrMode: 'text', watched: true });
                    } catch (error) {
                        if (error?.code === 'OCR_WATCH_FILE_UNSTABLE' && entry.retries++ < 3) {
                            await new Promise(resolve => setTimeout(resolve, 1500));
                            continue;
                        }
                        toast(name + '：' + (error.message || '读取授权目录文件失败'), 'warning');
                    }
                    if (pendingFiles.get(name) === entry) pendingFiles.delete(name);
                }
            } finally { watching = false; }
        }

        function bindWatchEvents() {
            if (typeof window.pivotDesktop?.onOcrWatchFile !== 'function') return;
            if (!state.ocrWatchUnsubscribe) state.ocrWatchUnsubscribe = window.pivotDesktop.onOcrWatchFile(payload => {
                if (!payload?.fileName || !owner()) return;
                pendingFiles.set(payload.fileName, { owner: owner(), retries: 0, generation: watchGeneration });
                return flushWatchFiles();
            });
            void flushWatchFiles();
        }

        async function retryJob(jobId) {
            const job = state.detail?.job;
            if (String(job?.id) !== String(jobId)) return;
            const retryFailedPages = Number(job.failedPageCount || job.result?.coverage?.failedPageCount || 0) > 0;
            const password = document.getElementById('ocr-retry-password')?.value || '';
            if (job.config?.requiresPassword && !password) throw new Error('请重新输入 PDF 密码。');
            const data = await requestJson(`${api}/jobs/${encodeURIComponent(jobId)}/retry`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retryFailedPages, password })
            });
            toast('任务已重新排队', 'success');
            if (String(state.activeJobId) === String(jobId)) await loadDetail(data.job?.id || jobId, { silent: true, openPanel: false });
            await loadJobs({ keepActive: true });
        }

        async function cancelJob(jobId) {
            await requestJson(`${api}/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
            toast('任务已取消');
            await loadJobs({ keepActive: true });
        }

        async function deleteJob(jobId) {
            if (!jobId) return;
            if (typeof window.confirm === 'function' && !window.confirm('确定删除该任务及相关文件吗？删除后不可恢复。')) return;
            await requestJson(`${api}/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
            if (String(state.activeJobId) === String(jobId)) {
                state.activeJobId = '';
                state.activePageId = '';
                state.detail = null;
                state.isReviewerPanelOpen = false;
                state.reviewPanelInfo = null;
                closeDetailPanel();
            }
            toast('任务已删除', 'success');
            await loadJobs({ keepActive: false });
        }

        async function downloadOutput(outputId, filename = '') {
            const response = await apiFetch(`${api}/outputs/${encodeURIComponent(outputId)}/download`);
            if (!response.ok) throw new Error('输出文件下载失败');
            const blob = await response.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = filename || `ocr-output-${outputId}`;
            document.body.appendChild(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);
        }

        async function exportOutput(format) {
            if (!state.activeJobId) return;
            const jobId = state.activeJobId;
            const data = await requestJson(`${api}/jobs/${encodeURIComponent(jobId)}/outputs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ format }) });
            const exportRequest = data.export;
            if (!exportRequest?.id) throw new Error('未能创建导出请求');
            toast(exportRequest.status === 'ready' ? '输出已就绪' : '正在固定当前修订并生成输出…', 'info');
            let current = exportRequest;
            for (let attempt = 0; current.status === 'queued' || current.status === 'processing'; attempt += 1) {
                if (attempt >= 120) throw new Error('导出仍在处理中，请稍后在任务详情中查看。');
                await new Promise(resolve => setTimeout(resolve, Math.min(500 + attempt * 25, 1500)));
                const result = await requestJson(`${api}/exports/${encodeURIComponent(current.id)}`);
                current = result.export || current;
            }
            if (current.status !== 'ready' || !current.outputId) throw new Error(current.errorMessage || '导出失败，请重试。');
            toast('输出已生成（内容版本已固定）', 'success');
            if (state.activeJobId !== jobId) return;
            const detail = await loadDetail(jobId, { silent: true, openPanel: false });
            const output = detail?.outputs?.find(item => String(item.id) === String(current.outputId));
            if (output?.quality?.approximatePages?.length) toast('部分页面没有可靠坐标，PDF 文字按阅读顺序排布。', 'info');
            if (state.activeJobId === jobId) await downloadOutput(current.outputId, output?.fileName);
        }

        function bindRegionPointerEvents(view) {
            const previewPoint = (event, element) => {
                const rect = element.getBoundingClientRect();
                return { x: Math.min(Math.max((event.clientX - rect.left) / Math.max(rect.width, 1), 0), 1), y: Math.min(Math.max((event.clientY - rect.top) / Math.max(rect.height, 1), 0), 1) };
            };
            view.addEventListener('pointerdown', event => {
                const preview = event.target.closest('[data-ocr-preview-page]');
                if (!preview || event.button !== 0 || event.target.closest('.ocr-overlay-box')) return;
                const start = previewPoint(event, preview);
                state.regionCandidate = null;
                state.regionDrag = { pageId: String(preview.dataset.ocrPreviewPage), start, preview };
                state.regionSelection = { pageId: String(preview.dataset.ocrPreviewPage), x: start.x, y: start.y, width: 0, height: 0 };
                preview.setPointerCapture?.(event.pointerId);
                event.preventDefault();
            });
            view.addEventListener('pointermove', event => {
                const drag = state.regionDrag;
                if (!drag) return;
                const current = previewPoint(event, drag.preview);
                state.regionSelection = { pageId: drag.pageId, x: Math.min(drag.start.x, current.x), y: Math.min(drag.start.y, current.y), width: Math.abs(current.x - drag.start.x), height: Math.abs(current.y - drag.start.y) };
                const element = document.querySelector('#ocr-detail .ocr-region-selection');
                if (element) Object.assign(element.style, { left: `${state.regionSelection.x * 100}%`, top: `${state.regionSelection.y * 100}%`, width: `${state.regionSelection.width * 100}%`, height: `${state.regionSelection.height * 100}%` });
            });
            view.addEventListener('pointerup', event => {
                if (!state.regionDrag) return;
                state.regionDrag.preview.releasePointerCapture?.(event.pointerId);
                state.regionDrag = null;
                if (!state.regionSelection || state.regionSelection.width < 0.01 || state.regionSelection.height < 0.01) state.regionSelection = null;
                renderDetail();
            });
        }

        function renderHandoffBanner(message, { showReturn = false } = {}) {
            const form = document.getElementById('ocr-upload-form');
            if (!form) return;
            let banner = document.getElementById('ocr-handoff-banner');
            if (!banner) {
                banner = document.createElement('div');
                banner.id = 'ocr-handoff-banner';
                banner.className = 'doc-tool-handoff-banner';
                banner.setAttribute('role', 'status');
                form.prepend(banner);
            }
            if (typeof banner.replaceChildren === 'function') {
                const textNode = document.createElement('span');
                textNode.className = 'doc-tool-handoff-text';
                textNode.textContent = message;
                const nodes = [textNode];
                if (showReturn) {
                    const returnBtn = document.createElement('button');
                    returnBtn.id = 'ocr-handoff-return-btn';
                    returnBtn.type = 'button';
                    returnBtn.className = 'btn-secondary btn-xs doc-tool-handoff-return-btn';
                    returnBtn.textContent = '返回原对话';
                    returnBtn.addEventListener('click', () => { void returnToChat(); });
                    nodes.push(returnBtn);
                }
                banner.replaceChildren(...nodes);
            } else {
                banner.textContent = message;
            }
            banner.classList.remove('hidden');
        }

        async function returnToChat() {
            return await window.Pivot?.moduleApi?.('apps.handoff')?.returnToChatSession?.(state.handoffSessionId || '') || false;
        }

        function clearHandoff({ keepReturn = false } = {}) {
            state.handoffFiles = [];
            const input = document.getElementById('ocr-file-input');
            if (input) input.required = true;
            if (keepReturn && state.handoffSessionId) {
                renderHandoffBanner('识别任务已提交。复核完成后可点击「分发结果 → 放入当前聊天」将文本带回，或随时返回原对话。', { showReturn: true });
                return;
            }
            state.handoffSessionId = '';
            const banner = document.getElementById('ocr-handoff-banner');
            if (banner) { banner.textContent = ''; banner.classList.add('hidden'); }
        }

        function applyHandoff(handoff = {}) {
            const files = Array.from(handoff?.files || []).filter(Boolean);
            if (!files.length) return false;
            state.handoffFiles = files;
            state.handoffSessionId = String(handoff?.sourceSessionId || '').trim();
            const input = document.getElementById('ocr-file-input');
            let populatedInput = false;
            if (input && typeof globalThis.DataTransfer === 'function') {
                try {
                    const transfer = new globalThis.DataTransfer();
                    files.forEach(file => transfer.items.add(file));
                    input.files = transfer.files;
                    populatedInput = input.files.length === files.length;
                } catch (_) {
                    populatedInput = false;
                }
            }
            if (input && !populatedInput) input.required = false;
            const names = files.map(file => file.name || '文件').slice(0, 3).join('、');
            const promptHint = String(handoff?.prompt || '').trim();
            const message = `已带入来自对话的 ${files.length} 份文件（${names}${files.length > 3 ? ' 等' : ''}），确认参数后点击下方按钮开始识别。${promptHint ? ` 原要求：${promptHint.slice(0, 80)}` : ''}`;
            renderHandoffBanner(message, { showReturn: Boolean(state.handoffSessionId) });
            document.getElementById('ocr-submit-btn')?.focus?.();
            return true;
        }

        return { submitUpload, saveReview, shareResult, applyHandoff, authorizeWatchDirectory, bindRegionPointerEvents, bindWatchEvents, cancelJob, captureDesktopScreenshot, clearHandoff, deleteJob, downloadOutput, exportOutput, extractFields, openReviewers, recognizeSelectedRegion, renderModes, retryJob, returnToChat, revokeWatchDirectory, saveReviewers, submitFeedback };
    }

    pivotLegacy.PivotOcrActions = { create };
})();
