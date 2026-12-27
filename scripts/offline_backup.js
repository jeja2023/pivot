const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { spawn } = require('child_process');
const { backupPaths, createBackupBundle, verifyBackupBundle, unpackBackupBundle } = require('../server/services/offline-backup-bundle');

async function main(args = process.argv.slice(2)) {
    if (args[0] === '--plan') return console.log(JSON.stringify(backupPaths(), null, 2));
    const keyIndex = args.indexOf('--key-file');
    const keyFile = keyIndex < 0 ? undefined : args[keyIndex + 1];
    if (keyIndex >= 0 && (!keyFile || !path.isAbsolute(keyFile))) throw new Error('请用 --key-file 指定独立密钥文件的绝对路径。');
    if (args.some(value => value.startsWith('--key-file='))) throw new Error('请用空格分隔 --key-file 和路径。');
    if (args[0] === '--verify' && args[1]) {
        const manifest = await verifyBackupBundle(path.resolve(args[1]), { keyFile });
        console.log(`备份校验通过，共 ${manifest.files.length} 个文件。`);
        if (manifest.version === 1) console.log('该旧版备份不包含文档处理、数据分析和 Agent 独立存储，请另行核对。');
        else {
            const absent = Object.entries(manifest.sources).filter(([, state]) => state === 'absent').map(([name]) => name);
            if (absent.length) console.log(`备份时不存在的可选目录：${absent.join('、')}。`);
        }
        return;
    }
    const outputIndex = args.indexOf('--output');
    if (outputIndex < 0 || !args[outputIndex + 1]) throw new Error('请使用 --output 指定全新的备份目录，或使用 --plan / --verify。');
    if (args[0] === '--unpack') {
        if (!args[1] || !keyFile) throw new Error('请指定加密备份目录和独立密钥文件。');
        await unpackBackupBundle(path.resolve(args[1]), { output: args[outputIndex + 1], keyFile });
        console.log('备份已解包至新目录并校验通过，请在隔离环境核对恢复结果，妥善保护解包目录。');
        return;
    }
    if (!process.env.DATABASE_URL) throw new Error('未配置 PostgreSQL 连接。');
    const manifest = await createBackupBundle({ keyFile, output: args[outputIndex + 1], maintenanceConfirmed: args.includes('--maintenance-confirmed'), dumpDatabase: destination => new Promise((resolve, reject) => {
        // 连接串只经子进程环境传递，不放入命令行、日志或清单。
        const child = spawn('pg_dump', ['--no-password', '--format=custom', '--file', destination], { env: require('../server/services/postgres-command-env').postgresCommandEnv(process.env.DATABASE_URL), stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
        child.once('error', () => reject(new Error('无法启动 pg_dump，请检查 PostgreSQL 客户端。')));
        child.once('exit', code => code === 0 ? resolve() : reject(new Error('PostgreSQL 备份失败，请检查连接与权限。')));
    }) });
    console.log(keyFile ? '数据库和受控数据目录已加密备份并校验通过。' : '已生成未加密的兼容备份，请使用受保护介质保管。');
    const absent = Object.entries(manifest.sources).filter(([, state]) => state === 'absent').map(([name]) => name);
    if (absent.length) console.log(`备份时不存在的可选目录：${absent.join('、')}，请确认这些功能没有需要恢复的数据。`);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { main };
