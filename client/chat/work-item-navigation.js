'use strict';

(function () {
    async function openJob(app, jobId) {
        if (!['ocr', 'pdf-tools', 'transcription'].includes(app) || !jobId) return;
        try {
            await window.Pivot.moduleApi('workspaces.navigation').openAppsWorkbench({ app, jobId });
        } catch (error) {
            window.Pivot.legacy.showToast?.(error.message || '作业详情无法打开，请稍后重试。', 'warning');
        }
    }
    window.Pivot.exposeModule('workspaces.workItems', { openJob });
})();
