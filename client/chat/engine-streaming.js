// 聊天流式响应、SSE 解析与助手统计辅助函数 Chat streaming, SSE parsing, and assistant stats helpers
/* global postChatAgentControl */
async function cancelChatAgentRun(runId) {
    if (!runId) return null;
    const result = await postChatAgentControl(runId, '/cancel');
    showToast('已请求停止连续 Agent', 'info');
    return result;
}

const escapeChatStatusHtml = (value) => {
    if (window.Pivot.legacy.PivotSafeHtml) return window.Pivot.legacy.PivotSafeHtml.escapeHtml(value);
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
};

function normalizeAssistantTraceTone(tone = '') {
    const value = String(tone || '').toLowerCase();
    if (['ready', 'info', 'warning', 'error', 'quiet'].includes(value)) return value;
    return 'info';
}

function normalizeAssistantTraceMcpToolName(value = '') {
    const raw = String(value || '').trim();
    const match = raw.match(/^mcp\.\d+\.(.+)$/);
    return match ? match[1] : raw;
}

function getAssistantTraceMcpActionName(event = {}) {
    const explicit = String(event?.actionName || '').trim();
    if (explicit) return explicit;

    const toolName = normalizeAssistantTraceMcpToolName(event?.toolName || event?.tool || event?.toolFullName || '');
    if (!toolName) return '';
    if (typeof mcpToolTitle === 'function') {
        try {
            const title = mcpToolTitle({
                name: toolName,
                fullName: event?.toolFullName || event?.tool || toolName,
                serverName: event?.serverName || ''
            });
            if (title && title !== '工具') return title;
        } catch (_) { }
    }
    return toolName.split('.').pop().replace(/[_-]+/g, ' ').trim();
}

function getAssistantTraceEventCopy(event = {}) {
    const type = String(event?.type || '').toLowerCase();
    const status = String(event?.status || '').toLowerCase();
    const message = String(event?.message || '').trim();
    const sources = Array.isArray(event?.sources)
        ? event.sources.map(item => String(item || '').trim()).filter(Boolean).slice(0, 3)
        : [];
    const sourceCount = Number(event?.sourceCount || sources.length || 0);
    const citationCount = Number(event?.citationCount || 0);
    const citationKeys = Array.isArray(event?.citationKeys)
        ? event.citationKeys.map(item => String(item || '').trim()).filter(Boolean).slice(0, 3)
        : [];

    if (type === 'route') {
        if (status === 'corrected') return { tool: 'task-control', label: '处理方式已调整', tone: 'info', text: message || '已按本次要求调整处理方式' };
        // 路由计划会在每一轮都产生；普通对话、知识库命中和工具候选的结果
        // 分别由正文、知识库/工具事件或专门的授权事件呈现，路由本身不显示。
        return null;
    }

    if (type === 'mcp_consent_required') {
        return {
            tool: 'mcp-consent',
            label: '工具辅助',
            tone: 'info',
            text: '可以使用工具处理这条请求。授权后会自动继续，无需重新发送。',
            action: 'mcp-consent',
            actionLabel: '允许并继续',
            secondaryAction: 'mcp-skip',
            secondaryActionLabel: '直接回答',
            userMessageId: Number(event?.userMessageId || 0) || null,
            routeOverrides: event?.routeOverrides && typeof event.routeOverrides === 'object'
                ? event.routeOverrides
                : null
        };
    }

    if (type === 'rag') {
        if (status === 'hit') {
            return {
                tool: 'rag',
                placement: 'footer',
                label: '参考资料',
                tone: 'ready',
                text: sourceCount > 0 ? `${sourceCount} 份资料` : `${citationCount || 1} 条资料`,
                citationKeys,
                sourceLinks: Array.isArray(event.sourceLinks) ? event.sourceLinks.slice(0, 20) : []
            };
        }
        if (status === 'empty') return null;
        return {
            tool: 'rag',
            label: '知识库',
            tone: status === 'error' ? 'error' : 'info',
            text: message || '正在查找知识库资料。',
            action: status === 'error' ? 'rag' : '',
            actionLabel: status === 'error' ? '检查知识库' : ''
        };
    }

    if (type === 'rag_grounding') {
        return {
            tool: 'rag-grounding',
            placement: 'footer',
            label: event.accepted ? '依据已核验' : '依据待补充',
            tone: event.accepted ? 'ready' : 'warning',
            text: event.accepted
                ? `已核验 ${Number(event.sourceCount || 0)} 条来源`
                : '回答未通过知识库来源核验',
            citations: event.accepted && Array.isArray(event.citations) ? event.citations.slice(0, 20) : []
        };
    }

    if (type === 'memory') {
        // 长期记忆是后台上下文增强，不占用每轮回答的可视区域。
        return null;
    }

    if (type === 'mcp') {
        if (status === 'planning' || status === 'running') return null;
        if (status === 'done') {
            return {
                tool: 'mcp',
                placement: 'footer',
                label: '已使用工具',
                tone: 'ready',
                text: Array.isArray(event.completedTools) && event.completedTools.length
                    ? event.completedTools.slice(0, 12).map(String).join('、')
                    : getAssistantTraceMcpActionName(event) || '工具库'
            };
        }
        if (status === 'empty') {
            return {
                tool: 'mcp',
                label: '工具库',
                tone: 'warning',
                text: message || '工具库还没有可用工具。',
                action: 'mcp',
                actionLabel: '检查工具库'
            };
        }
        if (status === 'skipped') {
            const needsAction = /没有匹配|没有适合|无法完成|没有可用/.test(message);
            return {
                tool: 'mcp',
                label: '工具库',
                tone: needsAction ? 'warning' : 'quiet',
                text: message || '本轮不需要调用工具库。',
                action: needsAction ? 'mcp' : '',
                actionLabel: needsAction ? '检查工具库' : ''
            };
        }
        if (status === 'error') {
            return {
                tool: 'mcp',
                label: '工具库',
                tone: 'error',
                text: message || '工具库工具调用失败。',
                action: 'mcp',
                actionLabel: '检查工具库'
            };
        }
        return {
            tool: 'mcp',
            label: '工具库',
            tone: 'info',
            text: message || '工具库正在处理本轮请求。'
        };
    }

    return null;
}

