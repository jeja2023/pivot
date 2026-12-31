'use strict';

// 只清理旧版本助手答复中的固定状态前缀。原始消息、引用、示例和真实执行结果留在原处。
function toolHistoryContent(message) {
    const { role, content } = message;
    if (role !== 'assistant' || typeof content !== 'string' || !content.includes('工具')) return content;
    let fence = '';
    const cleaned = content.split('\n').map(line => {
        const delimiter = line.match(/^[ \t]*(\x60{3,}|~{3,})(.*)$/u);
        if (fence) {
            if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = '';
            return line;
        }
        if (delimiter) {
            fence = delimiter[1];
            return line;
        }
        if (/^ {0,3}(?:#{1,6}\s*)?(?:\*\*)?先说明工具库状态(?:\*\*)?[：:]?\s*$/u.test(line)) return '';
        if (/^本轮未选出可执行的工具，请指定工具和要处理的内容。?\s*$/u.test(line)) return '';
        return line.replace(/^ {0,3}(?:(?:\*\*)?(?:另外)?说明(?:\*\*)?[：:]\s*)?本轮工具库(?:上下文(?:明示|显示|提示))?[：:]?\s*(?:\*\*)?(?:允许范围内)?(?:没有匹配(?:用户请求)?的(?:工具库)?工具(?:被调用)?|未匹配到(?:合适的|可用)?工具)(?:\*\*)?(?:[，,；;]\s*(?:\*\*)?未(?:实际)?调用(?:任何)?工具(?:\*\*)?)?[，,。；;]\s*/u, '');
    }).join('\n');
    return cleaned === content ? content : cleaned.trim();
}

module.exports = { toolHistoryContent };
