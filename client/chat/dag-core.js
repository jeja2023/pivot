/* Agent DAG 核心数据、节点、连线与布局辅助函数（拆自 agents-dag-editor.js） */



const SVG_NS = 'http://www.w3.org/2000/svg';

const NODE_WIDTH = 188;

const NODE_HEIGHT = 62;

const NODE_GAP_X = 72;

const NODE_GAP_Y = 30;

const PADDING = 24;

const DEFAULT_VIEW_SCALE = 0.72;

const SCALE_MIN = 0.3;

const SCALE_MAX = 2.5;

const MIN_CONTENT_WIDTH = 960;

const MIN_CONTENT_HEIGHT = 360;
const dagNodeTestOutputs = new Map();
let dagNodeTestContextKey = '';
let dagNodeTestSession = 0;
let dagNodeTestInputsKey = '';
const dagNodeTestDigests = new Map();
const dagNodeTestRequests = new Map();
const dagNodeExpiredTests = new Map();

// 工作流是无限画布：允许节点越过默认原点向左、向上布局，同时保留足够大的
// 安全边界，避免异常数据把 SVG / 小地图扩展到不可渲染的尺寸。
const DAG_COORDINATE_MIN = -100000;

const DAG_COORDINATE_MAX = 100000;

function clampDagCoordinate(value, fallback = 0) {
        const coordinate = Number(value);
        if (!Number.isFinite(coordinate)) return fallback;
        return Math.max(DAG_COORDINATE_MIN, Math.min(DAG_COORDINATE_MAX, coordinate));
    }

const dagEscapeHtml = (typeof window !== 'undefined' && window.Pivot?.legacy?.PivotSafeHtml && window.Pivot.legacy.PivotSafeHtml.escapeHtml)
        || ((value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));

