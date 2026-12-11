'use strict';

function buildGraphQualitySignals({
    entityCount = 0,
    relationCount = 0,
    mentionCount = 0,
    pendingRelationCount = 0,
    orphanEntities = 0,
    lowConfidenceRelations = 0,
    sourceLessRelations = 0,
    duplicateSuggestions = []
}) {
    let score = 100;
    if (entityCount === 0) score = 0;
    else {
        const safeEntities = Math.max(entityCount, 1);
        const safeRelations = Math.max(relationCount, 1);
        if (relationCount === 0) score -= 30;
        score -= Math.min(Math.round((orphanEntities / safeEntities) * 60), 24);
        score -= Math.min(Math.round((pendingRelationCount / safeRelations) * 45), 24);
        score -= Math.min(Math.round((lowConfidenceRelations / safeRelations) * 36), 18);
        score -= Math.min(Math.round((sourceLessRelations / safeRelations) * 28), 12);
        score -= Math.min(Math.round((duplicateSuggestions.length / Math.max(1, safeEntities / 10)) * 12), 20);
        if (mentionCount < entityCount) score -= 8;
    }
    const qualityScore = Math.max(0, Math.min(100, Math.round(score)));
    const recommendations = [];
    if (entityCount === 0) recommendations.push('知识图谱暂无实体，请先上传并索引知识库文档。');
    if (pendingRelationCount > 0) recommendations.push(`有 ${pendingRelationCount} 条低置信关系待确认，建议先审核后再参与正式图谱。`);
    if (duplicateSuggestions.length > 0) recommendations.push(`发现 ${duplicateSuggestions.length} 组疑似重复实体，可在校准弹窗中合并。`);
    if (orphanEntities > 0) recommendations.push(`有 ${orphanEntities} 个孤立实体，建议补充来源资料或清理无效实体。`);
    if (sourceLessRelations > 0) recommendations.push(`有 ${sourceLessRelations} 条关系缺少来源文档，建议补充来源或降低其使用优先级。`);
    if (relationCount === 0 && entityCount > 0) recommendations.push('实体已抽取但关系较少，可重建图谱或补充包含责任、依赖、归属的信息。');
    return {
        qualityScore,
        level: qualityScore >= 85 ? 'good' : qualityScore >= 65 ? 'warning' : 'risk',
        orphanEntities,
        lowConfidenceRelations,
        sourceLessRelations,
        pendingRelations: pendingRelationCount,
        duplicateGroups: duplicateSuggestions.length,
        recommendations
    };
}

module.exports = { buildGraphQualitySignals };
