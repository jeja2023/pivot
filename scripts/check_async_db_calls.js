const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const SERVER_DIR = path.resolve(__dirname, '../server');
const jsonMode = process.argv.includes('--json');
const enforceMode = process.argv.includes('--enforce');

function findJsFiles(dir) {
    let results = [];
    if (!fs.existsSync(dir)) return results;
    const list = fs.readdirSync(dir, { withFileTypes: true });
    for (const item of list) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
            if (['node_modules', '.git', 'coverage', 'dist', 'build'].includes(item.name)) continue;
            results = results.concat(findJsFiles(full));
        } else if (item.name.endsWith('.js')) {
            results.push(full);
        }
    }
    return results;
}

// This gate protects code that can run in response to a request. Startup
// migrations and operator scripts intentionally use synchronous SQLite APIs and
// are neither request-path code nor meaningful Promise findings.
const targetFiles = [
    ...findJsFiles(path.join(SERVER_DIR, 'routes')),
    ...findJsFiles(path.join(SERVER_DIR, 'services'))
];

if (!jsonMode) console.log(`Scanning ${targetFiles.length} request-path files across server/routes and server/services...`);

// Known DB and Async primitives
const DB_PRIMITIVES = new Set([
    'queryOne', 'query', 'execute', 'transaction', 'withTransaction',
    'queryOneAsync', 'queryAsync', 'executeAsync'
]);

const DB_OBJECT_METHODS = new Set([
    'queryOne', 'query', 'execute', 'transaction', 'withTransaction',
    'listWorkflowsForUser', 'getWorkflowVersionContext', 'getWorkflowVersionById',
    'createWorkflow', 'updateWorkflow', 'deleteWorkflow',
    'listRunsForUser', 'getRunById', 'createRun', 'updateRun',
    'updateAgentRunTitleAndGoal', 'softDeleteRun', 'deleteRun', 'getRunStatsForUser'
]);

// AST recursive walker
function walkAst(node, parent, visitor) {
    if (!node || typeof node !== 'object') return;
    node.parent = parent;
    visitor(node, parent);
    for (const key of Object.keys(node)) {
        if (key === 'parent') continue;
        const child = node[key];
        if (Array.isArray(child)) {
            for (const c of child) {
                if (c && typeof c === 'object' && c.type) {
                    walkAst(c, node, visitor);
                }
            }
        } else if (child && typeof child === 'object' && child.type) {
            walkAst(child, node, visitor);
        }
    }
}

// Pass 1: Collect all async functions and methods defined across the codebase
const asyncFunctions = new Map(); // function name -> Set of filePaths

for (const filePath of targetFiles) {
    const code = fs.readFileSync(filePath, 'utf8');
    let ast;
    try {
        ast = acorn.parse(code, { ecmaVersion: 'latest', locations: true, sourceType: 'script' });
    } catch (err) {
        try {
            ast = acorn.parse(code, { ecmaVersion: 'latest', locations: true, sourceType: 'module' });
        } catch (err2) {
            console.error(`Failed to parse ${filePath}: ${err2.message}`);
            continue;
        }
    }

    walkAst(ast, null, (node, _parent) => {
        // 异步生成器返回迭代器而非 Promise，由 for await 或 yield* 消费。
        if (node.type === 'FunctionDeclaration' && node.async && !node.generator && node.id?.name) {
            if (!asyncFunctions.has(node.id.name)) asyncFunctions.set(node.id.name, new Set());
            asyncFunctions.get(node.id.name).add(filePath);
        } else if (node.type === 'VariableDeclarator' && node.id?.name) {
            if (node.init && (node.init.type === 'ArrowFunctionExpression' || node.init.type === 'FunctionExpression') && node.init.async && !node.init.generator) {
                if (!asyncFunctions.has(node.id.name)) asyncFunctions.set(node.id.name, new Set());
                asyncFunctions.get(node.id.name).add(filePath);
            }
        } else if (node.type === 'Property' && node.value && (node.value.type === 'ArrowFunctionExpression' || node.value.type === 'FunctionExpression') && node.value.async && !node.value.generator) {
            if (node.key?.name) {
                if (!asyncFunctions.has(node.key.name)) asyncFunctions.set(node.key.name, new Set());
                asyncFunctions.get(node.key.name).add(filePath);
            }
        } else if (node.type === 'MethodDefinition' && node.value?.async && !node.value.generator && node.key?.name) {
            if (!asyncFunctions.has(node.key.name)) asyncFunctions.set(node.key.name, new Set());
            asyncFunctions.get(node.key.name).add(filePath);
        }
    });
}