const dagEscapeAttr = (typeof window !== 'undefined' && window.Pivot?.legacy?.PivotSafeHtml && window.Pivot.legacy.PivotSafeHtml.escapeAttr)
        || ((value) => dagEscapeHtml(value).replace(/"/g, '&quot;'));

function uniqueId(existing, base = 'node') {
        let i = existing.length + 1;
        const set = new Set(existing);
        while (set.has(`${base}_${i}`)) i += 1;
        return `${base}_${i}`;
    }

function clampDependsOn(nodes) {
        const ids = new Set(nodes.map(n => n.id));
        nodes.forEach(node => {
            node.dependsOn = (node.dependsOn || []).filter(dep => ids.has(dep) && dep !== node.id);
        });
    }

function toolValue(tool) {
        return tool?.fullName || tool?.name || '';
    }

function autoLayout(nodes) {
        const remaining = new Map(nodes.map(n => [n.id, new Set(n.dependsOn || [])]));
        const layers = [];
        const placed = new Set();
        // 兜底：节点数 <= 50 时层次清晰；更多节点也接受较粗略布局
        while (placed.size < nodes.length) {
            const layer = [];
            nodes.forEach(node => {
                if (placed.has(node.id)) return;
                const deps = remaining.get(node.id);
                const ready = [...deps].every(dep => placed.has(dep));
                if (ready) layer.push(node);
            });
            if (layer.length === 0) {
                // 出现环时把还没排的节点全部放到下一层，避免死循环
                nodes.forEach(node => {
                    if (!placed.has(node.id)) layer.push(node);
                });
            }
            layers.push(layer);
            layer.forEach(node => placed.add(node.id));
        }
        layers.forEach((layer, layerIndex) => {
            layer.forEach((node, slot) => {
                node._x = PADDING + layerIndex * (NODE_WIDTH + NODE_GAP_X);
                node._y = PADDING + slot * (NODE_HEIGHT + NODE_GAP_Y);
            });
        });
    }

function findAvailableNodePosition(nodes, anchorId = '') {
        const anchor = nodes.find(node => node.id === anchorId);
        const baseX = anchor
            ? Number(anchor._x || 0) + NODE_WIDTH + NODE_GAP_X
            : PADDING;
        const baseY = anchor ? Number(anchor._y || 0) : PADDING;
        const occupied = nodes.filter(node => Number.isFinite(node._x) && Number.isFinite(node._y));
        const overlaps = (x, y) => occupied.some(node => (
            Math.abs(node._x - x) < NODE_WIDTH + 16
            && Math.abs(node._y - y) < NODE_HEIGHT + 12
        ));
        const rowStep = NODE_HEIGHT + NODE_GAP_Y;
        const maxAttempts = Math.max(12, nodes.length * 2 + 4);
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const y = baseY + attempt * rowStep;
            if (!overlaps(baseX, y)) return { x: baseX, y };
        }
        return { x: baseX + NODE_WIDTH + NODE_GAP_X, y: baseY };
    }

function placeNewNode(nodes, node, anchorId = '') {
        const position = findAvailableNodePosition(nodes.filter(item => item !== node), anchorId);
        node._x = position.x;
        node._y = position.y;
        return node;
    }

function dagToolShortName(value = '') {
        return String(value || '').trim().replace(/^mcp\.\d+\./, '');
    }

function normalizeDagNodeInputAndUi(node = {}) {
        const input = node?.input && typeof node.input === 'object' && !Array.isArray(node.input)
            ? { ...node.input }
            : {};
        const savedUi = node?.ui && typeof node.ui === 'object' && !Array.isArray(node.ui) ? { ...node.ui } : {};
        if (dagToolShortName(node?.tool) !== 'db.run_readonly_query') {
            return { input, ui: Object.keys(savedUi).length ? savedUi : null };
        }
        const savedQueryBuilder = savedUi.queryBuilder && typeof savedUi.queryBuilder === 'object' && !Array.isArray(savedUi.queryBuilder)
            ? savedUi.queryBuilder
            : null;
        const legacyQueryBuilder = input.queryBuilder && typeof input.queryBuilder === 'object' && !Array.isArray(input.queryBuilder)
            ? input.queryBuilder
            : null;
        delete input.queryBuilder;
        const queryBuilder = savedQueryBuilder || legacyQueryBuilder;
        if (queryBuilder) savedUi.queryBuilder = queryBuilder;
        return { input, ui: Object.keys(savedUi).length ? savedUi : null };
    }

function ensureDefaults(spec) {
        const savedLayout = spec?.layout && typeof spec.layout === 'object' && !Array.isArray(spec.layout)
            ? spec.layout
            : {};
        const nodes = Array.isArray(spec?.nodes) ? spec.nodes.map(n => {
            const inputAndUi = normalizeDagNodeInputAndUi(n);
            return {
            id: String(n.id || '').trim() || 'node',
            title: String(n.title || n.id || '').trim() || '未命名',
            tool: String(n.tool || '').trim(),
            input: inputAndUi.input,
            ...(n.optionalCommentary === true ? { optionalCommentary: true } : {}),
            ...(inputAndUi.ui ? { ui: inputAndUi.ui } : {}),
            inputSchema: n.inputSchema && typeof n.inputSchema === 'object'
                ? n.inputSchema
                : (n.input_schema && typeof n.input_schema === 'object' ? n.input_schema : {}),
            outputSchema: n.outputSchema && typeof n.outputSchema === 'object'
                ? n.outputSchema
                : (n.output_schema && typeof n.output_schema === 'object' ? n.output_schema : {}),
            dependsOn: Array.isArray(n.dependsOn) ? n.dependsOn.slice() : [],
            condition: ['always', 'success', 'failure'].includes(n.condition) ? n.condition : 'success',
            when: (n.when && typeof n.when === 'object' && !Array.isArray(n.when) && n.when.source)
                ? { source: String(n.when.source || '').trim(), operator: String(n.when.operator || 'equals').trim(), value: n.when.value ?? '' }
                : null,
            retryLimit: Math.max(0, Math.min(Number.parseInt(n.retryLimit ?? n.retry_limit ?? 0, 10) || 0, 5)),
            timeoutMs: Math.max(0, Math.min(Number.parseInt(n.timeoutMs ?? n.timeout_ms ?? 0, 10) || 0, 600000)),
            onError: ['skip_dependents', 'continue', 'fallback', 'stop'].includes(String(n.onError || n.on_error || 'skip_dependents')) ? String(n.onError || n.on_error || 'skip_dependents') : 'skip_dependents',
            ...(Object.prototype.hasOwnProperty.call(n, 'fallbackOutput') || Object.prototype.hasOwnProperty.call(n, 'fallback_output')
                ? { fallbackOutput: n.fallbackOutput ?? n.fallback_output }
                : {}),
            cache: n.cache !== false,
            joinMode: ['all', 'any_active'].includes(String(n.joinMode || n.join_mode || 'all')) ? String(n.joinMode || n.join_mode || 'all') : 'all',
            // 优先读取独立布局元数据，同时兼容旧版节点内坐标。
            _x: Number.isFinite(Number(savedLayout[n.id]?.x ?? n._x)) ? clampDagCoordinate(savedLayout[n.id]?.x ?? n._x) : undefined,
            _y: Number.isFinite(Number(savedLayout[n.id]?.y ?? n._y)) ? clampDagCoordinate(savedLayout[n.id]?.y ?? n._y) : undefined
            };
        }) : [];
        nodes.forEach(ensureLlmNodeInput);
        const missingPositionNodes = nodes.filter(n => n._x === undefined || n._y === undefined);
        if (missingPositionNodes.length === nodes.length) {
            autoLayout(nodes);
        } else {
            missingPositionNodes.forEach(node => placeNewNode(nodes, node, node.dependsOn?.[0] || ''));
        }
        const rawEdges = Array.isArray(spec?.edges) ? spec.edges : [];
        const hasEdgeModel = rawEdges.length > 0 || spec?.schemaVersion === 'pivot.dag.v2';
        const edges = rawEdges
            .map(edge => ({
                from: String(edge?.from ?? edge?.source ?? '').trim(),
                to: String(edge?.to ?? edge?.target ?? '').trim(),
                route: String(edge?.route || 'default').toLowerCase() || 'default'
            }))
            ;
        nodes.forEach(node => {
            edges.filter(edge => edge.to === node.id).forEach(edge => {
                if (edge.from && edge.from !== edge.to && ['default', 'true', 'false'].includes(edge.route) && !node.dependsOn.includes(edge.from)) node.dependsOn.push(edge.from);
            });
        });
        if (hasEdgeModel) nodes.forEach(node => (node.dependsOn || []).forEach(from => {
            if (!edges.some(edge => edge.from === from && edge.to === node.id)) edges.push({ from, to: node.id, route: 'default' });
        }));
        return {
            ...(hasEdgeModel ? { schemaVersion: 'pivot.dag.v2', edges } : {}),
            ...(Array.isArray(spec?.groups) ? { groups: spec.groups } : {}),
            nodes,
            cacheEnabled: spec?.cacheEnabled !== false && spec?.cache_enabled !== false
        };
    }

function serialize(spec) {
        const nodes = spec.nodes.map(({ id, title, tool, input, ui, inputSchema, outputSchema, dependsOn, condition, when, retryLimit, timeoutMs, onError, optionalCommentary, fallbackOutput, cache, joinMode }) => {
            const inputAndUi = normalizeDagNodeInputAndUi({ tool, input, ui });
            const node = {
                id,
                title,
                tool,
                input: inputAndUi.input,
                ...(inputAndUi.ui ? { ui: inputAndUi.ui } : {}),
                inputSchema: inputSchema && typeof inputSchema === 'object' ? inputSchema : {},
                outputSchema: outputSchema && typeof outputSchema === 'object' ? outputSchema : {},
                dependsOn: [...(dependsOn || [])],
                condition,
                retryLimit: Number(retryLimit || 0),
                timeoutMs: Number(timeoutMs || 0),
                onError: onError || 'skip_dependents',
                ...(optionalCommentary === true ? { optionalCommentary: true } : {}),
                ...(fallbackOutput !== undefined ? { fallbackOutput } : {}),
                cache: cache !== false,
                joinMode: joinMode === 'any_active' ? 'any_active' : 'all'
            };
            if (when && typeof when === 'object' && String(when.source || '').trim()) {
                node.when = { source: String(when.source).trim(), operator: String(when.operator || 'equals').trim(), value: when.value ?? '' };
            }
            return node;
        });
        const layout = Object.fromEntries(spec.nodes
            .filter(node => Number.isFinite(node._x) && Number.isFinite(node._y))
            .map(node => [node.id, { x: clampDagCoordinate(node._x), y: clampDagCoordinate(node._y) }]));
        const edges = Array.isArray(spec.edges)
            ? spec.edges.map(edge => ({
                from: String(edge?.from || '').trim(),
                to: String(edge?.to || '').trim(),
                route: String(edge?.route || 'default').toLowerCase() || 'default'
            }))
            : [];
        const hasEdgeModel = Array.isArray(spec.edges) || spec.schemaVersion === 'pivot.dag.v2';
        if (hasEdgeModel) nodes.forEach(node => (node.dependsOn || []).forEach(from => {
            if (!edges.some(edge => edge.from === from && edge.to === node.id)) edges.push({ from, to: node.id, route: 'default' });
        }));
        return {
            ...(hasEdgeModel ? { schemaVersion: 'pivot.dag.v2', edges } : {}),
            nodes,
            layout,
            ...(Array.isArray(spec.groups) ? { groups: spec.groups.map(group => ({ ...group, nodeIds: (group.nodeIds || []).filter(id => nodes.some(node => node.id === id)) })).filter(group => group.nodeIds.length) } : {}),
            cacheEnabled: spec?.cacheEnabled !== false
        };
}

function readJson(text) {
        const raw = String(text || '').trim();
        if (!raw) return { nodes: [] };
        try {
            const value = JSON.parse(raw);
            if (Array.isArray(value)) return { nodes: value };
            if (value && typeof value === 'object') return value;
        } catch (e) {
            // 静默 — 编辑器会保留上次成功的快照
        }
        return null;
    }

function workflowModelOptions() {
        const canSelectModel = (typeof window !== 'undefined' && typeof window.Pivot?.legacy?.isSelectableModelForCurrentUser === 'function')
            ? window.Pivot.legacy.isSelectableModelForCurrentUser
            : (model => !model?.user_id || (typeof currentUser !== 'undefined' && String(model.user_id) === String(currentUser?.id)));
        const candidates = (typeof window !== 'undefined' && window.Pivot?.legacy) ? [
            ...(Array.isArray(window.Pivot.legacy._cachedAgentModels) ? window.Pivot.legacy._cachedAgentModels : []),
            ...(Array.isArray(window.Pivot.legacy._cachedModels) ? window.Pivot.legacy._cachedModels : [])
        ] : [];
        const seen = new Set();
        return candidates.filter(model => {
            const id = String(model?.id || '').trim();
            if (!id || seen.has(id) || model?.type === 'embedding' || !canSelectModel(model)) return false;
            seen.add(id);
            return true;
        });
    }

function defaultWorkflowModelId() {
        const models = workflowModelOptions();
        const selectedId = typeof document !== 'undefined' ? String(
            document.getElementById('model-selector')?.value
            || document.getElementById('agent-model-select')?.value
            || ''
        ).trim() : '';
        if (selectedId && models.some(model => String(model.id) === selectedId)) return selectedId;
        return String(models[0]?.id || '').trim();
    }

function defaultLlmInput(selectedNode = null) {
        return {
            model: defaultWorkflowModelId(),
            maxSteps: 20,
            systemPrompt: '你是工作流中的分析节点。请严格基于输入和上游结果完成任务，输出使用中文。',
            prompt: selectedNode
                ? `请基于上游节点「${selectedNode.title || selectedNode.id}」的输出完成分析：\n{{nodes.${selectedNode.id}.output}}`
                : '请根据本次工作流目标完成分析：\n{{goal}}',
            responseFormat: 'markdown',
            temperature: 0.2,
            maxTokens: 1200
        };
    }

function isLlmNode(node) {
        return String(node?.tool || '') === 'agent.llm';
    }

function llmNodes(nodes = []) {
        return nodes.filter(isLlmNode);
    }

function llmNodeInputText(node) {
        const input = node?.input && typeof node.input === 'object' ? node.input : {};
        return [
            input.prompt,
            input.systemPrompt,
            input.system_prompt,
            input.input,
            input.text
        ].map(value => String(value || '')).join('\n');
    }

function llmNodeReferencesWorkflowInput(node) {
        return /\{\{\s*(?:goal|run\.goal|inputs?\.|run\.inputs?\.)/i.test(llmNodeInputText(node));
    }

function validateLlmNodePlacement(nodes = []) {
        const issues = [];
        nodes.filter(isLlmNode).forEach(node => {
            const deps = Array.isArray(node.dependsOn) ? node.dependsOn : [];
            if (deps.length > 0) return;
            if (llmNodeReferencesWorkflowInput(node)) return;
            issues.push(`${node.title || node.id} 缺少上游输入，请连接数据/检索节点，或在提示词中引用 {{goal}} / {{inputs.*}}`);
        });
        return issues;
    }

function llmNodeModel(node) {
        return String(node?.input?.model || node?.input?.modelId || node?.input?.model_id || '').trim();
    }

function ensureLlmNodeInput(node) {
        if (!isLlmNode(node)) return;
        node.input = node.input && typeof node.input === 'object' ? node.input : {};
        if (!llmNodeModel(node)) {
            node.input.model = defaultWorkflowModelId();
        }
    }

function syncLlmOutputContract(node, input = null) {
        if (!isLlmNode(node)) return;
        const nextInput = input && typeof input === 'object' ? input : (node.input || {});
        const hasExplicitFormat = Object.prototype.hasOwnProperty.call(nextInput, 'responseFormat')
            || Object.prototype.hasOwnProperty.call(nextInput, 'response_format');
        if (!hasExplicitFormat) return;
        const format = String(nextInput.responseFormat || nextInput.response_format || 'markdown').trim();
        const schema = node.outputSchema && typeof node.outputSchema === 'object' && !Array.isArray(node.outputSchema)
            ? node.outputSchema
            : {};
        const schemaKeys = Object.keys(schema);
        const isDefaultStringSchema = schema.type === 'string' && schemaKeys.every(key => key === 'type');
        if (format === 'json' && isDefaultStringSchema) {
            node.outputSchema = {};
        } else if (format !== 'json' && !schemaKeys.length) {
            node.outputSchema = { type: 'string' };
        }
    }

function writeJson(textarea, spec) {
        if (!textarea) return;
        textarea.value = JSON.stringify(serialize(spec), null, 2);
        textarea.dispatchEvent(new CustomEvent('input', { bubbles: true, detail: { programmatic: true } }));
    }

function getToolSchema(tool) {
        const schema = tool?.input_schema || tool?.inputSchema || tool?.parameters || {};
        return schema && typeof schema === 'object' ? schema : {};
    }

function isDatabaseConnectionField(name = '', tool = null) {
        if (!tool?.databaseTool) return false;
        return ['connection_id', 'database_connection_id', 'mcp_server_id'].includes(normalizeFieldKey(name));
    }

function getUpstreamNodes(nodes = [], targetNodeId = '') {
    if (!targetNodeId || !Array.isArray(nodes)) return [];
    const nodeMap = new Map(nodes.map(n => [String(n?.id || ''), n]));
    const target = nodeMap.get(String(targetNodeId));
    if (!target) return [];
    const visited = new Set();
    const result = [];
    const queue = [...(Array.isArray(target.dependsOn) ? target.dependsOn : [])];

    while (queue.length > 0) {
        const currentId = String(queue.shift() || '').trim();
        if (!currentId || visited.has(currentId) || currentId === String(targetNodeId)) continue;
        visited.add(currentId);
        const node = nodeMap.get(currentId);
        if (node) {
            result.push(node);
            (Array.isArray(node.dependsOn) ? node.dependsOn : []).forEach(depId => {
                if (!visited.has(String(depId))) queue.push(String(depId));
            });
        }
    }
    // 保持在原节点列表中的先后拓扑顺序
    return nodes.filter(n => visited.has(String(n.id)));
}

function flattenVariableProperties(properties, prefix = '', max = 24) {
    const result = [];
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return result;
    Object.entries(properties).forEach(([key, meta]) => {
        if (result.length >= max) return;
        const path = prefix ? `${prefix}.${key}` : key;
        result.push({ path, meta: meta && typeof meta === 'object' ? meta : {} });
        if (meta?.properties) result.push(...flattenVariableProperties(meta.properties, path, max - result.length));
        if (meta?.type === 'array' && meta?.items?.properties) {
            result.push(...flattenVariableProperties(meta.items.properties, `${path}.0`, max - result.length));
        }
    });
    return result.slice(0, max);
}

function getNodeTestOutputSnapshots() {
    const now = Date.now();
    [...dagNodeTestOutputs.entries()].forEach(([nodeId, snapshot]) => {
        if (snapshot?.expiresAt && Number(snapshot.expiresAt) <= now) { dagNodeExpiredTests.set(nodeId, { ...snapshot, source: 'expired' }); dagNodeTestOutputs.delete(nodeId); invalidateDagTestDownstream(nodeId); }
    });
    return new Map(dagNodeTestOutputs);
}

function stableDagTestValue(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableDagTestValue).join(',')}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableDagTestValue(value[key])}`).join(',')}}`;
}

