'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createChatAttachmentTextCache } = require('../server/services/chat-attachment-text-cache');
const { selectChatHistoryWindow } = require('../server/services/chat-history-window');
const { createChatStreamUsage, resolveChatStreamUsage } = require('../server/services/chat-stream-usage');
const { normalizeChatError } = require('../server/services/chat-errors');
const { queryOne, query, execute } = require('../server/db/client');
const { flushAllWrites } = require('../server/services/db-write-queue');
const { createChatFixture, startFakeUpstream, startChatRouteServer, postChat } = require('./security-chat/chat-route-harness');

test('历史窗口保留摘要、最近完整回合及当前附件预算', () => {
    const messages = [
        { role: 'system', is_summary: 1, tokens: 5 },
        { role: 'user', tokens: 50 }, { role: 'assistant', tokens: 30 },
        { role: 'user', tokens: 20 }, { role: 'assistant', tokens: 20 },
        { role: 'user', tokens: 15 }
    ];
    const result = selectChatHistoryWindow(messages, {
        inputBudget: 100, systemTokens: 10, reservedDocumentTokens: 20, estimate: message => message.tokens
    });
    assert.deepEqual(result.messages, [messages[0], ...messages.slice(3)]);
    assert.equal(result.remainingTokens, 30);
});

test('附件缓存合并并发解析，并按附件身份、文件版本和提取额度失效', async () => {
    let count = 0;
    let version = 1;
    const cached = createChatAttachmentTextCache({
        extract: async () => { count++; return '隔离文档正文'; },
        fileStat: async () => ({ isFile: () => true, size: 10, mtimeMs: version, ctimeMs: version, ino: 1, dev: 1 })
    });
    const file = { id: 1, path: 'fixture', fileType: 'text/plain' };
    assert.deepEqual(await Promise.all([cached(file, '文件.txt', 100), cached(file, '文件.txt', 100)]), ['隔离文档正文', '隔离文档正文']);
    assert.equal(count, 1);
    await cached({ ...file, id: 2 }, '文件.txt', 100);
    await cached(file, '文件.txt', 4);
    version++;
    await cached(file, '文件.txt', 100);
    assert.equal(count, 4);
});

test('按每次模型调用结算，真实零用量保留，断流估算只写一次', async () => {
    assert.deepEqual(resolveChatStreamUsage({ input_tokens: 8, output_tokens: 0, total_tokens: 8 }, 20, 10),
        { inputTokens: 8, outputTokens: 0, totalTokens: 8, source: 'chat_provider' });
    assert.deepEqual(resolveChatStreamUsage({ total_tokens: 7 }, 4, 20),
        { inputTokens: 4, outputTokens: 3, totalTokens: 7, source: 'chat_mixed' });
    const writes = [];
    const stream = createChatStreamUsage({ userId: 3, modelId: 5, inputEstimate: 10, record: (...values) => writes.push(values) });
    assert.equal(await stream.settle(), null);
    stream.accept();
    stream.count('已读');
    await Promise.all([stream.settle(), stream.settle()]);
    assert.deepEqual(writes, [[3, 5, 14, 'chat_estimated', 10, 4]]);
    assert.equal(normalizeChatError({ code: 'AI_QUEUE_FULL' }).retryable, true);
    assert.equal(normalizeChatError({ code: 'AI_QUEUE_TIMEOUT' }).statusCode, 503);
});