if (!jsonMode) console.log(`Found ${asyncFunctions.size} async functions/methods across codebase.`);

// Pass 2: Check all CallExpressions
const findings = [];

function canReturnValue(node) {
    if (!node || typeof node !== 'object') return false;
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return false;
    if (node.type === 'ReturnStatement') return Boolean(node.argument);
    return Object.entries(node).some(([key, child]) => key !== 'parent'
        && (Array.isArray(child) ? child.some(canReturnValue) : canReturnValue(child)));
}

function isLocalSyncDeclaration(node, name) {
    for (let scope = node.parent; scope; scope = scope.parent) {
        if (!['BlockStatement', 'Program'].includes(scope.type)) continue;
        const declaration = scope.body.find(item => item.type === 'FunctionDeclaration' && item.id?.name === name);
        if (declaration) return declaration.async !== true && !canReturnValue(declaration.body);
        const shadowed = scope.body.some(item => item.type === 'VariableDeclaration'
            && item.declarations.some(binding => binding.id.type === 'Identifier' && binding.id.name === name));
        if (shadowed) return false;
    }
    return false;
}

function isAwaitedOrHandled(node) {
    let curr = node;
    while (curr && curr.parent) {
        const p = curr.parent;
        if (p.type === 'AwaitExpression') return true;
        if (p.type === 'ReturnStatement') return true;
        if (p.type === 'ArrowFunctionExpression' && p.body === curr) return true; // implicit return
        if (p.type === 'VariableDeclarator' && p.init === curr && p.id.type === 'Identifier'
            && p.parent.kind === 'const' && p.parent.declarations.length === 1) {
            const siblings = p.parent.parent?.body;
            const next = Array.isArray(siblings) ? siblings[siblings.indexOf(p.parent) + 1] : null;
            const handler = next?.type === 'ExpressionStatement' && next.expression;
            // 并行任务可能先启动并紧接登记拒绝处理，最后由更下游的 Promise.all 统一收尾。
            if (handler?.type === 'CallExpression' && handler.callee.type === 'MemberExpression'
                && handler.callee.object.name === p.id.name && handler.callee.property.name === 'catch'
                && handler.arguments.length === 1 && ['ArrowFunctionExpression', 'FunctionExpression'].includes(handler.arguments[0].type)) return true;
        }
        
        // Inside Promise.all, Promise.allSettled, Promise.race
        if (p.type === 'ArrayExpression' && p.parent && p.parent.type === 'CallExpression') {
            const callee = p.parent.callee;
            if (callee && callee.type === 'MemberExpression' && callee.object?.name === 'Promise') {
                return true;
            }
        }
        
        // Chained with .then, .catch, .finally
        if (p.type === 'MemberExpression' && p.object === curr && (p.property?.name === 'then' || p.property?.name === 'catch' || p.property?.name === 'finally')) {
            return true;
        }

        // Passed into setImmediate, setTimeout, setInterval, asyncHandler, logAction
        if (p.type === 'CallExpression' && p.callee) {
            const calleeName = p.callee.name || p.callee.property?.name;
            if (['setImmediate', 'setTimeout', 'setInterval', 'asyncHandler', 'on', 'addEventListener', 'logAction'].includes(calleeName)) {
                return true;
            }
        }

        // Yield expression
        if (p.type === 'YieldExpression') return true;

        curr = p;
    }
    return false;
}