/**
 * 节点测试数据只对同一份草稿有效。定义变化时清除旧快照，避免把过期字段
 * 误带到后续测试；正式定义、运行历史和发布版本均不受影响。
 */
function setDagNodeTestContext(spec = {}, inputs = {}) {
    const normalized = serialize(ensureDefaults(spec));
    delete normalized.layout;
    normalized.nodes.forEach(node => { delete node.title; delete node.ui; });
    dagTestDependencyNodes = normalized.nodes;
    const inputsKey = stableDagTestValue(inputs);
    const changed = new Set();
    normalized.nodes.forEach(node => {
        const digest = stableDagTestValue({ node, edges: (normalized.edges || []).filter(edge => edge.to === node.id) });
        if (dagNodeTestDigests.get(node.id) !== digest || dagNodeTestInputsKey !== inputsKey) changed.add(node.id);
        dagNodeTestDigests.set(node.id, digest);
    });
    dagNodeTestDigests.forEach((_value, id) => { if (!normalized.nodes.some(node => node.id === id)) changed.add(id); });
    let size;
    do { size = changed.size; normalized.nodes.forEach(node => { if ((node.dependsOn || []).some(id => changed.has(id))) changed.add(node.id); }); } while (size !== changed.size);
    changed.forEach(id => {
        const snapshot = dagNodeTestOutputs.get(id);
        if (snapshot) dagNodeExpiredTests.set(id, { ...snapshot, source: 'expired' });
        dagNodeTestOutputs.delete(id);
        dagNodeTestRequests.delete(id);
    });
    const nextKey = stableDagTestValue(normalized);
    dagNodeTestInputsKey = inputsKey;
    dagNodeTestContextKey = nextKey;
    return dagNodeTestContextKey;
}

