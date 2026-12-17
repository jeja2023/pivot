(function () {
    'use strict';
    let connection;
    let writes = Promise.resolve();
    function open() {
        if (connection) return connection;
        connection = new Promise((resolve, reject) => {
            let settled = false;
            const fail = () => {
                if (settled) return;
                settled = true; clearTimeout(timer);
                reject(new Error('本地草稿暂时不可用，请关闭其他旧页面后重试，或手动保存并导出备份。'));
            };
            const timer = setTimeout(fail, 10000);
            let request;
            try { request = window.indexedDB.open('pivot-mindmap-drafts', 1); }
            catch (_) { fail(); return; }
            request.onupgradeneeded = () => request.result.createObjectStore('drafts', { keyPath: 'key' });
            request.onsuccess = () => {
                if (settled) { request.result.close(); return; }
                settled = true; clearTimeout(timer);
                request.result.onversionchange = () => { request.result.close(); connection = null; };
                resolve(request.result);
            };
            request.onerror = fail;
            request.onblocked = fail;
        }).catch(error => { connection = null; throw error; });
        return connection;
    }
    function key(userId, id) { return `${location.origin}:${userId}:${id}`; }
    const expired = record => Date.now() - record.savedAt > 7 * 86400000;
    // 每个页面独立分配标识，避免浏览器复制标签页时同时复制会话存储中的标识。
    let session;
    function sessionKey(userId, id) {
        session ||= Array.from(window.crypto.getRandomValues(new Uint32Array(4))).join('-');
        return `${key(userId, id)}:${session}:`;
    }
    async function action(mode, run) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction('drafts', mode); const result = run(transaction.objectStore('drafts'));
            transaction.oncomplete = () => resolve(result?.result);
            const failure = () => reject(new Error('本地草稿操作中断，当前页面内容仍保留，请手动保存或导出备份。'));
            transaction.onerror = failure;
            transaction.onabort = failure;
        });
    }
    function queue(run) {
        writes = writes.catch(() => {}).then(run);
        return writes;
    }
    function write(userId, id, document, versionId) {
        if (!userId || !id) return Promise.resolve();
        const snapshot = JSON.parse(JSON.stringify(document));
        const prefix = sessionKey(userId, id);
        return queue(() => action('readwrite', store => {
            const request = store.getAll();
            request.onsuccess = () => {
                const others = [];
                for (const record of request.result) {
                    if (record.userId !== String(userId)) continue;
                    if (expired(record) || record.key.startsWith(prefix)) store.delete(record.key);
                    else others.push(record);
                }
                others.sort((a, b) => b.savedAt - a.savedAt);
                for (const record of others.slice(19)) store.delete(record.key);
                store.put({ key: prefix + versionId, userId: String(userId), document: snapshot, versionId, savedAt: Date.now() });
            };
        }));
    }
    async function candidates(userId, id) {
        await writes.catch(() => {});
        const prefix = key(userId, id);
        const records = await action('readonly', store => store.getAll());
        return records.filter(record => (record.key === prefix || record.key.startsWith(prefix + ':')) && !expired(record))
            .sort((a, b) => b.savedAt - a.savedAt);
    }
    async function read(userId, id) {
        const records = await action('readonly', store => store.getAll());
        const prefix = sessionKey(userId, id);
        return records.find(record => record.key.startsWith(prefix) && !expired(record)) ||
            records.find(record => record.key === key(userId, id) && !expired(record));
    }
    function remove(userId, id) {
        const prefix = sessionKey(userId, id);
        return queue(() => action('readwrite', store => {
            const request = store.openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                if (cursor.key.startsWith(prefix)) cursor.delete();
                cursor.continue();
            };
        }));
    }
    function discard(record) {
        return queue(() => action('readwrite', store => {
            const request = store.get(record.key);
            request.onsuccess = () => {
                if (request.result?.savedAt === record.savedAt && JSON.stringify(request.result.document) === JSON.stringify(record.document)) store.delete(record.key);
            };
        }));
    }
    async function clear(userId) {
        await writes.catch(() => {});
        await action('readwrite', store => {
            const request = store.openCursor();
            request.onsuccess = () => { const cursor = request.result; if (!cursor) return; if (cursor.value.userId === String(userId) || Date.now() - cursor.value.savedAt > 7 * 86400000) cursor.delete(); cursor.continue(); };
        });
    }
    window.Pivot.exposeModule('mindmaps.drafts', { write, read, candidates, discard, remove, clear });
})();
