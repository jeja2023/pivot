'use strict';

const INTERNAL_RUN_METADATA_KEYS = [
    'workspaceTarget', 'workspaceReadOnly', 'workspaceTurn', 'workspaceReadConsent', 'workspaceProtocolFallback', 'workspaceMaterials',
    'verificationPolicy', 'verification_policy', 'recovery', 'agentProtocolFallback', 'task_transaction_id', 'task_verification', 'hadBusinessInput', 'taskVerification', 'taskTransactionId', 'taskTransactionStatus',
    'taskDraft',
    'resumedFromRunId',
    'goalKind',
    'goalId',
    'goalVersion',
    'goalContinuation',
    'goalDelivery'
];

function sanitizeExternalRunMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
    const sanitized = { ...metadata };
    for (const key of INTERNAL_RUN_METADATA_KEYS) delete sanitized[key];
    if (sanitized.resumeContext && typeof sanitized.resumeContext === 'object' && !Array.isArray(sanitized.resumeContext)) {
        const resumeContext = { ...sanitized.resumeContext };
        delete resumeContext.sourceRunId;
        sanitized.resumeContext = resumeContext;
    }
    return sanitized;
}

module.exports = { sanitizeExternalRunMetadata };