function resetDagNodeTestSession() {
    dagNodeTestSession += 1;
    dagNodeTestOutputs.clear(); dagNodeExpiredTests.clear(); dagNodeTestRequests.clear(); dagNodeTestDigests.clear();
    dagTestDependencyNodes = [];
}

let dagTestDependencyNodes = [];
function invalidateDagTestDownstream(nodeId) {
    const affected = new Set([nodeId]); let count;
    do { count = affected.size; dagTestDependencyNodes.forEach(node => { if ((node.dependsOn || []).some(id => affected.has(id))) affected.add(node.id); }); } while (affected.size !== count);
    affected.delete(nodeId);
    affected.forEach(id => { const previous = dagNodeTestOutputs.get(id); if (previous) dagNodeExpiredTests.set(id, { ...previous, source: 'expired' }); dagNodeTestOutputs.delete(id); dagNodeTestRequests.delete(id); });
}

function beginDagNodeTest(nodeId, spec, inputs = {}) {
    setDagNodeTestContext(spec, inputs);
    const ticket = { session: dagNodeTestSession, digest: dagNodeTestDigests.get(nodeId), inputs: dagNodeTestInputsKey, requestId: `${Date.now()}:${Math.random()}` };
    dagNodeTestRequests.set(nodeId, ticket);
    return ticket;
}

