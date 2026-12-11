'use strict';

function parseKnowledgeTags(value, max = 20) {
    const values = Array.isArray(value) ? value : String(value || '').split(/[,，;；\s\n]+/);
    return [...new Set(values.map(item => String(item || '').trim().replace(/^#+/, '')
        .replace(/\s+/g, ' ').slice(0, 40)).filter(Boolean))].slice(0, max);
}

function readKnowledgeTagScope(scope) {
    return parseKnowledgeTags(scope.tagNames ?? [scope.tagName ?? scope.tag]);
}

module.exports = { parseKnowledgeTags, readKnowledgeTagScope };