function ensureAssistantTracePanel(messageContent, placement = 'prompt') {
    if (!messageContent) return null;
    const footer = placement === 'footer';
    let panel = messageContent.querySelector(footer ? '.chat-answer-evidence' : '.chat-answer-trace');
    if (panel) return panel;

    panel = document.createElement('div');
    panel.className = `${footer ? 'chat-answer-evidence' : 'chat-answer-trace'} hidden`;
    panel.setAttribute('aria-label', footer ? '回答参考与执行记录' : '需要处理的操作');
    panel.setAttribute('aria-live', 'polite');

    const textBody = messageContent.querySelector('.text-body');
    if (textBody) {
        if (footer) textBody.insertAdjacentElement('afterend', panel);
        else messageContent.insertBefore(panel, textBody);
    } else {
        messageContent.prepend(panel);
    }
    return panel;
}

function renderAssistantTraceEvent(messageContent, event = {}) {
    if ((event.type === 'rag' && ['hit', 'empty'].includes(event.status)) || (event.type === 'mcp' && event.status === 'done')) {
        const pendingPanel = messageContent?.querySelector('.chat-answer-trace');
        pendingPanel?.querySelector(`[data-chat-trace-item="${event.type}"]`)?.remove();
        if (pendingPanel && !pendingPanel.childElementCount) pendingPanel.remove();
    }
    if (event.type === 'rag_grounding' && (event.accepted === false || event.citations?.length)) {
        messageContent?.querySelector('.chat-answer-evidence [data-chat-trace-item="rag"]')?.remove();
    }
    const copy = getAssistantTraceEventCopy(event);
    if (!copy) return;

    const panel = ensureAssistantTracePanel(messageContent, copy.placement);
    if (!panel) return;

    let item = panel.querySelector(`[data-chat-trace-item="${copy.tool}"]`);
    if (!item) {
        item = document.createElement('div');
        item.dataset.chatTraceItem = copy.tool;
        panel.appendChild(item);
    }

    item.className = `chat-answer-trace-item is-${normalizeAssistantTraceTone(copy.tone)}`;
    PivotSafeHtml.setHtml(item, '');

    const label = document.createElement('strong');
    label.textContent = copy.label;
    const text = document.createElement('span');
    text.textContent = copy.text;
    item.append(label, text);

    const sourceLinks = copy.citations?.length ? copy.citations : copy.sourceLinks?.length ? copy.sourceLinks
        : (copy.citationKeys || []).map((key, index) => ({ key, index: index + 1 }));
    if (sourceLinks.length) {
        const citations = document.createElement('span');
        citations.className = 'chat-answer-trace-citations';
        sourceLinks.forEach(({ key, index, label: sourceLabel }) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'chat-answer-trace-citation';
            button.dataset.chatTraceCitation = key;
            if (copy.citations?.length) button.dataset.verifiedCitationIndex = String(index);
            button.textContent = sourceLabel || `来源 ${index}`;
            citations.appendChild(button);
        });
        item.appendChild(citations);
    }

    if (copy.action && copy.actionLabel) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'chat-answer-trace-action';
        button.dataset.chatTraceAction = copy.action;
        if (copy.userMessageId) button.dataset.chatTraceUserMessageId = String(copy.userMessageId);
        if (copy.routeOverrides) button.dataset.chatTraceRouteOverrides = JSON.stringify(copy.routeOverrides);
        button.textContent = copy.actionLabel;
        item.appendChild(button);
    }
    if (copy.secondaryAction && copy.secondaryActionLabel) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'chat-answer-trace-action';
        button.dataset.chatTraceAction = copy.secondaryAction;
        if (copy.userMessageId) button.dataset.chatTraceUserMessageId = String(copy.userMessageId);
        if (copy.routeOverrides) button.dataset.chatTraceRouteOverrides = JSON.stringify(copy.routeOverrides);
        button.textContent = copy.secondaryActionLabel;
        item.appendChild(button);
    }

    panel.classList.remove('hidden');
}

function renderAssistantRouteMetadata(messageContent, routeMetadata = null) {
    let metadata = routeMetadata;
    if (typeof metadata === 'string') {
        try { metadata = JSON.parse(metadata); } catch (_) { metadata = null; }
    }
    if (!metadata || typeof metadata !== 'object') return;
    renderAssistantTraceEvent(messageContent, {
        type: 'route',
        status: metadata.shadow ? 'shadow' : 'resolved',
        ...metadata
    });
    if (metadata.rag?.grounding) {
        renderAssistantTraceEvent(messageContent, { ...metadata.rag.grounding, type: 'rag_grounding', citations: metadata.rag.citations });
    }
    if (!metadata.rag?.citations?.length && metadata.rag?.grounding?.accepted && Array.isArray(metadata.rag.knowledgeEvidence?.sources)) {
        const sourceLinks = metadata.rag.knowledgeEvidence.sources.filter(source => source.citationKey)
            .map(source => ({ key: source.citationKey, label: source.title || '知识库资料' }));
        if (sourceLinks.length) renderAssistantTraceEvent(messageContent, { type: 'rag', status: 'hit', sourceCount: sourceLinks.length, sourceLinks });
    }
    if (Array.isArray(metadata.completedTools) && metadata.completedTools.length) {
        renderAssistantTraceEvent(messageContent, { type: 'mcp', status: 'done', completedTools: metadata.completedTools });
    }
}