function isDagNodeTestCurrent(nodeId, ticket, spec, inputs = {}) {
    setDagNodeTestContext(spec, inputs);
    return ticket?.session === dagNodeTestSession && dagNodeTestRequests.get(nodeId) === ticket
        && dagNodeTestDigests.get(nodeId) === ticket.digest && dagNodeTestInputsKey === ticket.inputs;
}

function setDagNodeTestOutput(nodeId, snapshot = {}) {
    const key = String(nodeId || '').trim();
    if (!key || !snapshot || typeof snapshot !== 'object') return false;
    const output = snapshot.output;
    const source = ['mock', 'history', 'override'].includes(snapshot.source) ? snapshot.source : 'test';
    if (stableDagTestValue(dagNodeTestOutputs.get(key)?.output) !== stableDagTestValue(output)) invalidateDagTestDownstream(key);
    dagNodeTestOutputs.set(key, {
        ...snapshot,
        output,
        originalOutput: snapshot.originalOutput ?? output,
        originalSource: snapshot.originalSource ?? source,
        contextKey: dagNodeTestContextKey,
        source,
        overridden: snapshot.overridden === true
    });
    dagNodeExpiredTests.delete(key);
    return true;
}

function setDagNodeTestOverride(nodeId, output) {
    const key = String(nodeId || '').trim();
    const snapshot = getNodeTestOutputSnapshots().get(key);
    if (!key || !snapshot) return false;
    invalidateDagTestDownstream(key);
    dagNodeTestOutputs.set(key, {
        ...snapshot,
        output,
        source: 'override',
        overridden: true,
        overriddenAt: Date.now()
    });
    return true;
}