test('聊天仅解析窗口内有权访问的附件，过期后不可命中已预热的正文', async t => {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const { resolveUploadUrlPath, toProjectRelativePath } = require('../server/security');
    const { getContext } = require('../server/llm');
    const fixture = createChatFixture({ prefix: 'optimized_attachment' });
    const files = [];
    t.after(async () => {
        await Promise.all(files.map(file => fs.rm(file, { force: true })));
        fixture.cleanup();
    });
    const upload = async (name, content) => {
        const url = `/uploads/${fixture.userId}/${fixture.sessionId}/${name}`;
        const file = resolveUploadUrlPath(url);
        files.push(file);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
        const row = await queryOne("INSERT INTO attachments (user_id,session_id,file_name,file_path,file_type) VALUES (?,?,?,?,'text/plain') RETURNING id",
            [fixture.userId, fixture.sessionId, name, toProjectRelativePath(file)]);
        return { id: row.id, link: `[附件: ${name}](${url})` };
    };
    const old = await upload('old.txt', '旧附件不应再解析');
    const current = await upload('current.txt', '当前附件正文可以解析');
    await execute("INSERT INTO messages(session_id,user_id,role,content) VALUES (?,?,'user',?)",
        [fixture.sessionId, fixture.userId, `${'旧上下文'.repeat(2500)}\n${old.link}`]);
    const latest = await queryOne("INSERT INTO messages(session_id,user_id,role,content) VALUES (?,?,'user',?) RETURNING id",
        [fixture.sessionId, fixture.userId, `分析附件\n${current.link}`]);
    const read = () => getContext(fixture.sessionId, fixture.userId, { max_input_tokens: 1500 }, { maxMessageId: latest.id });
    const first = JSON.stringify(await read());
    assert.match(first, /当前附件正文可以解析/);
    assert.doesNotMatch(first, /旧附件不应再解析|旧上下文/);
    await execute("UPDATE attachments SET expires_at=NOW() - INTERVAL '1 minute' WHERE id = ?", [current.id]);
    assert.doesNotMatch(JSON.stringify(await read()), /当前附件正文可以解析/);
});

test('Chat Completions 使用真实用量帧，拒绝该字段时仅重试一次，重答不重复计旧消息', async t => {
    const attempts = [];
    let rejectUsage = false;
    const upstream = await startFakeUpstream({ handler(req, res) {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const body = JSON.parse(raw);
            if (!body.stream) return res.end(JSON.stringify({ choices: [{ message: { content: '测试对话' } }] }));
            attempts.push(body);
            if (rejectUsage && body.stream_options) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: { message: 'Unsupported parameter stream_options' } }));
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write('data: {"choices":[{"delta":{"content":"测试内容生成完毕。"},"finish_reason":"stop"}]}\n\n');
            if (body.stream_options) res.write('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":4,"total_tokens":24}}\n\n');
            res.end('data: [DONE]\n\n');
        });
    } });
    const fixture = createChatFixture({ prefix: 'optimized_chat_usage', upstreamUrl: upstream.url });
    const server = await startChatRouteServer({ fixture, agentExecutionEnabled: false });
    t.after(async () => { await server.close(); await upstream.close(); await flushAllWrites(); fixture.cleanup(); });
    const base = { sessionId: fixture.sessionId, modelId: fixture.modelId, ragEnabled: false };
    const first = await postChat(server.port, { ...base, content: '讲讲会话处理。', clientRequestId: 'chat_usage_initial' });
    const savedUser = first.events.find(event => event.type === 'message_saved' && event.role === 'user');
    const savedReply = first.events.find(event => event.type === 'message_saved' && event.role === 'assistant');
    assert.ok(savedUser, JSON.stringify(first.events));
    assert.equal(savedReply?.tokenCount, 4);
    await flushAllWrites();
    assert.equal((await queryOne('SELECT token_count FROM model_daily_consumption WHERE user_id = ? AND model_id = ?', [fixture.userId, fixture.modelId])).token_count, 24);
    const replay = await postChat(server.port, { ...base, content: '讲讲会话处理。', clientRequestId: 'chat_usage_initial' });
    assert.equal(replay.events.find(event => event.type === 'message_saved' && event.role === 'assistant')?.messageId, savedReply.messageId);
    assert.equal(attempts.length, 1);
    rejectUsage = true;
    const regenerated = await postChat(server.port, { ...base, regenerate: true, regenerateMessageId: savedUser.messageId, clientRequestId: 'chat_usage_regeneration' });
    assert.ok(regenerated.events.some(event => event.type === 'message_saved' && event.role === 'assistant'), JSON.stringify(regenerated.events));
    assert.deepEqual(attempts.map(attempt => Boolean(attempt.stream_options?.include_usage)), [true, true, false]);
    const followUp = await postChat(server.port, { ...base, regenerate: true, regenerateMessageId: savedUser.messageId, clientRequestId: 'chat_usage_regeneration_again' });
    assert.ok(followUp.events.some(event => event.type === 'message_saved' && event.role === 'assistant'));
    assert.deepEqual(attempts.map(attempt => Boolean(attempt.stream_options?.include_usage)), [true, true, false, false]);
    for (const attempt of attempts) {
        assert.equal(attempt.messages.filter(message => message.role === 'user').length, 1);
        assert.ok(attempt.messages.every(message => message.role !== 'assistant'));
    }
    await flushAllWrites();
    const usage = await query("SELECT source, token_count FROM model_usage_events WHERE user_id = ? AND model_id = ? AND source LIKE 'chat_%' ORDER BY id", [fixture.userId, fixture.modelId]);
    assert.deepEqual(usage.map(row => row.source), ['chat_provider', 'chat_estimated', 'chat_estimated']);
    assert.equal((await queryOne('SELECT token_count FROM model_daily_consumption WHERE user_id = ? AND model_id = ?', [fixture.userId, fixture.modelId])).token_count,
        usage.reduce((total, row) => total + row.token_count, 0));
});

