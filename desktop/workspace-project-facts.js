'use strict';

const path = require('node:path');
const ts = require('typescript');
const { collectTypeScriptSymbols, fallbackPythonSymbols } = require('./workspace-semantic-index');

function tableFacts(text, line, facts) {
    const sql = text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, value => value.replace(/[^\n]/g, ' '));
    const tables = /\b(create\s+table|alter\s+table|drop\s+table|insert\s+into|delete\s+from|update|from|join|references)\s+(?:if\s+(?:not\s+)?exists\s+)?(?:["`]?\w+["`]?\.)?["`]?([a-z_]\w*)["`]?/gi;
    let cursor = 0, currentLine = line;
    for (const match of sql.matchAll(tables)) {
        if (facts.tables.length >= 400) { facts.partial = true; break; }
        for (let i = cursor; i < match.index; i++) if (sql.charCodeAt(i) === 10) currentLine++;
        cursor = match.index;
        const operation = match[1].toLowerCase().replace(/\s+/g, ' ');
        const table = match[2].toLowerCase();
        const item = { operation, table, line: currentLine };
        const tail = sql.slice(match.index + match[0].length, match.index + match[0].length + 16000);
        if (operation === 'create table') {
            // 只取列名和基本类型，不能把默认值、表达式或完整 SQL 写进持久缓存。
            item.columns = [];
            let depth = 0, start = 0;
            for (let i = 0; i < tail.length; i++) {
                if (tail[i] === '(' && ++depth === 1) start = i + 1;
                if (depth === 1 && [',', ')'].includes(tail[i])) {
                    const field = /^\s*["`]?(\w+)["`]?\s+(\w+)/.exec(tail.slice(start, i));
                    if (field && !/^(constraint|primary|unique|foreign|check)$/i.test(field[1])) item.columns.push(field[1] + ' ' + field[2]);
                    start = i + 1;
                }
                if (tail[i] === ')' && --depth <= 0) break;
            }
        }
        if (operation === 'alter table') {
            const alteration = /^\s*(add|drop|rename|alter)\s+(?:column\s+)?(?:if\s+(?:not\s+)?exists\s+)?["`]?(\w+)["`]?(?:\s+(\w+))?/i.exec(tail);
            if (alteration) item.change = alteration.slice(1).filter(Boolean).join(' ');
        }
        facts.tables.push(item);
    }
}

// 非语法树语言仅提供声明与本地引用线索，显式标明部分分析。
function nativeFacts(file, text, facts) {
    facts.partial = true;
    const rows = text.split('\n');
    for (let index = 0; index < rows.length && facts.symbols.length + facts.imports.length < 1000; index++) {
        const row = rows[index].trim().slice(0, 1000), line = index + 1;
        if (!row || /^(?:\/\/|\/\*|\*|#(?!include))/.test(row)) continue;
        const type = /\b(class|record|enum|struct|interface|trait|namespace|type|mod)\s+([A-Za-z_]\w*)/.exec(row);
        const fn = /\b(?:func(?:\s+\([^)]*\))?|fn)\s+([A-Za-z_]\w*)\s*[(<[]/.exec(row);
        const method = !/\.(?:rs|go)$/i.test(file) && !/^(?:return|throw|new|if|while|switch|for)\b/.test(row)
            && /\b[\w<>:*]+\s+[*&]?([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?(?:throws\s+\w+\s*)?(?:\{|=>|$)/.exec(row);
        const name = type?.[2] || fn?.[1] || method?.[1];
        if (name && name.length <= 160) facts.symbols.push({ name, kind: type?.[1] || 'function', line, column: rows[index].indexOf(name) + 1 });
        const include = /^#include\s*"([\w./-]+)"/.exec(row);
        if (include) facts.imports.push({ spec: include[1], line });
        if (/\.rs$/i.test(file) && type?.[1] === 'mod' && row.endsWith(';')) facts.imports.push({ spec: name + '.rs', line });
    }
    return facts;
}

function extractProjectFacts(root, file, text) {
    const absolute = path.join(root, file);
    const facts = { symbols: [], imports: [], calls: [], endpoints: [], mounts: [], tables: [] };
    if (/\.(?:java|cs|go|rs|c|cc|cpp|cxx|h|hpp|hh|hxx)$/i.test(file)) return nativeFacts(file, text, facts);
    if (/\.sql$/i.test(file)) {
        tableFacts(text, 1, facts);
        return facts;
    }
    if (/\.json$/i.test(file)) {
        text.split('\n').forEach((line, index) => {
            if (/\b(?:create|alter|drop)\s+table\b/i.test(line)) tableFacts(line.replace(/\\n/g, ' '), index + 1, facts);
        });
        return facts;
    }
    if (/\.pyi?$/i.test(file)) {
        facts.symbols = fallbackPythonSymbols({ file: absolute, text }, root, '');
        text.split('\n').forEach((row, index) => {
            const bounded = row.slice(0, 1000);
            const match = /^\s*from\s+(\.*)(\w[\w.]*)\s+import\s+(\w+)(?:\s+as\s+(\w+))?/.exec(bounded);
            if (match) facts.imports.push({ spec: (match[1] ? './' + '../'.repeat(match[1].length - 1) : '/') + match[2].replace(/\./g, '/'),
                imported: match[3], local: match[4] || match[3], line: index + 1 });
            for (const call of bounded.matchAll(/\b(\w+)\s*\(/g)) facts.calls.push({ local: call[1], line: index + 1 });
        });
        for (const item of text.matchAll(/("""|''')([\s\S]*?)\1/g)) tableFacts(item[2], text.slice(0, item.index).split('\n').length, facts);
        return facts;
    }
    const source = ts.createSourceFile(absolute, text, ts.ScriptTarget.Latest, true);
    facts.partial = Boolean(source.parseDiagnostics.length);
    const line = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    facts.symbols = collectTypeScriptSymbols(source, root, absolute).filter(item => item.name.length <= 160)
        .map(({ name, kind, line, column }) => ({ name, kind, line, column }));
    const literal = node => node && ts.isStringLiteralLike(node) ? node.text : '';
    const required = node => node && ts.isCallExpression(node) && node.expression.getText(source) === 'require' ? literal(node.arguments[0]) : '';
    const bindings = new Map();
    function bind(node, spec, local = '', imported = '*') {
        if (!spec || !spec.startsWith('.') || spec.length > 240) return;
        facts.imports.push({ spec, local, imported, line: line(node) });
        if (local) bindings.set(local, spec);
    }
    function visit(node) {
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)
            && ['exports', 'module.exports'].includes(node.left.expression.getText(source)) && node.left.name.text.length <= 160) {
            facts.symbols.push({ name: node.left.name.text, kind: 'export', line: line(node.left),
                column: source.getLineAndCharacterOfPosition(node.left.name.getStart(source)).character + 1 });
        }
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            const spec = literal(node.moduleSpecifier);
            const clause = node.importClause;
            bind(node, spec, clause?.name?.text, 'default');
            const named = clause?.namedBindings;
            if (named?.name) bind(node, spec, named.name.text);
            for (const item of named?.elements || []) bind(node, spec, item.name.text, item.propertyName?.text || item.name.text);
        }
        if (ts.isVariableDeclaration(node) && node.initializer) {
            const spec = required(node.initializer);
            if (spec && ts.isIdentifier(node.name)) bind(node, spec, node.name.text);
            if (spec && ts.isObjectBindingPattern(node.name)) {
                for (const item of node.name.elements) bind(item, spec, item.name.text, item.propertyName?.text || item.name.text);
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
    function endpoint(node, method, route, role, extra = {}) {
        if (!route.startsWith('/') || route.length > 240) return;
        const url = route.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
        if (/^\/[\w./:{}-]*$/.test(url)) facts.endpoints.push({ role, method: method.toUpperCase(), url, line: line(node), ...extra });
    }
    function walk(node, caller = '') {
        if (ts.isFunctionLike(node)) caller = node.name?.text || node.parent?.name?.text || caller;
        if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
            const value = ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map(part => ' $1 ' + part.literal.text).join('') : node.text;
            if (/\b(?:select|create\s+table|alter\s+table|drop\s+table|insert\s+into|delete\s+from|update\s+\w+\s+set)\b/i.test(value)) tableFacts(value, line(node), facts);
        }
        if (ts.isCallExpression(node)) {
            const fn = node.expression, method = fn.name?.text || fn.text || '';
            const owner = fn.expression?.text || '';
            const local = owner || method;
            const [arg, options] = node.arguments;
            if (bindings.has(local)) facts.calls.push({ local, member: owner ? method : '', caller, line: line(node) });
            if (method === 'require' && !ts.isVariableDeclaration(node.parent) && literal(arg)) bind(node, literal(arg));
            let url = literal(arg);
            if (arg && ts.isTemplateExpression(arg)) {
                url = arg.head.text + arg.templateSpans.map(part => (part.expression.text === 'API_BASE' ? '/api' : ':param') + part.literal.text).join('');
            }
            if (method === 'use' && bindings.has(options?.text)) facts.mounts.push({ spec: bindings.get(options.text), prefix: url });
            if (/^(?:fetch|apiFetch|apiJson)$/i.test(method)) {
                const verb = options && ts.isObjectLiteralExpression(options) && options.properties.find(item => item.name?.text === 'method');
                if (!verb || literal(verb.initializer)) endpoint(node, literal(verb?.initializer) || 'GET', url, 'client');
            }
            if (/^(get|post|delete|put|patch|head|options)$/i.test(method)) {
                if (/^(axios|api|http|client)$/i.test(owner)) endpoint(node, method, url, 'client');
                else if (/router$|^(app|server|fastify)$/i.test(owner)) endpoint(node, method, url, 'server', {
                    middleware: node.arguments.slice(1, -1).map(item => item.text || item.expression?.text).filter(name => /^[\w$]+$/.test(name || '')).slice(0, 12)
                });
            }
        }
        ts.forEachChild(node, child => walk(child, caller));
    }
    walk(source);
    return facts;
}

module.exports = { extractProjectFacts };