function resetDagNodeTestOverride(nodeId) {
    const key = String(nodeId || '').trim();
    const snapshot = getNodeTestOutputSnapshots().get(key);
    if (!key || !snapshot || snapshot.overridden !== true) return false;
    invalidateDagTestDownstream(key);
    dagNodeTestOutputs.set(key, {
        ...snapshot,
        output: snapshot.originalOutput,
        source: ['mock', 'history'].includes(snapshot.originalSource) ? snapshot.originalSource : 'test',
        overridden: false,
        overriddenAt: null
    });
    return true;
}

function getAvailableVariableOptions(nodes = [], targetNodeId = '', _tools = []) {
    const upstream = getUpstreamNodes(nodes, targetNodeId);
    const inputNodes = nodes.filter(node => node?.tool === 'workflow.input');
    const groups = [
        {
            group: '全局变量',
            items: [
                { expression: '{{goal}}', label: '工作流目标 (goal)', description: '当前任务的目标或用户提示词' },
                { expression: '{{inputs}}', label: '全部全局输入 (inputs)', description: '包含运行时传入的所有命名参数对象' }
            ]
        }
    ];
    if (inputNodes.length) {
        groups.push({
            group: '工作流输入',
            items: inputNodes.map(node => {
                const input = node.input && typeof node.input === 'object' ? node.input : {};
                const name = String(input.name || '').trim();
                const label = String(input.label || name || node.title || node.id);
                return {
                    expression: name ? `{{inputs.${name}}}` : '{{inputs}}',
                    label: `${label}${name ? ` (${name})` : ''}`,
                    description: `${input.type || 'text'}${input.required ? ' · 必填' : ''}${input.description ? ` · ${input.description}` : ''}`,
                    type: input.type === 'text' ? 'string' : input.type || 'string',
                    sample: input.defaultValue,
                    source: 'workflow_input'
                };
            }).filter(item => item.expression !== '{{inputs}}')
        });
    }

    if (upstream.length > 0) {
        upstream.forEach(upNode => {
            const nodeId = upNode.id;
            const nodeTitle = upNode.title || nodeId;
            const items = [
                { expression: `{{nodes.${nodeId}.output}}`, label: `${nodeTitle} · 完整输出`, description: '该节点的全部输出结果（对象或文本）' },
                { expression: `{{nodes.${nodeId}.status}}`, label: `${nodeTitle} · 运行状态`, description: 'completed / error / skipped' }
            ];

            const toolMeta = _tools.find(tool => (tool.fullName || tool.name) === upNode.tool);
            const schema = upNode.outputSchema && Object.keys(upNode.outputSchema).length ? upNode.outputSchema : toolMeta?.output_schema || toolMeta?.outputSchema || {};
            const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
            if (props && Object.keys(props).length > 0) {
                flattenVariableProperties(props).forEach(({ path, meta: propMeta }) => {
                    items.push({
                        expression: `{{nodes.${nodeId}.output.${path}}}`,
                        label: `${nodeTitle} · ${propMeta.title || propMeta.description || path}`,
                        description: `类型: ${propMeta.type || 'any'}`,
                        type: propMeta.type || 'any',
                        source: 'schema'
                    });
                });
            } else {
                // 常见工具推断输出字段
                const tool = String(upNode.tool || '');
                if (tool === 'agent.llm') {
                    items.push({ expression: `{{nodes.${nodeId}.output.text}}`, label: `${nodeTitle} · 文本结果 (text)`, description: '大模型回答的纯文本' });
                } else if (tool.startsWith('db.')) {
                    items.push({ expression: `{{nodes.${nodeId}.output.rows}}`, label: `${nodeTitle} · 数据行 (rows)`, description: '查询返回的数组列表' });
                    items.push({ expression: `{{nodes.${nodeId}.output.count}}`, label: `${nodeTitle} · 记录数 (count)`, description: '返回数据行数' });
                } else if (tool.startsWith('rag.')) {
                    items.push({ expression: `{{nodes.${nodeId}.output.documents}}`, label: `${nodeTitle} · 检索切片 (documents)`, description: '命中的知识库文档段落' });
                    items.push({ expression: `{{nodes.${nodeId}.output.text}}`, label: `${nodeTitle} · 检索摘要 (text)`, description: '知识切片合并摘要' });
                } else if (tool.startsWith('official_writing.')) {
                    items.push({ expression: `{{nodes.${nodeId}.output.content}}`, label: `${nodeTitle} · 公文正文 (content)`, description: '公文生成的正文文本' });
                    items.push({ expression: `{{nodes.${nodeId}.output.title}}`, label: `${nodeTitle} · 公文标题 (title)`, description: '公文拟定标题' });
                } else if (tool === 'workflow.input') {
                    items.push({ expression: `{{nodes.${nodeId}.output.value}}`, label: `${nodeTitle} · 实际值 (value)`, description: '工作流输入的原始类型值', type: 'any', source: 'tool' });
                    items.push({ expression: `{{nodes.${nodeId}.output.text}}`, label: `${nodeTitle} · 文本值 (text)`, description: '工作流输入的文本表示', type: 'string', source: 'tool' });
                } else if (tool === 'workflow.condition') {
                    items.push({ expression: `{{nodes.${nodeId}.output.matched}}`, label: `${nodeTitle} · 是否满足 (matched)`, description: '条件判断结果', type: 'boolean', source: 'tool' });
                    items.push({ expression: `{{nodes.${nodeId}.output.route}}`, label: `${nodeTitle} · 路由 (route)`, description: 'matched / unmatched', type: 'string', source: 'tool' });
                } else if (tool === 'agent.http') {
                    items.push({ expression: `{{nodes.${nodeId}.output.statusCode}}`, label: `${nodeTitle} · 状态码 (statusCode)`, description: 'HTTP 响应状态码', type: 'integer', source: 'tool' });
                    items.push({ expression: `{{nodes.${nodeId}.output.data}}`, label: `${nodeTitle} · 响应数据 (data)`, description: 'HTTP 响应体', type: 'any', source: 'tool' });
                    items.push({ expression: `{{nodes.${nodeId}.output.headers}}`, label: `${nodeTitle} · 响应头 (headers)`, description: 'HTTP 响应头', type: 'object', source: 'tool' });
                } else if (tool === 'agent.merge') {
                    items.push({ expression: `{{nodes.${nodeId}.output.merged}}`, label: `${nodeTitle} · 聚合对象 (merged)`, description: '聚合后的对象，字段位于 merged 下', type: 'object', source: 'tool' });
                    const fields = upNode.input?.fields && typeof upNode.input.fields === 'object' && !Array.isArray(upNode.input.fields)
                        ? upNode.input.fields
                        : {};
                    Object.keys(fields).filter(key => /^[A-Za-z_][A-Za-z0-9_-]{0,79}$/.test(String(key))).slice(0, 24).forEach(key => {
                        items.push({ expression: `{{nodes.${nodeId}.output.merged.${key}}}`, label: `${nodeTitle} · ${key}`, description: '变量聚合字段', type: 'any', source: 'tool' });
                    });
                } else if (tool === 'workflow.template') {
                    items.push({ expression: `{{nodes.${nodeId}.output.text}}`, label: `${nodeTitle} · 模板文本 (text)`, description: '渲染后的文本', type: 'string', source: 'tool' });
                }
            }

            const snapshot = getNodeTestOutputSnapshots().get(String(nodeId));
            const sampleOutput = snapshot?.output;
            const sampleObject = sampleOutput && typeof sampleOutput === 'object' ? sampleOutput : null;
            const sampleProps = sampleObject && !Array.isArray(sampleObject)
                ? (sampleObject.properties || sampleObject.structuredContent || sampleObject)
                : null;
            if (sampleProps && typeof sampleProps === 'object' && !Array.isArray(sampleProps)) {
                flattenVariableProperties(Object.fromEntries(Object.entries(sampleProps).map(([key, value]) => [key, { type: value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value, sample: value }])) , '', 12).forEach(({ path, meta }) => {
                    const existing = items.find(item => item.expression === `{{nodes.${nodeId}.output.${path}}}`);
                    if (existing) { existing.sample = meta.sample; existing.type = existing.type || meta.type; existing.source = snapshot.source === 'mock' ? 'mock' : snapshot.source === 'history' ? 'history' : 'sample'; return; }
                    items.push({
                        expression: `{{nodes.${nodeId}.output.${path}}}`,
                        label: `${nodeTitle} · ${path}（${snapshot?.overridden ? '测试覆盖' : (snapshot?.source === 'mock' ? '模拟结果' : '测试样本')}）`,
                        description: snapshot?.overridden ? '来自当前编辑会话的测试变量覆盖，不会保存到工作流或正式运行。' : (snapshot?.source === 'mock' ? '来自当前编辑会话的模拟结果，不会调用工具、保存到工作流或进入正式运行。' : '来自最近一次节点测试的采样字段，不替代输出契约'),
                        type: meta.type || 'any',
                        sample: meta.sample,
                        source: snapshot?.overridden ? 'override' : snapshot?.source === 'mock' ? 'mock' : snapshot?.source === 'history' ? 'history' : 'sample'
                    });
                });
            }

            groups.push({
                group: `上游节点：${nodeTitle}`,
                nodeId,
                items
            });
        });
    }

    return groups;
}

