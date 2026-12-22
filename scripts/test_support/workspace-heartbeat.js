'use strict';

// 断网容器和浏览器可能超过设备在线窗口。测试客户端在等待结果和验收期间也要续签，不能延长服务端在线时限。
function maintainDevice(heartbeat) {
    let pending, failure, stopped = false;
    function tick() {
        if (!stopped && !pending && !failure) {
            pending = heartbeat().catch(error => { failure = error; }).finally(() => { pending = null; });
        }
    }
    const timer = setInterval(tick, 15000);
    function check() {
        if (failure) throw failure;
    }
    async function refresh() {
        if (!pending) tick();
        await pending;
        check();
    }
    async function stop() {
        stopped = true;
        clearInterval(timer);
        await pending;
    }
    return { refresh, check, stop };
}

module.exports = { maintainDevice };
