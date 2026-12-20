'use strict';

// 服务端、桌面与隔离镜像共用同一协议。参数只描述测试目标，不能指定程序、选项或环境。
const INSTALL_COMMANDS = Object.freeze(['npm_ci', 'npm_install', 'pip_requirements']);
const TOOLCHAIN_TESTS = Object.freeze(['maven_test', 'gradle_test', 'go_test', 'cargo_test', 'dotnet_test', 'cmake_test']);
const TEST_COMMANDS = Object.freeze([...TOOLCHAIN_TESTS, 'npm_test', 'npm_run', 'node_test', 'python_pytest', 'playwright_test']);
const CHECK_SCRIPTS = Object.freeze(['check', 'lint', 'typecheck', 'build', 'verify', 'test:unit', 'test:integration', 'test:e2e']);

function testFile(value, command) {
    if (typeof value !== 'string' || value.length > 240 || !/^[\p{L}\p{N}_./ -]+$/u.test(value)
        || value.split('/').some(part => !part || /^[. -]/.test(part) || /[. ]$/.test(part))) return false;
    if (command === 'python_pytest') return value.endsWith('.py');
    if (command === 'playwright_test') return /\.(?:spec|test)\.[cm]?[jt]s$/.test(value);
    return /\.[cm]?js$/.test(value);
}

function normalizeCheckCommand(action, { command, args = [], postgres = false } = {}) {
    const install = action === 'workspace.install';
    const commands = install ? INSTALL_COMMANDS : TEST_COMMANDS;
    const valid = (install || action === 'workspace.test') && commands.includes(command)
        && typeof postgres === 'boolean' && Array.isArray(args) && args.length <= 12
        && (install ? !postgres && !args.length
            : command === 'npm_run' ? args.length === 1 && CHECK_SCRIPTS.includes(args[0])
                : command === 'npm_test' || TOOLCHAIN_TESTS.includes(command) ? !args.length : Array.from(args).every(file => testFile(file, command)));
    if (!valid) {
        throw Object.assign(new Error('请使用登记的离线命令、检查脚本或项目内测试文件，不允许附加命令行选项。'), {
            code: install ? 'LOCAL_WORKSPACE_INSTALL_COMMAND_DENIED' : 'LOCAL_WORKSPACE_TEST_COMMAND_DENIED',
            status: 403, statusCode: 403, expose: true
        });
    }
    return install ? { command } : { command, args: [...args], postgres };
}

module.exports = { TOOLCHAIN_TESTS, CHECK_SCRIPTS, INSTALL_COMMANDS, TEST_COMMANDS, normalizeCheckCommand };
