'use strict';

const { stripVTControlCharacters } = require('node:util');

function sanitize(text) {
    return stripVTControlCharacters(text).replace(/\r/g, '')
        .replace(/(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|https?):\/\/\S+/gi, '[地址已隐藏]')
        .replace(/(?:authorization|password|passwd|secret|api[_-]?key|token|cookie|bearer)\b["']?\s*[:=\s].*/gi, '[凭据已隐藏]')
        .replace(/\/work\/project\//g, '')
        .replace(/[\u0000-\u0008\u000b-\u001f]/g, '');
}

function diagnose(phase, raw, timedOut) {
    const missing = new Set();
    const localImports = new Set();
    for (const match of raw.matchAll(/Cannot find (?:module|package)\s+['"]((?:\.{1,2}\/|(?:file:\/\/)?\/work\/project\/)[^'"\r\n]{1,240})['"]/gi)) {
        if (!match[1].includes('/node_modules/')) localImports.add(sanitize(match[1]));
    }
    for (const match of raw.matchAll(/(?:Cannot find (?:module|package)|No module named|No matching distribution found for|Could not find a version that satisfies the requirement|Unable to resolve dependency)\s+['"]?([@a-z0-9_.=/^~-]{1,160})/gi)) {
        missing.add(match[1]);
    }
    for (const match of raw.matchAll(/https?:\/\/[^\s/]+\/((?:@[\w.-]+\/)?[\w.-]+)\/-\/([\w.-]+)\.tgz/g)) {
        missing.add(match[1] + ' (' + match[2] + ')');
    }
    const text = sanitize(raw);
    let kind = 'runtime', hint = '检查失败位置和调用栈，修复后重跑同一检查。';
    if (timedOut) {
        kind = 'timeout'; hint = '检查超时，请缩小检查范围或排查未退出的进程。';
    } else if (/镜像缺少工具链|module lookup disabled by GOPROXY|no matching package named|offline mode|NU1101|NU1301|Could not resolve all files/i.test(text)) {
        kind = 'dependency'; hint = '请核对项目工具链及离线依赖缓存，补齐镜像后重新检查。';
    } else if (phase === 'database' || /error: out of shared memory|extension "[^"]+" is not available/i.test(text)) {
        kind = 'database'; hint = '请检查开发镜像中的 PostgreSQL、项目所需扩展和数据库资源限制。';
    } else if (phase === 'test' && localImports.size && !/ENOTCACHED/.test(text)) {
        kind = 'local_import'; hint = '检查项目内导入的相对路径、大小写、文件移动与导出，修复后复测。';
    } else if (phase === 'install' || missing.size || /ENOTCACHED/.test(text)) {
        kind = 'dependency'; hint = '核对项目清单和锁文件，在制备机补齐 npm 缓存或 Python wheel 后重新导入镜像。';
    } else if (/SyntaxError|error (?:TS|CS|E)\d+|failed to compile|Parsing error|compilation (?:failure|error)|error\[E\d+\]|: error:/i.test(text)) {
        kind = 'compile'; hint = '读取报错文件对应行，检查语法、类型与导入。';
    } else if (/AssertionError|not ok \d|assert |expect\(|Expected:|Expected values|FAILED |✖ /i.test(text)) {
        kind = 'assertion'; hint = '对照预期与实际行为修改实现，保留原测试和断言。';
    }
    const locations = [...new Set(text.match(/[\p{L}\d_./-]+\.(?:[cm]?[jt]sx?|py|vue|java|go|rs|cs|cpp|c|hpp|h)(?::\d+(?::\d+)?|\(\d+,\d+\))/gu) || [])].slice(0, 6);
    const excerpt = text.split('\n').filter(line => /error|fail|expected|actual|assert|received|not ok|✖|缺少|未执行/i.test(line))
        .slice(0, 10).map(line => line.slice(0, 240)).join('\n').slice(0, 1200);
    return { kind, hint, missing: [...(kind === 'local_import' ? localImports : missing)].slice(0, 20), locations, excerpt };
}

module.exports = { diagnose, sanitize };
