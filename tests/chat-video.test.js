'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { inspectChatVideo, prepareModelVideo, resolveChatVideoMime, isAllowedChatVideoMime, isAllowedUploadVideoMime } = require('../server/services/chat-video-media');
const { hasChatVideoAttachment, stripChatVideoAttachments, appendChatVideo, resolveChatVideo } = require('../server/services/chat-video');
const { verifyUploadedMagic } = require('../server/upload');
const { normalizeProviderRequestData } = require('../server/services/agent-provider-envelope');
const run = promisify(execFile);

test('发送给模型的 MP4 只含画面，拒绝超时长和无画面文件', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-chat-video-'));
    const source = path.join(dir, 'source.mp4');
    const normalized = path.join(dir, 'normalized.mp4');
    const long = path.join(dir, 'long.mp4');
    const audio = path.join(dir, 'audio.mp4');
    t.after(async () => {
        for (const file of [source, normalized, long, audio]) await fs.rm(file, { force: true });
        await fs.rmdir(dir);
    });
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=320x180:r=12:d=2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-c:a', 'aac', source]);
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=32x32:r=1:d=61', '-c:v', 'libx264', long]);
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'aac', audio]);
    assert.deepEqual(await inspectChatVideo(source), { duration: 2, width: 320, height: 180 });
    await assert.rejects(inspectChatVideo(long), { code: 'CHAT_VIDEO_TOO_LONG' });
    await assert.rejects(inspectChatVideo(audio), { code: 'CHAT_VIDEO_INVALID' });
    const part = await prepareModelVideo(source);
    await fs.writeFile(normalized, Buffer.from(part.video_url.url.split(',')[1], 'base64'));
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,avg_frame_rate', '-of', 'json', normalized]);
    assert.deepEqual(JSON.parse(stdout).streams, [{ codec_type: 'video', avg_frame_rate: '2/1' }]);
});

test('视频只允许从聊天的会话附件进入已验证的 Chat Completions 模型', async () => {
    const link = String.raw`[附件: 录屏\[样本\].MP4](/uploads/1/session/2.MP4)`;
    assert.equal(hasChatVideoAttachment(link), true);
    assert.equal(hasChatVideoAttachment('[附件: 外部.mp4](https://example.com/clip.mp4)'), false);
    assert.equal(stripChatVideoAttachments(`请分析\n${link}`), '请分析\n[视频附件]');
    await assert.rejects(resolveChatVideo({ content: link, model: { supports_vision: 1 } }), { code: 'CHAT_VIDEO_UNSUPPORTED' });
    await assert.rejects(resolveChatVideo({ content: link, model: { supports_video: 1, url: 'https://example.com/v1/responses' } }),
        { code: 'CHAT_VIDEO_UNSUPPORTED' });
    await assert.rejects(resolveChatVideo({ content: `${link}\n${link}`, model: { supports_video: 1 } }), { code: 'CHAT_VIDEO_COUNT_LIMIT' });

    const earlier = { role: 'user', content: '旧问题' };
    const video = { type: 'video_url', video_url: { url: 'data:video/mp4;base64,dmlkZW8=' }, videoInputTokens: 128 };
    const messages = appendChatVideo([earlier, { role: 'user', content: '当前问题' }], video);
    assert.equal(messages[0], earlier);
    assert.equal(normalizeProviderRequestData({ messages }).messages[1].content.some(part => part.type === 'video_url'), false);
    assert.deepEqual(normalizeProviderRequestData({ messages }, { allowVideo: true }).messages[1].content.at(-1),
        { type: 'video_url', video_url: video.video_url });
});

test('CI 工作流准备 ffmpeg 且模型管理列表按默认优先与最新倒序排布', async () => {
    const ciYml = await fs.readFile(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
    const modelsRoute = await fs.readFile(path.join(__dirname, '..', 'server', 'routes', 'models.js'), 'utf8');
    const modelsActions = await fs.readFile(path.join(__dirname, '..', 'client', 'chat', 'models-actions.js'), 'utf8');
    assert.equal((ciYml.match(/apt-get install -y --no-install-recommends ffmpeg/g) || []).length, 2);
    assert.match(modelsRoute, /ORDER BY \$\{sortDefaultExpr\} DESC, m\.id DESC/);
    assert.match(modelsActions, /loadModels\(id \? \(pageState\.models \|\| 1\) : 1\)/);
});

test('常见录屏格式 MKV/WebM/MOV/M4V/AVI 支持魔数校验、元信息探测与转码发送', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pivot-chat-video-mkv-'));
    const mkvFile = path.join(dir, 'recording.mkv');
    const fakeMkv = path.join(dir, 'fake.mkv');
    t.after(async () => {
        await fs.rm(mkvFile, { force: true });
        await fs.rm(fakeMkv, { force: true });
        await fs.rmdir(dir);
    });
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=green:s=240x160:r=10:d=2', '-c:v', 'libx264', mkvFile]);
    await fs.writeFile(fakeMkv, Buffer.from('not-a-matroska-video'));

    assert.equal(await verifyUploadedMagic({ path: mkvFile, originalname: 'recording.mkv' }), true);
    assert.equal(await verifyUploadedMagic({ path: fakeMkv, originalname: 'fake.mkv' }), false);
    assert.equal(resolveChatVideoMime('screen.MKV'), 'video/x-matroska');
    assert.equal(resolveChatVideoMime('clip.webm'), 'video/webm');
    assert.equal(resolveChatVideoMime('demo.mov'), 'video/quicktime');
    assert.equal(resolveChatVideoMime('legacy.avi'), 'video/x-msvideo');
    assert.equal(isAllowedChatVideoMime('video/x-matroska'), true);
    assert.equal(isAllowedUploadVideoMime(''), true);
    assert.equal(isAllowedUploadVideoMime('application/octet-stream'), true);

    assert.deepEqual(await inspectChatVideo(mkvFile), { duration: 2, width: 240, height: 160 });
    const part = await prepareModelVideo(mkvFile);
    assert.equal(part.type, 'video_url');
    assert.match(part.video_url.url, /^data:video\/mp4;base64,/);

    const mkvLink = '[附件: 录屏.mkv](/uploads/1/session/clip.mkv)';
    assert.equal(hasChatVideoAttachment(mkvLink), true);
    assert.equal(stripChatVideoAttachments(`看看问题\n${mkvLink}`), '看看问题\n[视频附件]');

    // 传入纯扩展名与完整文件名时均应正确解析 MIME（避免 path.extname('.mp4') 返回空串）
    assert.equal(resolveChatVideoMime('.mp4'), 'video/mp4');
    assert.equal(resolveChatVideoMime('.MKV'), 'video/x-matroska');
    assert.equal(resolveChatVideoMime('.webm'), 'video/webm');
    assert.equal(resolveChatVideoMime('.mov'), 'video/quicktime');
    assert.equal(resolveChatVideoMime('.m4v'), 'video/x-m4v');
    assert.equal(resolveChatVideoMime('.avi'), 'video/x-msvideo');
    assert.equal(resolveChatVideoMime('录屏[样本].mp4'), 'video/mp4');
    assert.equal(resolveChatVideoMime('.txt'), '');
});
