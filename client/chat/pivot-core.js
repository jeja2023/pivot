/* Pivot 前端核心工具命名空间 Pivot Core Utilities
 *
 * 集中收纳跨模块复用的小工具：
 *   - 防抖/节流/帧调度
 *   - 简单的 LRU 缓存
 *   - 文件大小格式化、token 数格式化
 *   - DOM 工具：replaceChildren 安全包装、命名空间事件绑定
 *
 * 设计目标：
 *   - 不替换现有 window.* 全局函数，向前兼容；新代码使用 Pivot.xxx
 *   - 不引入任何依赖，单文件即可在浏览器加载
 *   - 与 safe-html.js 互补（safe-html 负责 HTML 转义，本文件负责行为工具）
 */
(function () {
    const existingPivot = window.Pivot || {};

    function throttle(fn, wait) {
        let lastCall = 0;
        let timer = null;
        let lastArgs = null;
        const invoke = (args) => {
            lastCall = Date.now();
            fn.apply(null, args);
        };
        const wrapped = function (...args) {
            const now = Date.now();
            const remaining = wait - (now - lastCall);
            lastArgs = args;
            if (remaining <= 0) {
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                invoke(args);
            } else if (!timer) {
                timer = setTimeout(() => {
                    timer = null;
                    invoke(lastArgs);
                }, remaining);
            }
        };
        wrapped.cancel = () => {
            if (timer) clearTimeout(timer);
            timer = null;
            lastArgs = null;
        };
        wrapped.flush = () => {
            if (!timer || !lastArgs) return;
            clearTimeout(timer);
            timer = null;
            invoke(lastArgs);
        };
        return wrapped;
    }

    function debounce(fn, wait) {
        let timer = null;
        const wrapped = function (...args) {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                fn.apply(null, args);
            }, wait);
        };
        wrapped.cancel = () => {
            if (timer) clearTimeout(timer);
            timer = null;
        };
        return wrapped;
    }

    // 通过 requestAnimationFrame 合并多次调用，适合长流式渲染
    function rafThrottle(fn) {
        let scheduled = false;
        let lastArgs = null;
        const wrapped = function (...args) {
            lastArgs = args;
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(() => {
                scheduled = false;
                fn.apply(null, lastArgs);
            });
        };
        return wrapped;
    }

    function formatBytes(value) {
        const num = Number(value);
        if (!Number.isFinite(num) || num <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let v = num;
        let i = 0;
        while (v >= 1024 && i < units.length - 1) {
            v /= 1024;
            i += 1;
        }
        return `${v.toFixed(v >= 100 || i === 0 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
    }

    function formatNumber(value) {
        const num = Number(value);
        if (!Number.isFinite(num)) return '-';
        return num.toLocaleString('zh-CN');
    }

    // 简单 LRU 缓存：用于会话标题渲染、知识库片段等热路径
    function createLruCache(max = 128) {
        const cap = Math.max(1, Number.parseInt(max, 10) || 128);
        const map = new Map();
        return {
            get size() { return map.size; },
            has(key) { return map.has(key); },
            get(key) {
                if (!map.has(key)) return undefined;
                const value = map.get(key);
                map.delete(key);
                map.set(key, value);
                return value;
            },
            set(key, value) {
                if (map.has(key)) map.delete(key);
                map.set(key, value);
                if (map.size > cap) {
                    const oldestKey = map.keys().next().value;
                    if (oldestKey !== undefined) map.delete(oldestKey);
                }
            },
            delete(key) { return map.delete(key); },
            clear() { map.clear(); }
        };
    }

    // 安全的 replaceChildren：避免使用 innerHTML=''，更适合频繁刷新的容器
    function clearChildren(node) {
        if (!node) return;
        while (node.firstChild) node.removeChild(node.firstChild);
    }

    // 命名空间事件绑定：自动 cleanup，避免重复绑定
    function on(target, event, handler, options) {
        if (!target || typeof target.addEventListener !== 'function') return () => {};
        target.addEventListener(event, handler, options);
        return () => target.removeEventListener(event, handler, options);
    }

    const scriptLoadPromises = existingPivot._scriptLoadPromises || new Map();
    const styleLoadPromises = existingPivot._styleLoadPromises || new Map();
    const modules = existingPivot.modules || Object.create(null);
    const legacy = existingPivot.legacy || Object.create(null);
    const SCRIPT_LOAD_TIMEOUT_MS = 15000;

    function registerModule(name, api = {}) {
        const key = String(name || '').trim();
        if (!key) throw new Error('Pivot.registerModule 必须指定模块名称');
        modules[key] = api;
        return api;
    }

    function getModule(name) {
        return modules[String(name || '').trim()] || null;
    }

    function exposeModule(name, api = {}, aliases = []) {
        const current = getModule(name) || {};
        const moduleApi = registerModule(name, { ...current, ...api });
        const legacyAliases = Array.isArray(aliases) ? aliases : Object.entries(aliases || {}).map(([globalName, exportName]) => ({
            globalName,
            exportName
        }));
        legacyAliases.forEach(alias => {
            const globalName = typeof alias === 'string' ? alias : alias.globalName;
            const exportName = typeof alias === 'string' ? alias : (alias.exportName || alias.globalName);
            if (!globalName || !exportName || moduleApi[exportName] === undefined) return;
            // Old classic scripts consume these names through the single
            // compatibility namespace. Do not recreate free window globals:
            // every new API must be reachable through Pivot.modules instead.
            legacy[globalName] = moduleApi[exportName];
        });
        return moduleApi;
    }

    function moduleApi(name, fallback = {}) {
        return getModule(name) || fallback;
    }

    function versionedAssetUrl(src) {
        const text = String(src || '').trim();
        if (!text) return '';
        if (/^(?:https?:)?\/\//i.test(text) || text.startsWith('data:') || text.startsWith('blob:')) return text;
        const appVersionTag = document.documentElement?.dataset?.appVersion || window.APP_VERSION_TAG || '';
        if (!appVersionTag || appVersionTag === '__APP_VERSION__' || /[?&]v=/.test(text)) return text;
        const separator = text.includes('?') ? '&' : '?';
        return `${text}${separator}v=${encodeURIComponent(appVersionTag)}`;
    }

    function scriptMatches(existingSrc, rawSrc, nextSrc) {
        if (!existingSrc) return false;
        return existingSrc === rawSrc
            || existingSrc === nextSrc
            || existingSrc.endsWith(rawSrc)
            || existingSrc.includes(`${rawSrc}?`);
    }

    function loadScriptOnce(src) {
        const rawSrc = String(src || '').trim();
        if (!rawSrc) return Promise.resolve();
        const nextSrc = versionedAssetUrl(rawSrc);
        const key = nextSrc;
        if (scriptLoadPromises.has(key)) return scriptLoadPromises.get(key);
        const existing = Array.from(document.scripts).find(script => {
            const current = script.getAttribute('src') || '';
            return scriptMatches(current, rawSrc, nextSrc);
        });
        if (existing && existing.dataset.loaded !== 'false') return Promise.resolve();
        const promise = new Promise((resolve, reject) => {
            const script = existing || document.createElement('script');
            script.async = false;
            script.dataset.loaded = 'false';
            let timer = null;
            script.onload = () => {
                if (timer) clearTimeout(timer);
                script.dataset.loaded = 'true';
                resolve();
            };
            script.onerror = () => {
                if (timer) clearTimeout(timer);
                scriptLoadPromises.delete(key);
                script.remove();
                reject(new Error(`加载脚本失败: ${rawSrc}`));
            };
            timer = setTimeout(() => {
                scriptLoadPromises.delete(key);
                if (script.dataset.loaded === 'false') script.remove();
                reject(new Error(`加载脚本超时（已等待 ${SCRIPT_LOAD_TIMEOUT_MS} 毫秒）: ${rawSrc}`));
            }, SCRIPT_LOAD_TIMEOUT_MS);
            if (!existing) {
                script.src = nextSrc;
                document.head.appendChild(script);
            }
        });
        scriptLoadPromises.set(key, promise);
        return promise;
    }

    async function loadScripts(scripts = []) {
        if (!Array.isArray(scripts) || !scripts.length) return;
        await Promise.all(scripts.map(src => loadScriptOnce(src)));
    }

    function loadStyleOnce(href) {
        const rawHref = String(href || '').trim();
        if (!rawHref) return Promise.resolve();
        const nextHref = versionedAssetUrl(rawHref);
        if (styleLoadPromises.has(nextHref)) return styleLoadPromises.get(nextHref);
        const existing = Array.from(document.querySelectorAll('link[rel="stylesheet"]')).find(link => scriptMatches(link.getAttribute('href') || '', rawHref, nextHref));
        if (existing?.dataset.loaded !== 'false') return Promise.resolve();
        const promise = new Promise((resolve, reject) => {
            const link = existing || document.createElement('link');
            link.rel = 'stylesheet';
            link.dataset.loaded = 'false';
            const timer = setTimeout(() => {
                styleLoadPromises.delete(nextHref);
                if (link.dataset.loaded === 'false') link.remove();
                reject(new Error(`加载样式超时（已等待 ${SCRIPT_LOAD_TIMEOUT_MS} 毫秒）: ${rawHref}`));
            }, SCRIPT_LOAD_TIMEOUT_MS);
            link.onload = () => {
                clearTimeout(timer);
                link.dataset.loaded = 'true';
                resolve();
            };
            link.onerror = () => {
                clearTimeout(timer);
                styleLoadPromises.delete(nextHref);
                reject(new Error(`加载样式失败: ${rawHref}`));
            };
            if (!existing) {
                link.href = nextHref;
                document.head.appendChild(link);
            }
        });
        styleLoadPromises.set(nextHref, promise);
        return promise;
    }

    // 流式渲染节流策略：根据已积累内容长度自适应间隔
    // 思路：内容越长，每帧 marked.parse 越贵，应该降低刷新频率
    function chooseStreamInterval(contentLength) {
        const len = Number(contentLength) || 0;
        if (len < 600) return 80;
        if (len < 2000) return 140;
        if (len < 6000) return 220;
        return 320;
    }

    const messageContainerObservers = new WeakMap();

    // 多个聊天增强模块共享单个 MutationObserver 并按动画帧合批，避免流式输出逐 Token 多次重排。
    function observeMessageContainer(container, callback) {
        if (!container || typeof callback !== 'function' || typeof window.MutationObserver !== 'function') {
            return () => {};
        }
        let entry = messageContainerObservers.get(container);
        if (!entry) {
            const listeners = new Set();
            const flush = rafThrottle(() => {
                listeners.forEach(listener => {
                    try { listener(); } catch (_) {}
                });
            });
            const observer = new window.MutationObserver(flush);
            observer.observe(container, { childList: true, subtree: true });
            entry = { observer, listeners };
            messageContainerObservers.set(container, entry);
        }
        entry.listeners.add(callback);
        return () => {
            entry.listeners.delete(callback);
            if (entry.listeners.size === 0) {
                entry.observer.disconnect();
                messageContainerObservers.delete(container);
            }
        };
    }

    existingPivot.throttle = throttle;
    existingPivot.debounce = debounce;
    existingPivot.rafThrottle = rafThrottle;
    existingPivot.formatBytes = formatBytes;
    existingPivot.formatNumber = formatNumber;
    existingPivot.createLruCache = createLruCache;
    existingPivot.clearChildren = clearChildren;
    existingPivot.on = on;
    existingPivot.versionedAssetUrl = versionedAssetUrl;
    existingPivot.loadScriptOnce = loadScriptOnce;
    existingPivot.loadScripts = loadScripts;
    existingPivot.loadStyleOnce = loadStyleOnce;
    existingPivot.modules = modules;
    existingPivot.legacy = legacy;
    existingPivot.registerModule = registerModule;
    existingPivot.getModule = getModule;
    existingPivot.exposeModule = exposeModule;
    existingPivot.moduleApi = moduleApi;
    existingPivot._scriptLoadPromises = scriptLoadPromises;
    existingPivot._styleLoadPromises = styleLoadPromises;
    existingPivot.chooseStreamInterval = chooseStreamInterval;
    existingPivot.observeMessageContainer = observeMessageContainer;
    existingPivot.html = existingPivot.legacy.PivotSafeHtml || existingPivot.html || null;
    window.Pivot = existingPivot;
})();