async function handleAssistantTraceAction(event) {
    const citation = event.target.closest?.('[data-chat-trace-citation]');
    if (citation) {
        event.preventDefault();
        const citationKey = citation.dataset.chatTraceCitation;
        const openDrawer = window.Pivot?.moduleApi?.('chat.uxInteractions')?.openCitationDrawer;
        if (typeof openDrawer === 'function') {
            void openDrawer(citationKey, citation);
            return;
        }
        apiFetch(`${API_BASE}/knowledge/citations/${encodeURIComponent(citationKey)}`, { headers: authHeaders() })
            .then(response => response.json().then(data => ({ response, data })))
            .then(({ response, data }) => {
                if (!response.ok || data.error) throw new Error(data.error || '来源预览失败');
                const detail = data.citation || {};
                const page = Number(detail.locator?.page || 0), versionId = Number(detail.document?.versionId || 0);
                const copy = `${detail.document?.title || '知识来源'}\n${detail.locator?.headingPath || ''}${page > 0 ? ` · 第 ${page} 页` : ''}\n\n${detail.quotedText || ''}`;
                const sourceUrl = String(detail.sourceUrl || '');
                if (/^\/api\/knowledge\/documents\/\d+\/source$/.test(sourceUrl) && page > 0 && Number.isSafeInteger(versionId) && versionId > 0 && window.Pivot.legacy.showConfirm) {
                    return window.Pivot.legacy.showConfirm('知识来源', `${copy}\n\n确定后查看原文高亮预览；无法定位时可打开原文页码。`).then(async open => {
                        if (!open) return;
                        const response = await apiFetch(`${API_BASE}/knowledge/citations/${encodeURIComponent(citationKey)}/highlight`, { headers: authHeaders() });
                        if (response.ok) {
                            const url = URL.createObjectURL(await response.blob());
                            window.open(url, '_blank', 'noopener,noreferrer');
                            window.setTimeout(() => URL.revokeObjectURL(url), 60000);
                        } else {
                            showToast('无法精确高亮，已打开原文页码。', 'info');
                            window.open(`${sourceUrl}?inline=1&versionId=${versionId}#page=${page}`, '_blank', 'noopener,noreferrer');
                        }
                    });
                }
                if (window.Pivot?.legacy?.showAlert) return window.Pivot.legacy.showAlert('知识来源', copy);
                showToast(copy.slice(0, 300), 'info');
            })
            .catch(error => showToast(error.message || '来源预览失败', 'error'));
        return;
    }
    const action = event.target.closest?.('[data-chat-trace-action]');
    if (!action) return;
    event.preventDefault();
    const target = action.dataset.chatTraceAction;
    if (target === 'rag') window.Pivot.moduleApi('workspaces.navigation').openKnowledgeWorkbench?.();
    if (target === 'mcp') window.Pivot.moduleApi('workspaces.navigation').openMcpWorkbench?.();
    if (target === 'mcp-consent' || target === 'mcp-skip') {
        const messageId = Number(action.dataset.chatTraceUserMessageId);
        if (action.disabled) return;
        if (!Number.isSafeInteger(messageId) || messageId <= 0) {
            showToast('未找到可继续处理的原始消息。', 'error');
            return;
        }
        const authorize = target === 'mcp-consent';
        const { legacy } = window.Pivot;
        const owner = legacy.currentUser?.id;
        const session = String(currentSessionId || '');
        const generations = window.Pivot.moduleApi('chat.generations');
        const card = action.closest('.message');
        const buttons = action.closest('[data-chat-trace-item]')?.querySelectorAll?.('[data-chat-trace-action]') || [action];
        const label = action.textContent;
        let saved = false;
        try {
            for (const button of buttons) button.disabled = true;
            const overrides = JSON.parse(action.dataset.chatTraceRouteOverrides || 'null');
            if (authorize) {
                action.textContent = '正在授权…';
                if (!await window.Pivot.moduleApi('chat.inputMenu').enableMcpFromRouteTrace?.()) return;
            }
            if (legacy.currentUser?.id !== owner || String(currentSessionId || '') !== session) return;
            if (generations.busy?.()) return showToast('请等当前发送结束后再继续。', 'info');
            action.textContent = '正在继续…';
            card?.classList.add('hidden');
            const kind = authorize ? 'mcp_authorized' : 'mcp_skipped';
            saved = action._retryContinuation ? await action._retryContinuation()
                : await window.Pivot.moduleApi('chat.execution').continueMcpRouteMessage(messageId,
                    authorize ? overrides : { ...overrides, excludeTools: true }, kind,
                    retry => { action._retryContinuation = retry; });
            if (saved && legacy.currentUser?.id === owner) {
                generations.finishConsent?.(session, messageId);
                card?.remove();
                window.Pivot.moduleApi('chat.uxComposer')?.finishConsent?.(session, messageId);
            }
        } catch (error) {
            showToast(error.message || '继续处理失败，请重试。', 'error');
        } finally {
            if (!saved) {
                card?.classList.remove('hidden');
                for (const button of buttons) button.disabled = false;
                action.textContent = label;
            }
        }
    }
    if (target === 'memory') window.Pivot.moduleApi('chat.memoryActions').openChatMemoryManagement?.();
}

document.addEventListener('click', handleAssistantTraceAction);

const STREAM_RENDER_INTERVAL_MS = 80;
const STREAM_LOCAL_REPLAY_INTERVAL_MS = 24;
const STREAM_LOCAL_REPLAY_MAX_WAIT_MS = 3200;
const STREAM_LOCAL_REPLAY_TARGET_CHARS = 48;
const STREAM_LOCAL_REPLAY_MAX_CHARS = 160;
// 内容越长，每帧 marked.parse 成本越高；按累计长度阶梯式放大间隔，降低长回答时的重排开销
const resolveStreamInterval = (contentLength) => {
    if (window.Pivot && typeof window.Pivot.chooseStreamInterval === 'function') {
        return window.Pivot.chooseStreamInterval(contentLength);
    }
    const len = Number(contentLength) || 0;
    if (len < 600) return 80;
    if (len < 2000) return 140;
    if (len < 6000) return 220;
    return 320;
};

