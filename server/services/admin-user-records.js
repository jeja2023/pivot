'use strict';

const { EventEmitter, once } = require('node:events');
const { escapeCsvCell } = require('../csv');
const { readUserRecordBatches } = require('../repositories/admin-user-records');

async function exportUserRecordsCsv(filters, output) {
    let count = 0;
    const transfer = new AbortController();
    // 压缩中间件把 drain 监听交给压缩流，但移除时仍操作原响应。整次导出只向响应注册一次。
    const flow = new EventEmitter();
    output.on('drain', () => flow.emit('drain'));
    output.once('close', () => transfer.abort());
    let header = '\uFEFF序号,时间,会话,模型,输入 Token,输出 Token,用户输入,模型输出,状态,会话 ID\r\n';
    await readUserRecordBatches(filters, async records => {
        if (output.destroyed) throw new Error('用户记录导出已中断');
        const rows = records.map(record => [
            ++count, record.created_at,
            record.session_title || '未命名会话', record.model_name, record.input_tokens, record.output_tokens,
            record.user_content, record.assistant_content, record.deleted_at ? '已删除' : '正常', record.session_id
        ].map(escapeCsvCell).join(','));
        const chunk = header + rows.join('\r\n') + '\r\n';
        header = '';
        if (!output.write(chunk)) {
            await once(flow, 'drain', { signal: AbortSignal.any([transfer.signal, AbortSignal.timeout(30000)]) });
        }
    });
    if (!count) output.write(header);
    return count;
}

module.exports = { exportUserRecordsCsv };
