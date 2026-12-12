/* global IDBKeyRange */
// 待发内容按页签、账号和会话隔离。结构化克隆可保留尚未上传的 File，不保存连接器和授权确认结果。
(() => {
    'use strict';
    const { legacy } = window.Pivot;
    const lifetime = 24 * 60 * 60 * 1000;
    let connection;

    function tabId() {
        const key = 'pivot_chat_send_tab';
        let id = sessionStorage.getItem(key);
        if (!id) {
            id = window.crypto.randomUUID?.() || Array.from(window.crypto.getRandomValues(new Uint32Array(4))).join('-');
            sessionStorage.setItem(key, id);
        }
        return id;
    }

    function open() {
        if (!connection) connection = new Promise((resolve, reject) => {
            const request = window.indexedDB.open('pivot-chat-pending', 1);
            request.onupgradeneeded = () => {
                const store = request.result.createObjectStore('sends', { keyPath: ['tab', 'ownerId', 'sessionId', 'requestId'] });
                store.createIndex('expires', 'expires');
            };
            request.onerror = request.onblocked = () => reject(new Error('无法打开待发消息存储。'));
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => { db.close(); connection = null; };
                const expired = db.transaction('sends', 'readwrite').objectStore('sends').index('expires')
                    .openKeyCursor(IDBKeyRange.upperBound(Date.now()));
                expired.onsuccess = () => {
                    const cursor = expired.result;
                    if (!cursor) return;
                    expired.source.objectStore.delete(cursor.primaryKey);
                    cursor.continue();
                };
                resolve(db);
            };
        }).catch(error => { connection = null; throw error; });
        return connection;
    }

    async function access(mode, run) {
        const db = await open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('sends', mode);
            const request = run(tx.objectStore('sends'));
            tx.oncomplete = () => resolve(request.result);
            tx.onabort = () => reject(tx.error);
        });
    }

    async function save(snapshot, queued, consent = null) {
        const { ownerId, sessionId, requestId } = snapshot;
        if (!requestId || !sessionId || ownerId !== String(legacy.currentUser?.id)) return false;
        try {
            const tab = tabId();
            await access('readwrite', store => store.put({ tab, ownerId, sessionId, requestId, snapshot,
                queued, consent, expires: Date.now() + lifetime }));
            return true;
        } catch (_) {
            legacy.showToast?.('无法在本机暂存待发消息，请检查浏览器存储空间。', 'warning');
            return false;
        }
    }

    async function read(ownerId, sessionId) {
        try {
            const prefix = [tabId(), ownerId, sessionId];
            const rows = await access('readonly', store => store.getAll(IDBKeyRange.bound(prefix, [...prefix, []])));
            return rows.filter(row => row.expires > Date.now() && row.snapshot.ownerId === ownerId && row.snapshot.sessionId === sessionId)
                .sort((a, b) => a.snapshot.createdAt - b.snapshot.createdAt);
        } catch (_) { return []; }
    }

    async function remove({ ownerId, sessionId, requestId }) {
        try {
            const key = [tabId(), ownerId];
            if (sessionId) key.push(sessionId);
            if (requestId) key.push(requestId);
            await access('readwrite', store => store.delete(requestId ? key : IDBKeyRange.bound(key, [...key, []])));
        } catch (_) { /* 下次恢复前仍会核对服务端回合。 */ }
    }

    window.Pivot.exposeModule('chat.sendRecovery', { save, read, remove });
})();