// 使用半 token 为单位累积，可逐段相加且与一次性估算的舍入结果一致。
function estimateStreamingTokenUnits(content) {
    const text = String(content || '');
    const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
    return text.length + chineseChars * 3;
}

function estimateStreamingTokenCount(content) {
    return Math.ceil(estimateStreamingTokenUnits(content) / 2);
}

function stripStreamingThoughtContent(content = '') {
    return String(content || '')
        .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, '\n')
        .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, '\n')
        .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '\n')
        .replace(/<thought\b[^>]*>[\s\S]*$/gi, '')
        .replace(/<thinking\b[^>]*>[\s\S]*$/gi, '')
        .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
        .replace(/<\/?(thought|thinking|think)\b[^>]*>/gi, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function estimateStreamingAnswerTokenCount(content) {
    return estimateStreamingTokenCount(stripStreamingThoughtContent(content));
}


function splitAssistantStreamDelta(delta) {
    const text = String(delta || '');
    if (!text) return [];
    if (text.length <= STREAM_LOCAL_REPLAY_MAX_CHARS || /<\/?thought>?/i.test(text)) return [text];

    const chunks = [];
    let current = '';
    for (const char of Array.from(text)) {
        current += char;
        const softBreak = current.length >= STREAM_LOCAL_REPLAY_TARGET_CHARS && /[\s,.;:!?，。；：！？、）)\]\n]/u.test(char);
        const hardBreak = current.length >= STREAM_LOCAL_REPLAY_MAX_CHARS;
        if (softBreak || hardBreak) {
            chunks.push(current);
            current = '';
        }
    }
    if (current) chunks.push(current);
    return chunks;
}

function createBrowserSseParser({ onData, onDone } = {}) {
    let buffer = '';
    let done = false;

    const flushEvent = (rawEvent) => {
        const dataLines = rawEvent
            .split(/\r?\n/)
            .map(line => line.trimEnd())
            .filter(line => line.startsWith('data:'))
            .map(line => line.replace(/^data:\s?/, ''));
        if (dataLines.length === 0) return;

        const payload = dataLines.join('\n');
        if (payload === '[DONE]') {
            done = true;
            if (typeof onDone === 'function') onDone();
            return;
        }
        if (typeof onData === 'function') onData(payload);
    };

    const write = (text) => {
        if (done) return;
        buffer += String(text || '').replace(/\r\n/g, '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
            const rawEvent = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            flushEvent(rawEvent);
            if (done) return;
            boundary = buffer.indexOf('\n\n');
        }
    };

    const end = () => {
        if (!done && buffer.trim()) {
            flushEvent(buffer);
        }
        buffer = '';
    };

    return { write, end, isDone: () => done };
}

const plainStreamingNodes = new WeakMap();
const PLAIN_STREAM_CHARS = /^[A-Za-z0-9\u4e00-\u9fa5，。！？、；： ]+$/;
function appendPlainStreamingText(textBody, content) {
    const previous = plainStreamingNodes.get(textBody);
    if (!previous || !content.startsWith(previous.content) || !textBody.contains(previous.node)
        || previous.node.data !== previous.content || textBody.children.length !== 1
        || textBody.firstElementChild !== previous.node.parentNode || previous.node.parentNode.childNodes.length !== 1) return false;
    const suffix = content.slice(previous.content.length);
    if (!suffix) return true;
    if (!PLAIN_STREAM_CHARS.test(suffix)) return false;
    previous.node.appendData(suffix);
    previous.content = content;
    return true;
}

function rememberPlainStreamingText(textBody, content) {
    plainStreamingNodes.delete(textBody);
    const paragraph = textBody.firstElementChild;
    const node = paragraph?.firstChild;
    if (content && PLAIN_STREAM_CHARS.test(content) && textBody.children.length === 1
        && paragraph?.tagName === 'P' && paragraph.childNodes.length === 1
        && node?.nodeType === 3 && node.data === content) plainStreamingNodes.set(textBody, { content, node });
}

const thoughtTimingByBody = new WeakMap();

function updateThoughtElapsedLabel(root, elapsedSec) {
    if (!root || !Number.isFinite(elapsedSec) || elapsedSec <= 0) return;
    const closedThought = root.querySelector('.thought-block:not(.thinking) .thought-summary');
    if (closedThought && closedThought.textContent === '模型思考内容') {
        closedThought.textContent = `模型思考内容（用时 ${elapsedSec.toFixed(1)}s）`;
    }
}

function trackStreamingThoughtTiming(textBody, content) {
    if (!textBody) return null;
    const raw = String(content || '');
    const openMatch = raw.match(/<(thought|think|thinking)\b[^>]*>/i);
    if (!openMatch) return thoughtTimingByBody.get(textBody)?.elapsedSec ?? null;
    const closeRe = new RegExp(`</${openMatch[1]}>`, 'i');
    const isClosed = closeRe.test(raw);
    let record = thoughtTimingByBody.get(textBody);
    if (!record) {
        record = { startedAt: Date.now(), elapsedSec: null };
        thoughtTimingByBody.set(textBody, record);
    }
    if (isClosed && record.elapsedSec === null) {
        record.elapsedSec = Math.max(0.1, (Date.now() - record.startedAt) / 1000);
    }
    return record.elapsedSec;
}

function getInteractiveCardPreservationKey(card) {
    if (!card || !card.dataset) return '';
    const source = card.querySelector('code')?.textContent || '';
    if (!source) return '';
    if (card.hasAttribute('data-mermaid-card')) {
        if (card.dataset.mermaidPending === 'true') return '';
        return `mermaid\0${card.dataset.codeLanguage || 'mermaid'}\0${card.dataset.mermaidSourceOnly || 'false'}\0${source}`;
    }
    if (card.hasAttribute('data-code-preview')) {
        if (card.dataset.codePending === 'true') return '';
        return `preview\0${card.dataset.codeLanguage || 'html'}\0${source}`;
    }
    return '';
}

