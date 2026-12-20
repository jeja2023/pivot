'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { Worker, parentPort, workerData } = require('node:worker_threads');
const { semanticCacheRoot } = require('./workspace-semantic-index');
const { excluded } = require('./workspace-check');
const { workspaceError } = require('../server/services/local-workspace-connector-tools');

const hash = value => createHash('sha256').update(value).digest('hex');
const symbolFiles = { java: ['.java'], go: ['.go'], rust: ['.rs'], csharp: ['.cs'],
    cpp: ['.cc', '.cpp', '.cxx', '.h', '.hpp', '.hxx', '.hh'], c: ['.c', '.h'] };
const extensions = ['.js', '.ts', '.jsx', '.tsx', '.cjs', '.mjs', '.cts', '.mts', '.py', '.pyi', '.sql', '.json', '.java', '.cs', '.go', '.rs', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.hh', '.hxx'];

function indexFiles({ root, files, cache }) {
    const { extractProjectFacts } = require('./workspace-project-facts');
    let previous = new Map();
    try {
        if (fs.statSync(cache).size <= 64 * 1024 * 1024) previous = new Map(JSON.parse(fs.readFileSync(cache, 'utf8')));
    } catch (_) { /* 首次运行或缓存损坏时按当前授权文件重建。 */ }
    const records = new Map();
    let bytes = 0, reused = 0, skipped = 0, partial = 0;
    for (const file of files) {
        const absolute = path.join(root, file);
        try {
            const stat = fs.lstatSync(absolute);
            if (!stat.isFile() || stat.nlink !== 1 || path.relative(fs.realpathSync(absolute), absolute)
                || stat.size > 2 * 1024 * 1024 || bytes + stat.size > 256 * 1024 * 1024) {
                skipped++;
                continue;
            }
            const data = fs.readFileSync(absolute);
            bytes += data.length;
            if (data.length !== stat.size || data.includes(0) || !isUtf8(data)) { skipped++; continue; }
            const digest = hash(data);
            const saved = previous.get(file);
            const hit = saved?.digest === digest;
            const facts = hit ? saved.facts : extractProjectFacts(root, file, data.toString('utf8'));
            if (hit) reused++;
            if (facts.partial) partial++;
            records.set(file, { digest, facts });
        } catch (_) { skipped++; }
    }
    const removed = [...previous.keys()].filter(key => !records.has(key)).length;
    let persistent = true;
    if (removed || reused !== records.size) {
        const temp = cache + '.' + randomUUID() + '.tmp';
        try {
            const content = JSON.stringify([...records]);
            if (Buffer.byteLength(content) > 64 * 1024 * 1024) throw new Error('索引缓存超过上限。');
            fs.mkdirSync(path.dirname(cache), { recursive: true, mode: 0o700 });
            fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
            fs.renameSync(temp, cache);
        } catch (_) {
            persistent = false;
            try { fs.rmSync(temp, { force: true }); } catch (_) { /* 保留上一次完整缓存。 */ }
        }
    }
    return { records, index: { scannedFiles: records.size, changedFiles: records.size - reused, reusedFiles: reused, removedFiles: removed,
        skippedFiles: skipped, partialFiles: partial, persistent } };
}

function append(map, key, item) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
}

