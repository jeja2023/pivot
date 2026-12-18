'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

// 特殊许可只对已审核的包名、版本和上游许可三者同时匹配时生效。
const reviewed = new Map([
    ['gsap', { version: '3.15.1', license: "Standard 'no charge' license: https://gsap.com/standard-license." }],
    ['p5', { version: '1.11.13', license: 'LGPL-2.1' }]
]);

function reviewedLicense(pkg) {
    const entry = reviewed.get(pkg.name);
    return Boolean(entry && entry.version === pkg.version && entry.license === pkg.license);
}

function highchartsInput(args) {
    const directories = args.filter(arg => arg.startsWith('--highcharts-dir='));
    const offline = args.includes('--highcharts-offline');
    if (args.length !== directories.length + Number(offline) || directories.length > 1 || (offline && !directories.length)) {
        throw new Error('请使用 --highcharts-dir=已授权的本地包目录，仅在授权涵盖内部离线分发时附加 --highcharts-offline。');
    }
    if (!directories.length) return null;
    const dir = directories[0].slice('--highcharts-dir='.length);
    if (!dir || !path.isAbsolute(dir)) throw new Error('请指定已授权 Highcharts 包的绝对目录。');
    function local(name, limit) {
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw new Error('Highcharts 文件无效：' + name);
        return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    }
    const pkg = JSON.parse(local('package.json', 256 * 1024));
    if (pkg.name !== 'highcharts' || !/^\d+\.\d+\.\d+$/.test(pkg.version)) {
        throw new Error('请选择含正式版 highcharts 包信息的目录。');
    }
    const code = local('highcharts.js', 8 * 1024 * 1024);
    const header = code.slice(0, 2048);
    if (!header.includes('Highcharts JS v' + pkg.version + ' ') && !header.includes('Highcharts JS v' + pkg.version + '\n')) {
        throw new Error('Highcharts 主库文件与声明版本不一致。');
    }
    new vm.Script(code, { filename: 'highcharts.js' });
    const sha256 = crypto.createHash('sha256').update(code).digest('hex');
    return { code, metadata: { version: pkg.version, sha256, mode: offline ? 'internal' : 'preview' } };
}

function checkHighcharts(manifest) {
    const entry = manifest.highcharts;
    const files = Object.keys(manifest.files).filter(file => file.startsWith('highcharts/'));
    if (!entry && !files.length) return;
    if (!entry || !/^\d+\.\d+\.\d+$/.test(entry.version) || !['preview', 'internal'].includes(entry.mode)
        || !/^[a-f0-9]{64}$/.test(entry.sha256) || files.length !== 1
        || manifest.files['highcharts/highcharts.js'] !== entry.sha256) {
        throw new Error('可选 Highcharts 的文件、版本或授权范围登记不一致，请重新构建。');
    }
}

module.exports = { reviewedLicense, highchartsInput, checkHighcharts };
