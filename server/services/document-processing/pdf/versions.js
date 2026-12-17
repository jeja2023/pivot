'use strict';

const { createPdfVersion } = require('../../../repositories/pdf-jobs');
const { storeJobSecret } = require('../secrets');
const { assertPdfInputFiles, requirePdfOperation, PDF_TOOL_OPERATIONS } = require('./validation');
const { JOB_TYPES, JOB_STATUSES } = require('../constants');

async function insertPdfRecord(db, options, createJobRecord) {
    const job = await createJobRecord({ ...options, db, jobType: JOB_TYPES.PDF_TOOL, sourceModule: 'pdf_tools' });
    for (const [field, purpose] of [['password', 'source_password'], ['outputPassword', 'output_password'], ['ownerPassword', 'owner_password']]) {
        const value = options.config[field];
        if (String(value || '').trim()) await storeJobSecret({ userId: job.user_id, jobId: job.id, purpose, value, db });
    }
    return job;
}

async function newPdfVersion({ job, config, patch, retryPdf, password, outputPassword, ownerPassword },
    { getJobSourceFileIds, getJobItems, createJobRecord }) {
    const operation = requirePdfOperation(config.operation);
    if (patch.pageRanges !== undefined && patch.pages === undefined) config.pages = patch.pageRanges;
    let ids = getJobSourceFileIds(job);
    if (retryPdf && job.status === JOB_STATUSES.PARTIAL_SUCCESS && config.mode === 'batch') {
        const failed = (await getJobItems(job.id)).filter(item => ['failed', 'partial_success'].includes(item.status));
        if (failed.length) ids = ids.filter(id => failed.some(item => Number(item.file_id) === id));
    }
    if (operation === PDF_TOOL_OPERATIONS.PAGE_PLAN && patch.sourceFileId != null) {
        ids = ids.filter(id => id === Number(patch.sourceFileId));
    }
    if (!ids.length) throw Object.assign(new Error('请选择当前任务中的有效原件。'), { status: 400 });
    const protect = operation === PDF_TOOL_OPERATIONS.PROTECT;
    if ((config.requiresPassword && !password) || (protect && (!outputPassword || !ownerPassword))) {
        throw Object.assign(new Error('请重新输入本次所需的 PDF 密码。'), { status: 400, code: 'PDF_PASSWORD_REQUIRED' });
    }
    return createPdfVersion(job.user_id, job.id, ids, async (db, files) => {
        assertPdfInputFiles({ operation, files, mode: config.mode });
        return insertPdfRecord(db, { userId: job.user_id, fileId: ids[0], parentJobId: job.id, config: {
            ...config, operation, sourceFileIds: ids, password, requiresPassword: Boolean(password),
            outputPassword: protect ? outputPassword : '', ownerPassword: protect ? ownerPassword : '',
            requiresOutputPassword: protect, requiresOwnerPassword: protect
        } }, createJobRecord);
    });
}

module.exports = { insertPdfRecord, newPdfVersion };