test('本地长会话压测区分首字和完成耗时，并校验不同会话的并发重答', async t => {
    const { performance } = require('node:perf_hooks');
    const upstream = await startFakeUpstream({ replyChunks: ['合成压力测试回答。'], usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 } });
    const fixture = createChatFixture({ prefix: 'long_chat_capacity', upstreamUrl: upstream.url, modelColumns: { max_input_tokens: 16000 } });
    const server = await startChatRouteServer({ fixture, agentExecutionEnabled: false });
    const sessions = Array.from({ length: 4 }, (_, index) => `${fixture.sessionId}-${index}`);
    t.after(async () => {
        await server.close();
        await upstream.close();
        await flushAllWrites();
        await execute('DELETE FROM chat_conversation_turns WHERE session_id = ANY(?::text[])', [sessions]);
        await execute('DELETE FROM messages WHERE session_id = ANY(?::text[])', [sessions]);
        await execute('DELETE FROM sessions WHERE id = ANY(?::text[])', [sessions]);
        fixture.cleanup();
    });
    await execute(`INSERT INTO sessions(id,user_id,title) SELECT id,?,'长会话回归' FROM unnest(?::text[]) AS id`, [fixture.userId, sessions]);
    await execute(`
        INSERT INTO messages(session_id,user_id,role,content,context_archived,context_token_count)
        SELECT session,?,CASE WHEN n % 2 = 1 THEN 'user' ELSE 'assistant' END,
               CONCAT('第', n, '条历史：', REPEAT('合成材料与流程记录。', 40)),
               CASE WHEN n < 1160 THEN 1 ELSE 0 END, 700
        FROM unnest(?::text[]) AS session CROSS JOIN generate_series(1,1200) n
    `, [fixture.userId, sessions]);
    const sources = await query(`
        SELECT DISTINCT ON (session_id) session_id,id FROM messages
        WHERE session_id = ANY(?::text[]) AND role='user' ORDER BY session_id,id DESC
    `, [sessions]);
    const trials = [];
    for (let round = 1; round <= 3; round++) {
        const samples = await Promise.all(sources.map(async ({ session_id, id }, index) => {
            const start = performance.now();
            const response = await fetch(`http://127.0.0.1:${server.port}/chat`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30000),
                body: JSON.stringify({ sessionId: session_id, modelId: fixture.modelId, regenerate: true,
                    regenerateMessageId: id, clientRequestId: `capacity_${round}_${index}` })
            });
            const reader = response.body.getReader();
            const decoder = new globalThis.TextDecoder();
            let raw = '', firstContentMs = null;
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                raw += decoder.decode(value, { stream: true });
                if (firstContentMs === null && /data: \{"content":"/.test(raw)) firstContentMs = performance.now() - start;
            }
            const elapsed = performance.now() - start;
            assert.ok(firstContentMs !== null, raw.slice(-450));
            assert.equal((raw.match(/"type":"message_saved","role":"assistant"/g) || []).length, 1);
            return { firstContentMs, elapsed };
        }));
        trials.push(...samples);
    }
    const quantile = (key, fraction) => Math.round(trials.map(sample => sample[key]).sort((left, right) => left - right)[Math.ceil(trials.length * fraction) - 1]);
    t.diagnostic(JSON.stringify({
        concurrentSessions: sessions.length, rowsPerSession: 1200, requests: trials.length,
        firstContentP50Ms: quantile('firstContentMs', 0.5), firstContentP95Ms: quantile('firstContentMs', 0.95),
        completedP50Ms: quantile('elapsed', 0.5), completedP95Ms: quantile('elapsed', 0.95)
    }));
});
