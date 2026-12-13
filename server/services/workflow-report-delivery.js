'use strict';

const { canonicalHash } = require('./data-analysis/bi/canonical');

const invalidReport = '无法核对正式分析报告的来源和文件版本，请重新运行工作流。';

function reportNodeId(node) {
    const value = node.input?.value;
    return typeof value === 'string' ? /^\s*\{\{\s*(?:nodes|node)\.([\w-]+)\.output\s*\}\}\s*$/.exec(value)?.[1] : undefined;
}

function reportDeliveryEvidence(run, node, output, upstream, states) {
    const reportId = reportNodeId(node);
    const state = states.get(reportId);
    if ((node.input.presentation && node.input.presentation !== 'default') || upstream.get(reportId)?.tool !== 'analysis.modelReport'
        || state?.status !== 'completed' || state.reused_from_run_id) return null;
    const report = state.output;
    const { reportSource, renditionId, artifactId, format, contentDigest, irDigest } = report || {};
    if (format !== 'docx' || report.reportCoverage !== 'full' || !renditionId || !artifactId || !reportSource?.id || reportSource.kind !== 'model' ||
        !reportSource.version || !reportSource.manifestId || ![contentDigest, irDigest].every(value => /^[a-f0-9]{64}$/.test(value || '')) ||
        !output?.value || canonicalHash(output.value) !== canonicalHash(report)) return null;
    const metadata = require('./agent-validators').parseJsonObject(run.metadata) || {};
    return { version: 1, kind: 'model_report', runId: run.id, nodeId: node.id, reportNodeId: reportId,
        workflowVersionId: metadata.workflowVersionId || metadata.workflow_version_id || null, formats: ['docx'],
        reportSource, reportCoverage: report.reportCoverage, renditionId, artifactId, contentDigest, irDigest };
}

async function verifiedReportRendition(evidence, user, deps = {}) {
    const getRendition = deps.getRendition || require('./agent-artifact-renditions').getRenditionForUser;
    const record = evidence?.kind === 'model_report' ? await getRendition(evidence.renditionId, user) : null;
    if (record?.status !== 'ready' || record.format !== 'docx' || String(record.run_id) !== String(evidence.runId)
        || String(record.artifact_id) !== String(evidence.artifactId) || record.content_digest !== evidence.contentDigest
        || record.ir_digest !== evidence.irDigest) return null;
    const inspect = deps.inspectObject || require('./agent-artifact-cas').inspectReadableObject;
    const object = await inspect({ ref: record.storage_ref, tenantId: record.tenant_id, userId: user.id, tenantScoped: true });
    return object.content_digest === evidence.contentDigest && object.byte_size === Number(record.byte_size) ? record : null;
}

module.exports = { invalidReport, reportDeliveryEvidence, reportNodeId, verifiedReportRendition };
