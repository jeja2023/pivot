'use strict';

const { EventEmitter, once } = require('node:events');
const { escapeCsvCell } = require('../csv');
const { readUserRecordBatches, readRecordBatches } = require('../repositories/admin-user-records');

function exportUserRecordsCsv(filters, output) {
    return writeCsv(output, '序号,时间,会话,模型,输入 Token,输出 Token,用户输入,模型输出,状态,会话 ID',
        consume => readUserRecordBatches(filters, consume), (record, index) => [
            index, record.created_at, record.session_title || '未命名会话', record.model_name,
            record.input_tokens, record.output_tokens, record.user_content, record.assistant_content,
            record.deleted_at ? '已删除' : '正常', record.session_id
        ]);
}

function exportUsageDetailsCsv({ whereClause, params }, output) {
    const { usageDetailsSql, formatUsageRoleLabel } = require('./admin-stats-service');
    return writeCsv(output, '时间,用户名,显示名,模型,角色,输入Token,输出Token,总Token',
        consume => readRecordBatches(usageDetailsSql(whereClause, true), params, consume, true), record => [
            record.created_at, record.username, record.nickname || '', record.model_name || '未知',
            formatUsageRoleLabel(record.role), record.input_tokens || 0, record.output_tokens || 0, record.token_count
        ]);
}

async function writeCsv(output, columns, readBatches, cells) {
    let count = 0;
    const transfer = new AbortController();
    // 压缩中间件把 drain 监听交给压缩流，但移除时仍操作原响应。整次导出只向响应注册一次。
    const flow = new EventEmitter();
    output.on('drain', () => flow.emit('drain'));
    output.once('close', () => transfer.abort());
    let header = '\uFEFF' + columns + '\r\n';
    await readBatches(async records => {
        if (output.destroyed || transfer.signal.aborted) throw new Error('导出已中断');
        const rows = records.map(record => cells(record, ++count).map(escapeCsvCell).join(','));
        const chunk = header + rows.join('\r\n') + '\r\n';
        header = '';
        if (!output.write(chunk)) {
            await once(flow, 'drain', { signal: AbortSignal.any([transfer.signal, AbortSignal.timeout(30000)]) });
        }
    });
    if (output.destroyed || transfer.signal.aborted) throw new Error('导出已中断');
    if (!count) output.write(header);
    return count;
}

module.exports = { exportUserRecordsCsv, exportUsageDetailsCsv, writeCsv };