function alignNodes(nodes = [], selectedIds = [], alignment = 'horizontal_center') {
    if (!Array.isArray(nodes) || !Array.isArray(selectedIds) || selectedIds.length < 2) {
        return { changed: false, modifiedCount: 0 };
    }
    const idSet = new Set(selectedIds.map(String));
    const targets = nodes.filter(n => idSet.has(String(n.id)) && Number.isFinite(n._x) && Number.isFinite(n._y));
    if (targets.length < 2) return { changed: false, modifiedCount: 0 };

    switch (alignment) {
        case 'left': {
            const minX = Math.min(...targets.map(n => n._x));
            targets.forEach(n => { n._x = clampDagCoordinate(minX); });
            break;
        }
        case 'right': {
            const maxX = Math.max(...targets.map(n => n._x));
            targets.forEach(n => { n._x = clampDagCoordinate(maxX); });
            break;
        }
        case 'top': {
            const minY = Math.min(...targets.map(n => n._y));
            targets.forEach(n => { n._y = clampDagCoordinate(minY); });
            break;
        }
        case 'bottom': {
            const maxY = Math.max(...targets.map(n => n._y));
            targets.forEach(n => { n._y = clampDagCoordinate(maxY); });
            break;
        }
        case 'horizontal_center': {
            const avgX = Math.round(targets.reduce((sum, n) => sum + n._x, 0) / targets.length);
            targets.forEach(n => { n._x = clampDagCoordinate(avgX); });
            break;
        }
        case 'vertical_center': {
            const avgY = Math.round(targets.reduce((sum, n) => sum + n._y, 0) / targets.length);
            targets.forEach(n => { n._y = clampDagCoordinate(avgY); });
            break;
        }
        case 'distribute_h': {
            targets.sort((a, b) => a._x - b._x);
            const firstX = targets[0]._x;
            const lastX = targets[targets.length - 1]._x;
            if (Math.abs(lastX - firstX) < 1) {
                targets.forEach((n, idx) => {
                    n._x = clampDagCoordinate(firstX + idx * (NODE_WIDTH + NODE_GAP_X));
                });
            } else {
                const step = (lastX - firstX) / (targets.length - 1);
                targets.forEach((n, idx) => {
                    n._x = clampDagCoordinate(Math.round(firstX + idx * step));
                });
            }
            break;
        }
        case 'distribute_v': {
            targets.sort((a, b) => a._y - b._y);
            const firstY = targets[0]._y;
            const lastY = targets[targets.length - 1]._y;
            if (Math.abs(lastY - firstY) < 1) {
                targets.forEach((n, idx) => {
                    n._y = clampDagCoordinate(firstY + idx * (NODE_HEIGHT + NODE_GAP_Y));
                });
            } else {
                const step = (lastY - firstY) / (targets.length - 1);
                targets.forEach((n, idx) => {
                    n._y = clampDagCoordinate(Math.round(firstY + idx * step));
                });
            }
            break;
        }
        default:
            return { changed: false, modifiedCount: 0 };
    }

    return { changed: true, modifiedCount: targets.length };
}