function analyze(input) {
    const { records, index } = indexFiles(input);
    const { task, changed } = input;
    const { limit, depth, paths = [] } = task;
    const query = task.query.toLowerCase();
    if (task.action === 'workspace.symbols') {
        const symbols = [];
        for (const [file, { facts }] of records) {
            if (!symbolFiles[task.language]?.includes(path.extname(file).toLowerCase())) continue;
            if (task.path !== '.' && task.path !== file && !file.startsWith(task.path + '/')) continue;
            for (const item of facts.symbols) {
                if (!item.name.toLowerCase().includes(query)) continue;
                if (symbols.length >= limit) return { index, symbols, truncated: true };
                symbols.push({ ...item, path: file });
            }
        }
        return { index, symbols, truncated: false };
    }
    const seeds = new Set([...paths, ...(!query && !paths.length ? changed : [])]);
    const candidates = new Set([...records.keys(), ...changed]);
    const resolve = (file, spec) => {
        const key = spec.startsWith('/') ? spec.slice(1) : path.posix.join(path.posix.dirname(file), spec);
        return [key, ...extensions.flatMap(ext => [key + ext, key + '/index' + ext]), key + '/__init__.py',
            ...(key.endsWith('.js') ? [key.slice(0, -3) + '.ts'] : [])].find(name => candidates.has(name));
    };
    const prefixes = new Map(), routes = new Map(), tables = new Map(), consumers = new Map();
    const dependencies = [], calls = [], endpoints = [], schema = [], symbols = [];
    const matches = value => query && value.toLowerCase().includes(query);
    const edge = (from, to, kind) => {
        if (!from || !to || from === to) return;
        append(consumers, to, { path: from, via: to, kind });
    };
    for (const [file, { facts }] of records) {
        for (const mount of facts.mounts) {
            const target = resolve(file, mount.spec);
            if (target && /^\/[\w/-]*$/.test(mount.prefix)) append(prefixes, target, mount.prefix);
        }
    }
    for (const [file, { facts }] of records) {
        if (matches(file)) seeds.add(file);
        for (const item of facts.symbols) {
            if (matches(item.name)) seeds.add(file);
            if (!query || matches(item.name)) symbols.push({ ...item, path: file });
        }
        const imports = new Map(), seen = new Set();
        for (const link of facts.imports) {
            const target = resolve(file, link.spec);
            if (!target) continue;
            if (link.local) imports.set(link.local, { target, imported: link.imported });
            if (seen.has(target)) continue;
            seen.add(target);
            dependencies.push({ path: file, line: link.line, target });
            edge(file, target, 'import');
        }
        for (const call of facts.calls) {
            const link = imports.get(call.local);
            if (!link) continue;
            const name = call.member || (link.imported === '*' ? call.local : link.imported);
            if (matches(name)) seeds.add(file);
            const declaration = records.get(link.target)?.facts.symbols.find(value => value.name === name);
            calls.push({ path: file, line: call.line, caller: call.caller, name, target: link.target, targetLine: declaration?.line });
        }
        for (const item of facts.endpoints) {
            const bases = item.role === 'server' ? prefixes.get(file) || [''] : [''];
            for (const base of bases) {
                const url = (base + item.url).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
                if (matches(url)) seeds.add(file);
                const key = item.method + ' ' + url.replace(/\/(?::\w+|\{\w+\})(?=\/|$)/g, '/:param');
                append(routes, key, { ...item, url, path: file });
            }
        }
        for (const item of facts.tables) {
            if (matches(item.table) || item.columns?.some(matches) || matches(item.change || '')) seeds.add(file);
            const row = { ...item, path: file, migration: /(?:^|\/)migrations?\//i.test(file) || /^(alter|drop)/.test(item.operation) };
            append(tables, item.table, row);
        }
    }
    for (const items of routes.values()) {
        const servers = items.filter(item => item.role === 'server'), clients = items.filter(item => item.role === 'client');
        for (const item of items) {
            const partners = item.role === 'server' ? clients : servers;
            endpoints.push({ ...item, related: partners.slice(0, 10).map(({ path, line }) => ({ path, line })), more: partners.length > 10 });
            if (partners.length > 10) index.partialLinks = true;
            for (const partner of partners.slice(0, 10)) edge(item.path, partner.path, 'http');
        }
    }
    const relatedTables = new Set();
    for (const [table, items] of tables) {
        const ddl = items.filter(item => /^(create|alter|drop)/.test(item.operation));
        if (items.some(item => seeds.has(item.path))) relatedTables.add(table);
        for (const item of items) {
            schema.push(item);
            for (const definition of ddl.slice(0, 32)) edge(item.path, definition.path, 'table');
        }
        if (ddl.length > 32) index.partialLinks = true;
    }
    const visited = new Set(seeds), impact = [];
    let queue = [...seeds];
    for (let distance = 1; distance <= depth && queue.length; distance++) {
        const next = [];
        for (const file of queue) {
            for (const item of consumers.get(file) || []) {
                if (visited.has(item.path)) continue;
                visited.add(item.path);
                impact.push({ ...item, distance });
                next.push(item.path);
            }
        }
        queue = next;
    }
    const all = !query && !seeds.size;
    const results = {};
    let truncated = Boolean(index.skippedFiles || index.partialFiles || index.partialLinks);
    for (const [name, items] of Object.entries({ symbols, calls, dependencies, endpoints, schema, impact })) {
        const selected = items.filter(item => all || visited.has(item.path) || visited.has(item.target)
            || name === 'schema' && relatedTables.has(item.table));
        if (name !== 'impact') {
            const score = item => [item.name, item.table, item.url].some(value => value && matches(value)) ? 0
                : relatedTables.has(item.table) && /^(create|alter|drop)/.test(item.operation) ? 1
                    : seeds.has(item.path) || seeds.has(item.target) ? 2 : 3;
            selected.sort((a, b) => score(a) - score(b));
        }
        if (selected.length > limit || selected.some(item => item.columns?.length > 80)) truncated = true;
        results[name] = selected.slice(0, limit).map(item => item.columns ? { ...item, columns: item.columns.slice(0, 80) } : item);
    }
    const tests = [...visited].filter(file => /(?:^|\/)(?:tests?\/|test_)|\.(?:spec|test)\.|_test\.go$|tests?\.(?:java|cs|cpp|c|rs)$/i.test(file));
    return { index, seeds: [...seeds].slice(0, limit), ...results, tests: tests.slice(0, limit), truncated: truncated || seeds.size > limit || tests.length > limit,
        notice: '静态候选关系，需读取原文确认。动态路径、别名、运行期注册、权限效果及已删除定义可能无法推断。' };
}

if (workerData?.projectIndex) parentPort.postMessage(analyze(workerData));

async function analyzeWorkspace(root, task, { git, changed, env, signal }) {
    const listing = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.', ':(exclude).pivot-worktrees']);
    const allowed = file => file && !excluded(file) && file.length <= 240 && !/[\\:\u0000-\u001f]/.test(file)
        && !file.split('/').some(part => !part || part === '..' || part === '.');
    const files = [...new Set(listing.split('\0').filter(file => allowed(file) && extensions.includes(path.extname(file).toLowerCase())
        && (!file.endsWith('.json') || /schema.*\.json$/i.test(path.basename(file)))))].sort();
    if (files.length > 20000) throw workspaceError('项目超过两万个源码文件，请缩小授权仓库后重试。', 'LOCAL_WORKSPACE_INDEX_LIMIT', 413);
    signal?.throwIfAborted();
    const cache = path.join(semanticCacheRoot(env), hash(root) + '.project-v3.json');
    return new Promise((resolve, reject) => {
        const worker = new Worker(__filename, { workerData: { projectIndex: true, root, task, files, changed: changed.filter(allowed), cache },
            resourceLimits: { maxOldGenerationSizeMb: 512 } });
        const fail = () => reject(workspaceError('工程分析中断或超过资源上限，请缩小仓库后重试。', 'LOCAL_WORKSPACE_INDEX_FAILED', 422));
        const stop = () => { void worker.terminate(); fail(); };
        const timeout = setTimeout(stop, 180000);
        signal?.addEventListener('abort', stop, { once: true });
        worker.once('message', resolve);
        worker.once('error', fail);
        worker.once('exit', () => {
            clearTimeout(timeout);
            signal?.removeEventListener('abort', stop);
            fail();
        });
    });
}

module.exports = { analyzeWorkspace };
