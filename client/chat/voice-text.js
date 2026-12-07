/* 语音转写拼接、朗读分段与回声比对；不改写用户识别内容。 */
(function () {
    function comparableText(value) {
        return String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    }

    function joinTranscript(left, right) {
        const before = String(left || '');
        const after = String(right || '');
        if (!before || !after) return before + after;
        const space = /[a-z0-9]$/i.test(before) && /^[a-z0-9]/i.test(after) ? ' ' : '';
        return before + space + after;
    }

    function speechSegments(value, limit = 120) {
        let remaining = String(value || '');
        const parts = [];
        while (remaining.length) {
            let end = Math.min(limit, remaining.length);
            if (end < remaining.length) {
                const candidate = remaining.slice(0, end);
                const boundaries = [...candidate.matchAll(/[。！？!?；;，,、：:\n\s]/gu)];
                const boundary = boundaries.filter(item => item.index >= limit / 3).at(-1);
                if (boundary) end = boundary.index + boundary[0].length;
                // 不把辅助平面的字符拆成两个无效代理项。
                if (/[\uD800-\uDBFF]/u.test(remaining[end - 1])) end--;
            }
            parts.push(remaining.slice(0, end));
            remaining = remaining.slice(end);
        }
        return parts;
    }

    function stripThoughtBlocks(value) {
        return String(value || '')
            .replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
            .replace(/<(thought|think|thinking)\b[^>]*>[\s\S]*$/gi, '');
    }

    function toSpokenText(value) {
        let text = stripThoughtBlocks(value);
        if (!text) return '';
        text = text.replace(/```[\s\S]*?```/g, '代码片段已省略。');
        text = text.replace(/```[\s\S]*$/g, '');
        text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? `图片 ${alt}` : ''));
        text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
        text = text.replace(/https?:\/\/\S+/gi, '');
        text = text.replace(/`([^`\n]+)`/g, '$1');
        text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
        text = text.replace(/^\s{0,3}>\s?/gm, '');
        text = text.replace(/^\s*[-*+]\s+/gm, '');
        text = text.replace(/(\*\*|__|\*|_|~~)/g, '');
        text = text.replace(/\$\$([\s\S]+?)\$\$/g, '$1');
        text = text.replace(/\$([^$\n]+)\$/g, '$1');
        text = text.replace(/[ \t]{2,}/g, ' ').replace(/\n{2,}/g, '\n');
        return text.trim();
    }

    function isPlaybackEcho(transcript, playbackTexts = []) {
        const heard = comparableText(transcript).slice(0, 240);
        if (!heard) return true;
        const played = comparableText(playbackTexts.join('')).slice(-2400);
        if (!played) return false;
        if (played.includes(heard)) return true;
        if (heard.length < 5) return false;
        const correction = heard.match(/不对|不是|不要|不用|不需要|等一下|暂停|停止|退出|我说|我问|纠正|改成|换个/u)?.[0];
        if (correction && !played.includes(correction)) return false;
        // 对齐到朗读内容的任意片段，复用两行缓冲避免大数组重复分配。
        const allowance = Math.max(1, Math.floor(heard.length * 0.2));
        const cols = played.length + 1;
        let previous = new Uint16Array(cols);
        let next = new Uint16Array(cols);
        for (let row = 1; row <= heard.length; row++) {
            next[0] = row;
            const heardChar = heard[row - 1];
            for (let column = 1; column < cols; column++) {
                const cost = heardChar === played[column - 1] ? 0 : 1;
                const del = previous[column] + 1;
                const ins = next[column - 1] + 1;
                const sub = previous[column - 1] + cost;
                next[column] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
            }
            const swap = previous;
            previous = next;
            next = swap;
        }
        for (let column = 0; column < cols; column++) {
            if (previous[column] <= allowance) return true;
        }
        return false;
    }

    function isExitCommand(transcript) {
        return /^(?:请|请帮我|帮我|我要|我想)?(?:退出|退出语音|退出实时语音|结束语音|结束实时语音|关闭语音|关闭实时语音|停止语音|停止实时语音)(?:吧|了|谢谢)?$/u.test(comparableText(transcript));
    }

    const api = { comparableText, isExitCommand, isPlaybackEcho, joinTranscript, speechSegments, stripThoughtBlocks, toSpokenText };
    if (typeof window !== 'undefined') window.Pivot?.exposeModule?.('chat.voiceText', api);
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