for (const filePath of targetFiles) {
    // Skip this script itself
    if (filePath.endsWith('check_async_db_calls.js')) continue;

    const code = fs.readFileSync(filePath, 'utf8');
    const lines = code.split('\n');
    let ast;
    try {
        ast = acorn.parse(code, { ecmaVersion: 'latest', locations: true, sourceType: 'script' });
    } catch (err) {
        try {
            ast = acorn.parse(code, { ecmaVersion: 'latest', locations: true, sourceType: 'module' });
        } catch (err2) {
            continue;
        }
    }

    walkAst(ast, null, (node, _parent) => {
        if (node.type !== 'CallExpression') return;

        let calleeName = null;
        let isDbPrimitive = false;
        let isDbObjectMethod = false;
        let isKnownAsync = false;

        if (node.callee.type === 'Identifier') {
            calleeName = node.callee.name;
            if (DB_PRIMITIVES.has(calleeName)) isDbPrimitive = true;
            if (asyncFunctions.has(calleeName) && !isLocalSyncDeclaration(node, calleeName)) isKnownAsync = true;
        } else if (node.callee.type === 'MemberExpression') {
            const propName = node.callee.property?.name;
            calleeName = propName;
            if (DB_OBJECT_METHODS.has(propName)) isDbObjectMethod = true;
            // A method name alone is not sufficient evidence that an object
            // method returns a Promise: `yaml.load()` and SQLite
            // `statement.all()` are synchronous yet share common names with
            // async methods elsewhere. Keep member checks to the explicit DB
            // API vocabulary above; identifier calls still use the collected
            // async-function set.
        }

        if (isDbPrimitive || isDbObjectMethod || isKnownAsync) {
            if (!isAwaitedOrHandled(node)) {
                const loc = node.loc.start;
                const lineContent = lines[loc.line - 1] ? lines[loc.line - 1].trim() : '';
                
                // Skip if this is a factory or definition e.g. createAgentNotificationFactory(...)
                if (calleeName && calleeName.startsWith('create') && calleeName.endsWith('Factory')) return;
                // Skip logger calls e.g. logger.info(...)
                if (node.callee.type === 'MemberExpression' && node.callee.object?.name === 'logger') return;
                if (node.callee.type === 'MemberExpression' && node.callee.object?.name === 'console') return;

                findings.push({
                    file: path.relative(path.resolve(__dirname, '..'), filePath),
                    line: loc.line,
                    column: loc.column,
                    callee: calleeName,
                    type: isDbPrimitive ? 'DB_PRIMITIVE' : (isDbObjectMethod ? 'DB_METHOD' : 'ASYNC_FUNCTION'),
                    code: lineContent
                });
            }
        }
    });
}

function findingSignature(finding) {
    return `${finding.file}|${finding.callee}|${finding.code}`;
}

if (jsonMode) {
    process.stdout.write(JSON.stringify(findings));
    process.exit(0);
}

if (enforceMode) {
    const { isAllowedFinding, validateAllowlist } = require('./async-db-calls-allowlist');
    const staleAllowlist = validateAllowlist(targetFiles.map(file => path.relative(path.resolve(__dirname, '..'), file)));
    if (staleAllowlist.length) {
        console.error(`异步/数据库调用白名单检查失败：${staleAllowlist.length} 条失效或脱靶登记。`);
        staleAllowlist.forEach(item => console.error(`  ${item}`));
        process.exit(1);
    }
    const unexpected = findings.filter(finding => !isAllowedFinding(finding));
    if (unexpected.length) {
        console.error(`异步/数据库调用检查失败：发现 ${unexpected.length} 项未进入白名单的调用。`);
        unexpected.forEach(finding => console.error(`  ${finding.file}:${finding.line}:${finding.column} [${finding.callee}] ${finding.code}`));
        console.error('请等待调用、显式处理 Promise，或在确认属于既有遗留边界后登记稳定源码签名。');
        process.exit(1);
    }
}

console.log(`\n=== SCAN COMPLETE: Found ${findings.length} unawaited async/DB calls (${enforceMode ? 'all allowlisted' : 'report only'}) ===\n`);

const grouped = {};
for (const f of findings) {
    if (!grouped[f.file]) grouped[f.file] = [];
    grouped[f.file].push(f);
}

for (const [file, items] of Object.entries(grouped)) {
    console.log(`\n📁 ${file} (${items.length} items):`);
    for (const item of items) {
        console.log(`  L${item.line}:${item.column} [${item.type}] ${item.callee} -> ${item.code}`);
    }
}

module.exports = { findingSignature };
