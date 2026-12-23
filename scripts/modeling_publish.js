'use strict';

const { publish } = require('../server/services/modeling-3d-publish');
const { closePgPool } = require('../server/db/pg-connection');

async function run() {
    const [, , command, dir] = process.argv;
    if (!['publish', 'grant'].includes(command) || !dir) throw new Error('请指定操作和清单目录。');
    const result = await publish(dir, command === 'grant');
    console.log(result ? '已发布资产版本，摘要 ' + result.digest : '已更新该版本的账号授权。');
}
run().catch(error => {
    console.error(error.expose ? error.message : '发布失败，请核对数据库、清单、文件格式、账号和版本是否重复。');
    process.exitCode = 1;
}).finally(closePgPool);