if (typeof window !== 'undefined' && window.Pivot?.registerModule) {
    window.Pivot.registerModule('agent.dagCore', {
        ensureDefaults, serialize,
        getUpstreamNodes,
        getAvailableVariableOptions,
        getNodeTestOutputSnapshots,
        beginDagNodeTest, isDagNodeTestCurrent, resetDagNodeTestSession,
        getExpiredTests: () => new Map(dagNodeExpiredTests),
        setDagNodeTestContext,
        setDagNodeTestOutput,
        setDagNodeTestOverride,
        resetDagNodeTestOverride,
        alignNodes
    });
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        SVG_NS,
        NODE_WIDTH,
        NODE_HEIGHT,
        NODE_GAP_X,
        NODE_GAP_Y,
        PADDING,
        DEFAULT_VIEW_SCALE,
        SCALE_MIN,
        SCALE_MAX,
        clampDagCoordinate,
        uniqueId,
        clampDependsOn,
        autoLayout,
        findAvailableNodePosition,
        placeNewNode,
        ensureDefaults,
        serialize,
        readJson,
        getUpstreamNodes,
        getAvailableVariableOptions,
        getNodeTestOutputSnapshots,
        beginDagNodeTest, isDagNodeTestCurrent, resetDagNodeTestSession,
        setDagNodeTestContext,
        setDagNodeTestOutput,
        setDagNodeTestOverride,
        resetDagNodeTestOverride,
        alignNodes
    };
}