const streamedBlockMarkup = new WeakMap();
const streamedMarkdownPrefix = new WeakMap();
const STABLE_MARKDOWN_BLOCKS = new Set(['paragraph', 'heading', 'list', 'blockquote', 'table', 'hr', 'code', 'thought']);

function findStableMarkdownPrefix(text, previousOffset) {
    if (typeof marked === 'undefined' || typeof marked.lexer !== 'function' || !/\r?\n[ \t]*\r?\n/.test(text)) return { boundary: 0, thoughts: 0 };
    const tokens = marked.lexer(text, { gfm: true, breaks: true });
    let offset = 0, boundary = 0, thoughts = 0, closedThoughts = 0;
    for (const token of tokens) {
        if (!token.raw || !text.startsWith(token.raw, offset)) break;
        if (token.type !== 'space') {
            if (!STABLE_MARKDOWN_BLOCKS.has(token.type)) break;
            if (token.type === 'code') {
                if (!previousOffset && !offset) break;
                const fence = token.raw.match(/^ {0,3}(`{3,}|~{3,})/);
                if (!fence || !new RegExp(`\\n {0,3}${fence[1][0]}{${fence[1].length},}[ \\t]*(?:\\r?\\n)*$`).test(token.raw)) break;
            } else if (token.type === 'thought') {
                if (!token.isClosed || /<(?:thought|think|thinking)>|PIVOT_/i.test(token.text)) break;
                if (token.text) closedThoughts++;
            } else if (/[\[\]<>]|PIVOT_/i.test(token.raw)) break;
        }
        offset += token.raw.length;
        const prefixEnd = text.slice(Math.max(0, offset - 128), offset);
        // 下一行已完整时，才确认列表、表格和段落不会被下一帧延续。
        if (/\r?\n[ \t]*\r?\n$/.test(prefixEnd) && /^[^\r\n]+\r?\n/.test(text.slice(offset))) {
            boundary = offset;
            thoughts = closedThoughts;
        }
    }
    return { boundary, thoughts };
}

// 顶层块级增量 DOM 差分：保持已闭合前序段落、表格、思考块与 Mermaid/HTML 卡片原位不销毁。
function patchTopLevelBlocks(textBody, html, startAt = 0) {
    if (!textBody || typeof document === 'undefined' || !document.createElement) {
        PivotSafeHtml.setHtml(textBody, html);
        return;
    }
    const nextHost = document.createElement('div');
    PivotSafeHtml.setHtml(nextHost, html);
    const nextChildren = Array.from(nextHost.children);
    const existingChildren = Array.from(textBody.children).slice(startAt);

    // 若结果含顶层纯文本节点（极少见），回退整块替换并保活已完成卡片。
    const hasTopLevelText = Array.from(nextHost.childNodes).some(node => node.nodeType === 3 && String(node.nodeValue || '').trim());
    if (hasTopLevelText) {
        if (startAt) return false;
        const preserved = collectCompletedInteractiveCards(textBody);
        PivotSafeHtml.setHtml(textBody, html);
        restoreCompletedInteractiveCards(textBody, preserved);
        return false;
    }

    const preservedCards = collectCompletedInteractiveCards(textBody);
    const minLen = Math.min(existingChildren.length, nextChildren.length);
    for (let i = 0; i < minLen; i += 1) {
        const oldNode = existingChildren[i];
        const newNode = nextChildren[i];
        const newCardKey = getInteractiveCardPreservationKey(newNode);
        const oldCardKey = getInteractiveCardPreservationKey(oldNode);
        if (newCardKey && oldCardKey === newCardKey) {
            const queue = preservedCards.get(newCardKey);
            const idx = queue ? queue.indexOf(oldNode) : -1;
            if (idx >= 0) queue.splice(idx, 1);
            continue;
        }
        if (oldNode.classList?.contains('thought-block') && newNode.classList?.contains('thought-block')
            && !oldNode.classList.contains('thinking') && !newNode.classList.contains('thinking')) {
            const oldText = oldNode.querySelector('.thought-content')?.textContent || '';
            const newText = newNode.querySelector('.thought-content')?.textContent || '';
            if (oldText === newText) continue;
        }
        if (oldNode.isEqualNode(newNode)) continue;
        const newMarkup = newNode.outerHTML;
        if (streamedBlockMarkup.get(oldNode) === newMarkup) continue;
        streamedBlockMarkup.set(newNode, newMarkup);
        restoreCompletedInteractiveCards(newNode, preservedCards);
        window.Pivot.legacy.teardownPivotCharts?.(oldNode);
        oldNode.replaceWith(newNode);
    }

    if (nextChildren.length > existingChildren.length) {
        for (let i = existingChildren.length; i < nextChildren.length; i += 1) {
            const newNode = nextChildren[i];
            streamedBlockMarkup.set(newNode, newNode.outerHTML);
            restoreCompletedInteractiveCards(newNode, preservedCards);
            textBody.appendChild(newNode);
        }
    } else if (existingChildren.length > nextChildren.length) {
        for (let i = nextChildren.length; i < existingChildren.length; i += 1) {
            window.Pivot.legacy.teardownPivotCharts?.(existingChildren[i]);
            existingChildren[i].remove();
        }
    }
    return true;
}

// 在流式/终态重渲染前保留已完成的 Mermaid/SVG/HTML 预览卡片，避免重复销毁 iframe 或释放 Blob 导致闪烁。
function collectCompletedInteractiveCards(root) {
    const preserved = new Map();
    if (!root?.querySelectorAll) return preserved;
    root.querySelectorAll('[data-mermaid-card][data-mermaid-pending="false"], [data-code-preview][data-code-pending="false"]').forEach(card => {
        const key = getInteractiveCardPreservationKey(card);
        if (!key) return;
        const queue = preserved.get(key) || [];
        queue.push(card);
        preserved.set(key, queue);
    });
    return preserved;
}

function restoreCompletedInteractiveCards(root, preserved) {
    if (!root?.querySelectorAll || !preserved || preserved.size === 0) return;
    const candidates = [...root.querySelectorAll('[data-mermaid-card][data-mermaid-pending="false"], [data-code-preview][data-code-pending="false"]')];
    if (root.matches?.('[data-mermaid-card][data-mermaid-pending="false"], [data-code-preview][data-code-pending="false"]')) {
        candidates.unshift(root);
    }
    candidates.forEach(nextCard => {
        const key = getInteractiveCardPreservationKey(nextCard);
        if (!key) return;
        const queue = preserved.get(key);
        if (!queue || queue.length === 0) return;
        const existingCard = queue.shift();
        if (existingCard && existingCard !== nextCard) {
            nextCard.replaceWith(existingCard);
        }
    });
}

function renderStreamingAssistantContent(textBody, statsEl, content, tokenCount, startTime) {
    if (!textBody) return;
    const messageContent = textBody.closest('.message-content') || textBody.parentElement;
    if (messageContent) messageContent._rawMessageContent = content;
    const thoughtElapsed = trackStreamingThoughtTiming(textBody, content);
    const openThoughtMatch = content.match(/^\s*<(thought|think|thinking)>/i);
    const hasOpenThought = Boolean(openThoughtMatch) && !new RegExp(`</${openThoughtMatch[1]}>`, 'i').test(content);
    const existingThoughtContent = textBody.querySelector('.thought-block.thinking .thought-content');

    if (hasOpenThought && existingThoughtContent) {
        plainStreamingNodes.delete(textBody);
        const inner = existingThoughtContent.closest('.thought-content-inner');
        const wasThoughtNearBottom = inner
            ? (inner.scrollHeight - inner.scrollTop - inner.clientHeight < 40)
            : false;
        renderStreamingMarkdown(existingThoughtContent, content.slice(openThoughtMatch[0].length),
            (source, fragment) => renderMarkdown(source, { deferPivotCharts: true, streaming: true, fragment }));
        if (inner && wasThoughtNearBottom && existingThoughtContent.closest('.thought-block')?.classList.contains('is-open')) {
            inner.scrollTop = inner.scrollHeight;
        }
    } else if (!appendPlainStreamingText(textBody, content)) {
        const thoughtState = rememberThoughtStateBeforeRender(textBody);
        renderStreamingMarkdown(textBody, content, (source, fragment, thoughtOffset) =>
            renderAiMessage(source, true, thoughtState.openStates, { fragment, thoughtOffset }));
        restoreThoughtStateAfterRender(textBody, thoughtState);
        rememberPlainStreamingText(textBody, content);
    }
    updateThoughtElapsedLabel(textBody, thoughtElapsed);
    const nextThinkingState = hasOpenThought ? '1' : '0';
    if (textBody.dataset.streamingThinking !== nextThinkingState) {
        textBody.dataset.streamingThinking = nextThinkingState;
        window.Pivot?.moduleApi?.('chat.uxComposer')?.syncComposerState?.();
    }

    const elapsed = Math.max((Date.now() - startTime) / 1000, 0.001);
    // 速率按完整请求窗口计算，分子使用包含思考在内的总 token 数，避免只按可见答案导致虚高。
    const safeTokenCount = Number.isFinite(Number(tokenCount)) ? Math.max(0, Math.round(Number(tokenCount))) : 0;
    const rawTps = safeTokenCount > 0 ? safeTokenCount / elapsed : 0;
    const modelName = String(statsEl?.dataset?.modelName || '').trim();
    const statItems = [];
    if (modelName) {
        statItems.push(`<span class="stat-item stat-model" title="模型：${escapeAttrValue(modelName)}">${ICONS.model}<span>${escapeChatStatusHtml(modelName)}</span></span>`);
    }
    if (elapsed > 0) statItems.push(`<span class="stat-item" title="生成耗时">${elapsed.toFixed(1)}s</span>`);
    if (safeTokenCount > 0) statItems.push(`<span class="stat-item" title="输出 Token 数">${safeTokenCount} Tokens</span>`);
    if (rawTps > 0) statItems.push(`<span class="stat-item" title="平均生成速度">${rawTps >= 0.05 ? rawTps.toFixed(1) : '<0.1'} t/s</span>`);
    PivotSafeHtml.setHtml(statsEl, statItems.join(''));
}

function renderStreamingMarkdown(root, content, render) {
    const previous = streamedMarkdownPrefix.get(root);
    const canReuse = previous && content.startsWith(previous.content)
        && root.children[previous.count - 1] === previous.last;
    if (canReuse && content === previous.content) return;
    const offset = canReuse ? previous.offset : 0;
    let count = canReuse ? previous.count : 0;
    const thoughtOffset = canReuse ? previous.thoughts : 0;
    const tail = content.slice(offset);
    let { boundary, thoughts } = findStableMarkdownPrefix(tail, offset);
    const prefix = boundary ? render(tail.slice(0, boundary), offset > 0, thoughtOffset) : '';
    let added = 0;
    if (prefix) {
        const preview = document.createElement('div');
        PivotSafeHtml.setHtml(preview, prefix);
        added = preview.children.length;
    }
    const html = prefix + render(tail.slice(boundary), offset + boundary > 0, thoughtOffset + thoughts);
    if (!patchTopLevelBlocks(root, html, count)) {
        if (count) patchTopLevelBlocks(root, render(content));
        count = 0;
        boundary = 0;
        added = 0;
    }
    count += added;
    if (count) streamedMarkdownPrefix.set(root, { content, offset: offset + boundary, count, thoughts: thoughtOffset + thoughts, last: root.children[count - 1] });
    else streamedMarkdownPrefix.delete(root);
}

function renderFinalAssistantStats(statsEl, { modelName = '', costTime = 0, tokenCount = 0, tps = 0 } = {}) {
    if (!statsEl) return;
    const normalizedModelName = String(modelName || statsEl.dataset.modelName || '').trim();
    if (normalizedModelName) statsEl.dataset.modelName = normalizedModelName;
    const currentModelName = String(statsEl.dataset.modelName || '').trim();
    const modelHtml = currentModelName
        ? `<span class="stat-item stat-model" title="模型：${escapeAttrValue(currentModelName)}">${ICONS.model}<span>${escapeChatStatusHtml(currentModelName)}</span></span>`
        : '';
    const safeCostTime = Number.isFinite(Number(costTime)) ? Number(costTime) : 0;
    const safeTokenCount = Number.isFinite(Number(tokenCount)) ? Math.max(0, Math.round(Number(tokenCount))) : 0;
    const safeTps = Number.isFinite(Number(tps)) ? Number(tps) : 0;
    const effectiveTps = safeTps > 0 ? safeTps : (safeCostTime > 0 && safeTokenCount > 0 ? safeTokenCount / safeCostTime : 0);
    const statItems = [];
    if (modelHtml) statItems.push(modelHtml);
    if (safeCostTime > 0) statItems.push(`<span class="stat-item" title="生成耗时">${safeCostTime.toFixed(1)}s</span>`);
    if (safeTokenCount > 0) statItems.push(`<span class="stat-item" title="输出 Token 数">${safeTokenCount} Tokens</span>`);
    if (effectiveTps > 0) statItems.push(`<span class="stat-item" title="平均生成速度">${effectiveTps >= 0.05 ? effectiveTps.toFixed(1) : '<0.1'} t/s</span>`);
    PivotSafeHtml.setHtml(statsEl, statItems.join(''));
    const footerEl = statsEl.closest('.message-footer');
    footerEl?.classList.remove('hidden');
    footerEl?.classList.remove('hover-time-only');
}

function renderAgentTaskStats(statsEl, { modelName = '', costTime = 0, outputTokens = 0, inputTokens = 0, totalTokens = 0, status = '', showTime = true } = {}) {
    if (!statsEl) return;
    const normalizedModelName = String(modelName || statsEl.dataset.modelName || '').trim();
    if (normalizedModelName) statsEl.dataset.modelName = normalizedModelName;
    const currentModelName = String(statsEl.dataset.modelName || '').trim();
    const modelHtml = currentModelName
        ? `<span class="stat-item stat-model" title="模型：${escapeAttrValue(currentModelName)}">${ICONS.model}<span>${escapeChatStatusHtml(currentModelName)}</span></span>`
        : '';
    const safeCostTime = Number.isFinite(Number(costTime)) ? Math.max(Number(costTime), 0) : 0;
    const safeOutputTokens = Number.isFinite(Number(outputTokens)) ? Math.max(Math.round(Number(outputTokens)), 0) : 0;
    const isTimeout = String(status || '').toLowerCase() === 'completed_with_errors';
    const safeTotalTokens = Math.max(Number(totalTokens) || 0, 0);
    const outputHtml = safeTotalTokens > 0
        ? `<span class="stat-item" title="累计输入 ${Math.max(Number(inputTokens) || 0, 0)} / 输出 ${safeOutputTokens} Tokens">累计模型用量 ${safeTotalTokens} Tokens</span>`
        : safeOutputTokens > 0
        ? `<span class="stat-item">累计模型输出 ${safeOutputTokens} Tokens</span>`
        : `<span class="stat-item">${isTimeout ? '模型未返回可计量输出' : '连续任务'}</span>`;
    const agentTps = safeCostTime > 0 && safeOutputTokens > 0 ? safeOutputTokens / safeCostTime : 0;
    const agentItems = [];
    if (modelHtml) agentItems.push(modelHtml);
    if (showTime && safeCostTime > 0) agentItems.push(`<span class="stat-item" title="生成耗时">${safeCostTime.toFixed(1)}s</span>`);
    agentItems.push(outputHtml);
    if (agentTps > 0) agentItems.push(`<span class="stat-item" title="平均生成速度">${agentTps >= 0.05 ? agentTps.toFixed(1) : '<0.1'} t/s</span>`);
    PivotSafeHtml.setHtml(statsEl, agentItems.join(''));
    const footerEl = statsEl.closest('.message-footer');
    footerEl?.classList.remove('hidden');
    footerEl?.classList.remove('hover-time-only');
}

function isMessageContainerNearBottom(threshold = 48) {
    const scrollApi = window.Pivot?.moduleApi?.('chat.scroll');
    if (scrollApi?.isFollowingBottom) return scrollApi.isFollowingBottom(threshold);
    const container = document.getElementById('message-container');
    if (!container) return false;
    return container.scrollHeight - container.scrollTop - container.clientHeight <= threshold;
}

function keepMessageContainerPinnedToBottom(wasNearBottom) {
    if (!wasNearBottom) return;
    const scrollApi = window.Pivot?.moduleApi?.('chat.scroll');
    if (scrollApi?.pinBottomNow) {
        scrollApi.pinBottomNow();
        return;
    }
    const container = document.getElementById('message-container');
    if (container) container.scrollTop = container.scrollHeight;
}

function keepLatestCodeBlockPinned(root, wasNearBottom) {
    if (!wasNearBottom || !root) return;
    const codeBlocks = root.querySelectorAll('.code-block pre');
    const latest = codeBlocks[codeBlocks.length - 1];
    if (latest) latest.scrollTop = latest.scrollHeight;
}

function applyAssistantMessageHtml(textBody, html, { preserveThought = true } = {}) {
    if (!textBody) return;
    streamedMarkdownPrefix.delete(textBody);
    const thoughtState = preserveThought && typeof rememberThoughtStateBeforeRender === 'function'
        ? rememberThoughtStateBeforeRender(textBody)
        : null;
    const elapsedSec = thoughtTimingByBody.get(textBody)?.elapsedSec ?? null;
    patchTopLevelBlocks(textBody, html);
    if (thoughtState && typeof restoreThoughtStateAfterRender === 'function') {
        restoreThoughtStateAfterRender(textBody, thoughtState);
    }
    updateThoughtElapsedLabel(textBody, elapsedSec);
    window.Pivot.legacy.renderPivotCharts?.(textBody);
}

function isMessageContentInDocument(messageContent) {
    return Boolean(messageContent && document.body.contains(messageContent));
}

let contextUsageRefreshSeq = 0;

async function refreshCurrentContextUsage(sessionId = currentSessionId) {
    const targetSessionId = String(sessionId || '');
    if (!targetSessionId || !window.Pivot.legacy.updateContextUsage) return null;
    if (String(currentSessionId || '') !== targetSessionId) return null;
    const seq = ++contextUsageRefreshSeq;
    const selectedModel = () => document.getElementById('model-selector')?.value || '';
    const modelId = selectedModel();
    try {
        const modelParam = modelId ? `?modelId=${encodeURIComponent(modelId)}` : '';
        const res = await apiFetch(`${API_BASE}/sessions/${encodeURIComponent(targetSessionId)}/context${modelParam}`);
        const data = await res.json().catch(() => ({}));
        if (seq !== contextUsageRefreshSeq || String(currentSessionId || '') !== targetSessionId || selectedModel() !== modelId) return null;
        if (res.ok) {
            window.Pivot.legacy.updateContextUsage(data.contextMeta || null);
            return data.contextMeta || null;
        }
    } catch (e) {
        console.warn('刷新上下文用量失败', e);
    }
    return null;
}

async function readChatErrorMessage(response) {
    const fallback = `服务器拒绝 (${response.status})`;
    const responseType = response.headers.get('content-type') || '';
    try {
        if (responseType.includes('application/json')) {
            const data = await response.json();
            const message = data.error?.message || data.error || data.message;
            return message ? String(message) : fallback;
        }
        const text = await response.text();
        return text ? text.slice(0, 300) : fallback;
    } catch (e) {
        return fallback;
    }
}


function createRetryActionIcon() {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const arc = document.createElementNS(svgNS, 'path');
    arc.setAttribute('d', 'M13.2 8a5.2 5.2 0 1 1-1.4-3.55');
    const arrow = document.createElementNS(svgNS, 'path');
    arrow.setAttribute('d', 'M13.5 2.6v3h-3');
    svg.append(arc, arrow);
    return svg;
}

function renderRetryableChatError(textBody, message, { sessionId = '', regenerateMessageId = null, retryable = true, retry = null, append = false } = {}) {
    if (!textBody) return;
    const safeMsg = escapeChatStatusHtml(message || '生成失败');
    if (!retryable) {
        if (!append) PivotSafeHtml.setHtml(textBody, `<div class="error-detail">${safeMsg}</div>`);
        return;
    }
    const button = document.createElement('button');
    button.className = 'chat-retry-btn';
    button.type = 'button';
    button.dataset.chatRetrySessionId = sessionId;
    button.dataset.chatRetryMessageId = String(regenerateMessageId || '');
    const label = document.createElement('span');
    label.textContent = '重新尝试';
    button.append(createRetryActionIcon(), label);
    button._retryChatRequest = retry;

    if (!append) {
        PivotSafeHtml.setHtml(textBody, `<div class="chat-error-banner" role="alert"><div class="error-detail">${safeMsg}</div></div>`);
        const banner = textBody.querySelector('.chat-error-banner');
        const actions = document.createElement('div');
        actions.className = 'chat-error-actions';
        actions.append(button);
        (banner || textBody).append(actions);
        return;
    }

    const actions = document.createElement('div');
    actions.className = 'chat-error-actions is-attached';
    const hint = document.createElement('span');
    hint.className = 'chat-error-hint';
    hint.textContent = '本次生成未完成，可直接重新尝试';
    actions.append(hint, button);
    textBody.append(actions);
}

if (typeof document !== 'undefined') {
    document.addEventListener('click', (event) => {
        const retryBtn = event.target?.closest?.('[data-chat-retry-session-id]');
        if (!retryBtn || retryBtn.disabled) return;
        const targetSessionId = String(retryBtn.dataset.chatRetrySessionId || '');
        if (targetSessionId && String(window.Pivot?.legacy?.currentSessionId || currentSessionId || '') !== targetSessionId) {
            return;
        }
        const rawMsgId = Number.parseInt(retryBtn.dataset.chatRetryMessageId || '', 10);
        const operation = retryBtn._retryChatRequest || (rawMsgId > 0
            ? () => window.Pivot.legacy.sendMessage?.({ regenerate: true, regenerateMessageId: rawMsgId }) : null);
        if (!operation) return;
        retryBtn.disabled = true;
        void Promise.resolve().then(operation).then(saved => {
            if (saved && retryBtn.isConnected) {
                const bubble = retryBtn.closest('.message.assistant');
                if (!bubble?.dataset.messageId) bubble?.remove();
                else (retryBtn.closest('.chat-error-actions') || retryBtn).remove();
            }
        }).catch(error => window.Pivot.legacy.showToast?.(error.message, 'warning')).finally(() => { retryBtn.disabled = false; });
    });
}

window.Pivot.exposeModule('chat.streaming', {
    renderAssistantRouteMetadata,
    renderAssistantTraceEvent,
    resolveStreamInterval,
    stripStreamingThoughtContent,
    estimateStreamingAnswerTokenCount,
    splitAssistantStreamDelta,
    createBrowserSseParser,
    renderStreamingAssistantContent,
    renderFinalAssistantStats,
    renderAgentTaskStats,
    isMessageContainerNearBottom,
    keepMessageContainerPinnedToBottom,
    keepLatestCodeBlockPinned,
    applyAssistantMessageHtml,
    renderRetryableChatError,
    isMessageContentInDocument,
    refreshCurrentContextUsage,
    readChatErrorMessage
}, [
    'renderAssistantRouteMetadata',
    'renderAssistantTraceEvent',
    'resolveStreamInterval',
    'stripStreamingThoughtContent',
    'estimateStreamingAnswerTokenCount',
    'refreshCurrentContextUsage'
]);
