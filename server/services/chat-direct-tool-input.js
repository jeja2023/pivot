'use strict';

const { currentUserText, currentRequestText } = require('./chat-request-constraints');
const { readDiagramRequest, prepareDiagramInput, buildDiagramAnswer } = require('./chat-offline-diagram');

const PYTHON_FENCE = /^[ \t]*(`{3,}|~{3,})(?:python|py)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*$/imu;
const AUDIT_REQUEST = /^(?:(?:请|帮我|麻烦)\s*)*(?:(?:静态)?(?:检查|审查|扫描)(?:一下)?\s*(?:(?:(?:下面|以下)(?:的|这)?|这)(?:一?[段份])?)?\s*Python(?:\s*(?:源码|代码|脚本))?|(?:对|给)\s*(?:(?:下面|以下)(?:的|这)?|这)(?:一?[段份])?\s*Python\s*(?:源码|代码|脚本)做静态检查)[\s：:。！!]*$/iu;
const TABLE_LIST_REQUEST = /^(?:(?:请|帮我|麻烦)\s*)*(?:列出|查看|显示)\s*(.+?)(?:中|里)?(?:的)?(?:全部|所有)?(?:数据表|表和视图|表)[\s。！!]*$/u;
const REPORT_LIST_REQUEST = /^(?:(?:请|帮我|麻烦)\s*)*(?:列出|查看|显示)\s*(.*?)报表目录(?:中|里)?(?:的)?(?:全部|所有)?(?:报表文件|文件|报表)[\s。！!]*$/u;

function readAuditRequest(prompt) {
    if (!/\bPython\b/iu.test(prompt)) return null;
    // 只扫描用户粘贴的完整代码块，保留其中的链接和前导空格。
    const text = currentUserText(prompt, { stripAttachmentLinks: false });
    const code = text.match(PYTHON_FENCE);
    const command = currentUserText(code ? text.slice(0, code.index) + text.slice(code.index + code[0].length) : text);
    if (!AUDIT_REQUEST.test(command)) return null;
    const source = code?.[2];
    if (!source?.trim()) return { input: null };
    if (Buffer.byteLength(source) > 262144) return { input: null, tooLarge: true };
    return { input: { source_code: source } };
}

function markdownValue(value, max = 160) {
    return String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, max)
        .replace(/[\\`*_{}[\]()<>|&.!:+~#=-]/gu, '\\$&');
}

function describeAuditFinding(issue) {
    if (!Number.isSafeInteger(issue?.line) || issue.line < 1 || !Number.isSafeInteger(issue.column) || issue.column < 1
        || typeof issue.target !== 'string' || typeof issue.description !== 'string') throw new Error('Python 审查明细无效。');
    return `| ${issue.line} | ${issue.column} | ${markdownValue(issue.target)} | ${markdownValue(issue.description)} |`;
}

function buildAuditAnswer(result) {
    const data = result?.structuredContent?.pivotArtifact;
    if (data?.kind !== 'audit') throw new Error('Python 审查工具未返回扫描结果。');
    if (data.data?.status === 'not_scanned') {
        return 'Python 静态检查未完成。源码可能无法解析或超过扫描限制，请检查语法或分段重试。';
    }
    if (data.data?.status !== 'completed' || !Array.isArray(data.data.issues)) throw new Error('Python 审查结果无效。');
    const { issues } = data.data;
    const coverage = '检查仅覆盖有限静态规则。源码未执行。';
    if (!issues.length) return `未发现这组静态规则覆盖的问题。\n\n${coverage}`;
    const rows = issues.slice(0, 30).map(describeAuditFinding);
    const more = issues.length > rows.length ? `，下方显示前 ${rows.length} 项` : '';
    return [`发现 ${issues.length} 项规则命中${more}。`, '', '| 行 | 列 | 调用 | 说明 |', '| --- | --- | --- | --- |', ...rows, '', coverage].join('\n');
}

