'use strict';

const { normalizeArch } = require('./after-pack');
const { verifyPackagedDesktopSqlite } = require('./desktop_sqlite_binding');

module.exports = async function afterWindowsSign(context) {
    if (context.electronPlatformName !== 'win32') throw new Error('Windows 签名后校验需要 Windows 制品。');
    verifyPackagedDesktopSqlite(context, 'win32', normalizeArch(context.arch));
};