function readInventoryRequest(prompt, explicit, reports = false) {
    const text = currentUserText(prompt);
    if (text.length > 200 || /(?:不要|不用|无需|顺便|并且|同时|然后|并|仅|只在)|[\r\n；;！？?]/u.test(text.replace(/！$/u, ''))) return null;
    const match = text.match(reports ? REPORT_LIST_REQUEST : TABLE_LIST_REQUEST);
    if (!match) return null;
    const source = match[1].trim().replace(/^[「“"`]|[」”"`]$/gu, '').trim();
    if (!reports && !explicit && !/(?:库|数据库|连接)$/u.test(source)) return null;
    if (source && !/^[\p{L}\p{N}_()（）· -]{1,80}$/u.test(source)) return null;
    if (/^(?:本机|本地|我的电脑|当前|指定|任意|所有)/u.test(source)
        || /(?:知识库|资料库|文档库|专题库)$/u.test(source)) return null;
    return { source: /^(?:数据库|数据连接|数据库连接)$/u.test(source) ? '' : source, input: reports ? { limit: 50 } : {} };
}

function inventoryItems(result, reports) {
    const rows = reports ? result?.structuredContent?.files : result?.structuredContent;
    if (!Array.isArray(rows)) throw new Error('工具未返回清单。');
    return rows.slice(0, 50).map(row => {
        const name = reports ? (row.relativePath || row.name) : (row.table_name ?? row.TABLE_NAME ?? row.name);
        const schema = reports ? null : (row.table_schema ?? row.TABLE_SCHEMA);
        if (typeof name !== 'string' || !name.trim()) throw new Error('清单结果缺少名称。');
        return `- ${markdownValue(schema ? schema + '.' + name : name, 300)}`;
    });
}

function buildInventoryAnswer(result, { tool }, reports) {
    const items = inventoryItems(result, reports);
    const title = markdownValue(tool.serverName || (reports ? '报表目录' : '数据库'));
    const noun = reports ? '报表文件' : '数据表或视图';
    if (!items.length) return `${title} 当前没有可列出的${noun}。`;
    return [`${title} 的${noun}${items.length === 50 ? '（最多显示 50 项）' : ''}`, '', ...items].join('\n');
}

function directToolRequest(prompt, selected = []) {
    if (selected.length > 1 || !/(?:绘图工具|画图工具|render_diagram|流程图|流程示意图|Mermaid|PlantUML|Graphviz|SVG|Python|表|文件)/iu.test(prompt)
        || !currentRequestText(prompt)) return null;
    // @ 标签只负责展示。执行目标仍由请求携带的完整标识和服务端目录共同限定。
    if (selected.length === 1) prompt = prompt.replace(/^\s*@[^\s@]+\s+/u, '');
    const diagram = readDiagramRequest(prompt);
    if (diagram) return {
        ...diagram, name: 'render_diagram', label: '离线绘图', prepareInput: prepareDiagramInput, buildAnswer: buildDiagramAnswer,
        missingInput: diagram.tooLarge ? '图形源码超过 64 KiB。请简化源码后重新发送。'
            : '请按顺序给出流程步骤，例如「提交申请 → 审核 → 归档」。有分支时，可以提供 Mermaid、PlantUML 或 Graphviz 源码。'
    };
    const audit = readAuditRequest(prompt);
    if (audit) return {
        ...audit, name: 'run_ast_audit', label: 'Python 静态检查', buildAnswer: buildAuditAnswer,
        missingInput: audit.tooLarge ? 'Python 源码超过 256 KiB。请拆分源码后重新发送。'
            : '请把要检查的源码放进标有 python 的代码块，再重新发送。'
    };
    const reports = readInventoryRequest(prompt, selected.length > 0, true);
    if (reports) return {
        ...reports, name: 'reports.list_files', serverType: 'reports', label: '报表文件清单',
        buildAnswer: (result, context) => buildInventoryAnswer(result, context, true)
    };
    const tables = readInventoryRequest(prompt, selected.length > 0);
    if (!tables) return null;
    return {
        ...tables, name: 'db.list_tables', serverType: 'database', label: '数据库表清单',
        buildAnswer: (result, context) => buildInventoryAnswer(result, context, false)
    };
}

module.exports = { directToolRequest };
