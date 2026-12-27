// public/injected.js
// 这个文件会被直接复制到 dist，不经过 Vite 编译
// 必须是纯 JavaScript，不能用 TypeScript

(function () {
    'use strict';

    let sessions = [];
    let pendingMPD = null;
    let pendingKeys = null;
    let pendingUnsupportedDrm = null;
    let mpdTimer = null;
    let keysTimer = null;
    const MPD_DEBOUNCE_TIME = 300;  // 缩短到 300ms
    const KEYS_DEBOUNCE_TIME = 300; // Keys 也延迟 300ms
    const MAX_WAIT_TIME = 2000;     // 最长等待时间 2 秒

    // Performance API 优化
    let processedUrls = new Map();  // 改成 Map，存储 {url: timestamp}
    const PERFORMANCE_CLEAR_INTERVAL = 60000; // 每 60 秒清理一次 Performance Buffer
    const MAX_PROCESSED_URLS = 500; // 最多记录 500 个已处理 URL
    const URL_DEBOUNCE_TIME = 100; // 显著缩短 URL 去重时间，确保快速切换时也能触发

    // 日志控制
    const DEBUG_MODE = false; // 设置为 false 关闭详细日志
    const log = {
        debug: (...args) => DEBUG_MODE && console.log(...args),
        info: (...args) => console.log(...args),
        warn: (...args) => console.warn(...args),
        error: (...args) => console.error(...args)
    };

    log.info('[DMM Helper - Injected] Script initializing...');

    // --- 工具函数 ---
    const base64ToHex = (str) => {
        try {
            const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
            const raw = atob(base64);
            return Array.from(raw).map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').toLowerCase();
        } catch (e) {
            log.error('[DMM Helper - Injected] base64ToHex error:', e);
            return "";
        }
    };

    const formatRawTo0x = (data) => {
        const buffer = new Uint8Array(data);
        let result = "[\n  ";
        for (let i = 0; i < buffer.length; i++) {
            result += "0x" + buffer[i].toString(16).padStart(2, '0') + ", ";
            if ((i + 1) % 16 === 0) result += "\n  ";
        }
        result += "\n]";
        return result;
    };

    const getTime = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

    // 提取核心路径（用于判断是否为相同视频的 MPD）
    const getCoreUrl = (url) => {
        try {
            const urlObj = new URL(url);
            return urlObj.pathname;
        } catch {
            return url.split('?')[0];
        }
    };

    // 获取当前选中的清晰度（兼容旧站 www.dmm.co.jp 与新站 video.dmm.co.jp）
    const qualityFromText = (text) => {
        if (text === undefined || text === null) return null;
        const s = String(text).trim();
        if (!s) return null;
        if (/4k|2160/i.test(s)) return '4K';
        const m = s.match(/(\d{3,4})\s*p/i) || s.match(/(2160|1440|1080|720|480|360|240)/);
        if (!m) return null;
        return m[1] === '2160' ? '4K' : m[1] + 'p';
    };

    const qualityFromVideoElement = () => {
        const v = document.querySelector('video');
        if (!v || !v.videoHeight) return null;
        const h = v.videoHeight;
        if (h >= 2000) return '4K';
        const standard = [2160, 1440, 1080, 720, 480, 360, 240];
        const nearest = standard.reduce((best, s) => Math.abs(s - h) < Math.abs(best - h) ? s : best, standard[0]);
        return (Math.abs(nearest - h) <= 8 ? nearest : h) + 'p';
    };

    const getVideoQuality = () => {
        try {
            // 1) 旧站：画质菜单展开后的选中项
            const oldActive = document.querySelector('#quality-menu-expanded .submenu[role="menu"] div[role="menuitemradio"][aria-checked="true"] .menuitem-label');
            const q1 = qualityFromText(oldActive && oldActive.textContent);
            if (q1) return q1;

            // 2) 新站：选中态菜单项/按钮（结构未公开，按 aria / data 属性兜底）
            const actives = document.querySelectorAll('[role="menuitemradio"][aria-checked="true"], [role="radio"][aria-checked="true"], [aria-checked="true"], [data-state="checked"], [data-selected="true"]');
            for (const el of actives) {
                const q = qualityFromText(el.textContent) || qualityFromText(el.getAttribute('data-value')) || qualityFromText(el.getAttribute('aria-label'));
                if (q) return q;
            }

            // 3) <select> 选中项（名字里带 quality / 画质 / 解像度）
            for (const sel of document.querySelectorAll('select')) {
                const key = (sel.id + ' ' + sel.name + ' ' + (sel.className || '')).toLowerCase();
                if (!/quality|画質|画质|rate|resolution|解像/.test(key)) continue;
                const opt = sel.options[sel.selectedIndex];
                const q = qualityFromText(opt && opt.text);
                if (q) return q;
            }

            // 4) 兜底：直接读播放器实际分辨率，任何播放器都适用
            const q4 = qualityFromVideoElement();
            if (q4) return q4;
        } catch (e) {
            log.debug('[DMM Helper - Injected] Could not get quality:', e);
        }
        return "Unknown";
    };

    // <video> 元数据异步就绪，抓取瞬间可能读不到分辨率，这里做一次周期性补同步
    function syncLatestQuality() {
        if (!sessions.length) return;
        const q = getVideoQuality();
        if (!q || q === 'Unknown') return;
        if (sessions[0].quality === 'Unknown' && Date.now() - sessions[0].timestamp < 10000) {
            sessions[0].quality = q;
            notifyUpdate();
        }
    }
    setInterval(syncLatestQuality, 2000);

    // --- 尝试配对 pending 的 MPD 和 Keys ---
    function tryMatchPending() {
        if (pendingMPD && pendingKeys) {
            log.info('[DMM Helper - Injected] 🎯 Matching pending MPD and Keys!');

            // 清除所有定时器
            clearTimeout(mpdTimer);
            clearTimeout(keysTimer);

            // 创建完整的 session
            createCompleteSession(pendingMPD, pendingKeys);

            // 清空 pending
            pendingMPD = null;
            pendingKeys = null;

            return true;
        }
        return false;
    }

    // --- 创建完整的 session ---
    function createCompleteSession(mpdData, keysData) {
        log.info('[DMM Helper - Injected] Creating complete session with MPD and Keys');

        sessions.unshift({
            id: sessions.length + 1,
            time: getTime(),
            timestamp: Date.now(), // 记录精确时间戳用于后期匹配
            quality: getVideoQuality(), // 记录当前清晰度
            mpd: mpdData.cleanUrl,
            fullMpd: mpdData.fullUrl,
            keys: keysData.parsedKeys,
            raw0x: keysData.raw0x,
            unsupportedDrm: null
        });
        pendingUnsupportedDrm = null;

        notifyUpdate();
    }

    // --- 核心逻辑：处理 MPD（延迟记录） ---
    function processMPD(url) {
        if (!url || typeof url !== 'string') return;

        if (url.includes('.mpd') || (url.includes('/dash/') && url.includes('manifest'))) {
            const now = Date.now();
            const lastProcessed = processedUrls.get(url);

            // 如果这个 URL 在 5 秒内处理过，跳过（避免 302 重定向重复处理）
            if (lastProcessed && (now - lastProcessed) < URL_DEBOUNCE_TIME) {
                log.debug('[DMM Helper - Injected] URL recently processed, skipping:', url);
                return;
            }

            log.info('[DMM Helper - Injected] 🎯 MPD detected:', url);

            // 更新处理时间戳
            processedUrls.set(url, now);

            // 限制 Map 大小，防止无限增长
            if (processedUrls.size > MAX_PROCESSED_URLS) {
                // 清理超过 10 秒的旧记录
                const entriesToKeep = Array.from(processedUrls.entries())
                    .filter(([_, timestamp]) => (now - timestamp) < 10000);
                processedUrls = new Map(entriesToKeep);
                log.debug('[DMM Helper - Injected] Cleaned up processed URLs cache');
            }

            const cleanUrl = url.split('?')[0];
            const coreUrl = getCoreUrl(url);

            // 1. 优先检查是否有 pending 的 Keys
            if (pendingKeys) {
                log.info('[DMM Helper - Injected] 🎯 MPD matching with pending Keys!');
                createCompleteSession({ cleanUrl, fullUrl: url, coreUrl }, pendingKeys);
                pendingKeys = null;
                if (keysTimer) {
                    clearTimeout(keysTimer);
                    keysTimer = null;
                }
                return;
            }

            // 2. 检查是否有最近的空的 session（只有 keys）正在等待 MPD
            let target = sessions.find(s => s.mpd === null && s.keys.length > 0 && (now - s.timestamp) < 10000);
            if (target) {
                log.info('[DMM Helper - Injected] Filling existing keys-only session with MPD');
                target.mpd = cleanUrl;
                target.fullMpd = url;
                target.timestamp = now; // 更新时间戳
                notifyUpdate();
                return;
            }

            // 3. 检查是否是当前正在抓取的 Session 的重复请求 (比如 302 或 manifest update 等)
            // 只匹配最顶层（最新）的一个，且 coreUrl 相同。如果是以前的质量等级切回来，它不应该是最新的。
            if (sessions.length > 0) {
                const latest = sessions[0];
                if (latest.mpd && getCoreUrl(latest.mpd) === coreUrl) {
                    log.debug('[DMM Helper - Injected] Updating latest session with redundant MPD request');
                    latest.mpd = cleanUrl;
                    latest.fullMpd = url;
                    // 注意：这里由于是同一个会话的更新，不更新 timestamp 以免干扰 key 匹配逻辑
                    notifyUpdate();
                    return;
                }
            }

            // 清除之前的定时器
            if (mpdTimer) {
                clearTimeout(mpdTimer);
                log.debug('[DMM Helper - Injected] Cleared previous MPD timer');
            }

            // 暂存当前 MPD
            pendingMPD = {
                cleanUrl: cleanUrl,
                fullUrl: url,
                coreUrl: coreUrl,
                timestamp: now
            };

            log.debug('[DMM Helper - Injected] MPD pending, checking for keys...');

            // 延迟记录
            mpdTimer = setTimeout(() => {
                if (!pendingMPD) return;

                log.info('[DMM Helper - Injected] ✅ MPD timeout, recording MPD');

                // 再次检查是否有空的 session（防止在等待期间产生）
                let target = sessions.find(s => s.mpd === null && s.keys.length > 0 && (Date.now() - s.timestamp) < 10000);

                if (target) {
                    log.debug('[DMM Helper - Injected] Filling existing keys-only session with MPD (late)');
                    target.mpd = pendingMPD.cleanUrl;
                    target.fullMpd = pendingMPD.fullUrl;
                } else {
                    log.debug('[DMM Helper - Injected] Creating MPD-only session (keys may come later)');
                    const now = Date.now();
                    const unsupportedDrm = (pendingUnsupportedDrm && (now - pendingUnsupportedDrm.timestamp) < 10000)
                        ? pendingUnsupportedDrm.drm
                        : null;
                    pendingUnsupportedDrm = null;
                    sessions.unshift({
                        id: sessions.length + 1,
                        time: getTime(),
                        timestamp: now,
                        quality: getVideoQuality(),
                        mpd: pendingMPD.cleanUrl,
                        fullMpd: pendingMPD.fullUrl,
                        keys: [],
                        raw0x: null,
                        unsupportedDrm: unsupportedDrm
                    });
                }

                pendingMPD = null;
                notifyUpdate();
            }, MPD_DEBOUNCE_TIME);
        }
    }

    // --- 核心逻辑：处理 Key（延迟记录） ---
    // DMM 的 clearkey license 响应里 k 是 RSA-OAEP(SHA-256) 包裹后的 256 字节密文
    // （base64url 342 字符），只有播放器解密后传给 MediaKeySession.update() 的载荷
    // 才是 16 字节明文内容密钥。这里只接受 16 字节（32 个 hex 字符）的明文 JWK，
    // 其余一律丢弃，绝不截断——截断只会得到一个每次播放都变的假 key（花屏）。
    const parsePlainJwkKeys = (json) => {
        if (!json || !Array.isArray(json.keys)) return [];
        const parsed = [];
        for (const kObj of json.keys) {
            const kid = base64ToHex(kObj && kObj.kid);
            const key = base64ToHex(kObj && kObj.k);
            if (kid.length !== 32 || key.length !== 32) {
                log.info('[DMM Helper - Injected] ⚠️ Ignoring non-16-byte key (license response is RSA-wrapped), hex length:', key.length);
                continue;
            }
            parsed.push({ kid: kid, k: key, k32: key });
        }
        return parsed;
    };

    function processKey(data) {
        log.info('[DMM Helper - Injected] 🔑 Processing key data, size:', data.byteLength);

        try {
            const json = JSON.parse(new TextDecoder().decode(data));
            log.debug('[DMM Helper - Injected] Decoded JSON:', json);

            const parsedKeys = parsePlainJwkKeys(json);
            if (parsedKeys.length) {
                log.info('[DMM Helper - Injected] Plaintext keys accepted, count:', parsedKeys.length);

                // 清除之前的定时器
                if (keysTimer) {
                    clearTimeout(keysTimer);
                    log.debug('[DMM Helper - Injected] Cleared previous Keys timer');
                }

                // 暂存当前 Keys
                pendingKeys = {
                    parsedKeys: parsedKeys,
                    raw0x: formatRawTo0x(data),
                    timestamp: Date.now()
                };

                // 尝试立即检查 Performance API 看看 MPD 是否已经在缓存中
                scanPerformance();

                // 尝试立即配对
                if (tryMatchPending()) {
                    return;
                }

                // 延迟记录
                keysTimer = setTimeout(() => {
                    if (!pendingKeys) return;

                    log.info('[DMM Helper - Injected] ✅ Keys timeout, recording Keys');

                    // 检查是否有空的 session（只有 mpd 且是最近的）
                    let target = sessions.find(s => s.keys.length === 0 && s.mpd !== null && (Date.now() - s.timestamp) < 10000);

                    if (target) {
                        log.debug('[DMM Helper - Injected] Filling existing MPD-only session with Keys');
                        target.keys = pendingKeys.parsedKeys;
                        target.raw0x = pendingKeys.raw0x;
                        target.unsupportedDrm = null;
                        target.timestamp = Date.now(); // 更新时间
                        pendingUnsupportedDrm = null;
                    } else {
                        log.debug('[DMM Helper - Injected] Creating Keys-only session (MPD may come later)');
                        sessions.unshift({
                            id: sessions.length + 1,
                            time: getTime(),
                            timestamp: Date.now(),
                            quality: getVideoQuality(),
                            mpd: null,
                            fullMpd: null,
                            keys: pendingKeys.parsedKeys,
                            raw0x: pendingKeys.raw0x,
                            unsupportedDrm: null
                        });
                    }

                    pendingKeys = null;
                    pendingUnsupportedDrm = null;
                    notifyUpdate();
                }, KEYS_DEBOUNCE_TIME);
            } else {
                log.debug('[DMM Helper - Injected] No 16-byte plaintext keys in payload');
            }
        } catch (e) {
            log.debug('[DMM Helper - Injected] Failed to parse key data:', e);
        }
    }

    // --- 通知更新 ---
    function notifyUpdate() {
        const message = {
            type: 'DMM_UPDATE_SESSIONS',
            sessions: JSON.parse(JSON.stringify(sessions))
        };
        log.info('[DMM Helper - Injected] 📤 Posting message with', sessions.length, 'sessions');
        window.postMessage(message, '*');
    }

    // --- 安全阀：清理长时间未配对的 pending 数据 ---
    setInterval(() => {
        const now = Date.now();

        if (pendingMPD && (now - pendingMPD.timestamp) > MAX_WAIT_TIME) {
            log.warn('[DMM Helper - Injected] ⚠️ MPD waited too long, force recording');
            clearTimeout(mpdTimer);
            if (mpdTimer) mpdTimer = null;

            // 强制触发 MPD 记录
            setTimeout(() => {
                if (pendingMPD) {
                    processMPD(pendingMPD.fullUrl);
                }
            }, 0);
        }

        if (pendingKeys && (now - pendingKeys.timestamp) > MAX_WAIT_TIME) {
            log.warn('[DMM Helper - Injected] ⚠️ Keys waited too long, force recording');
            if (keysTimer) {
                clearTimeout(keysTimer);
                keysTimer = null;
            }

            // 强制创建 Keys-only session
            sessions.unshift({
                id: sessions.length + 1,
                time: getTime(),
                timestamp: Date.now(),
                quality: getVideoQuality(),
                mpd: null,
                fullMpd: null,
                keys: pendingKeys.parsedKeys,
                raw0x: pendingKeys.raw0x
            });
            pendingKeys = null;
            notifyUpdate();
        }
    }, 500);

    // --- 伪装原生函数 ---
    // DMM 新版播放器(video.dmm.co.jp)会校验 EME 接口是否为原生实现：
    // 一旦发现 MediaKeySession.prototype.update 被包装（Function.prototype.toString 不再是
    // "function update() { [native code] }"），就会让 license 请求返回 HTTP 400，
    // 前端最终报 "DIG-MLIC-400 / お客様の環境では再生することができませんでした。"。
    // 这里把被包装的函数名称、参数个数和 toString() 结果都伪装成原生，绕开该校验。
    const nativeSources = new Map();
    let toStringPatched = false;
    function disguiseAsNative(fn, name, arity) {
        try { Object.defineProperty(fn, 'name', { value: name, configurable: true }); } catch (e) { }
        try { Object.defineProperty(fn, 'length', { value: arity, configurable: true }); } catch (e) { }
        nativeSources.set(fn, 'function ' + name + '() { [native code] }');
        if (toStringPatched) return;
        toStringPatched = true;
        const originalToString = Function.prototype.toString;
        const patchedToString = new Proxy(originalToString, {
            apply(target, thisArg, args) {
                const fake = nativeSources.get(thisArg);
                return fake !== undefined ? fake : Reflect.apply(target, thisArg, args);
            }
        });
        nativeSources.set(patchedToString, 'function toString() { [native code] }');
        Function.prototype.toString = patchedToString;
    }

    // --- 拦截器 ---
    log.info('[DMM Helper - Injected] Installing interceptors...');

    const isLicenseUrl = (url) => {
        try {
            return /\/license(?:\/|$)/i.test(new URL(String(url), location.href).pathname);
        } catch {
            return /\/license(?:[/?]|$)/i.test(String(url));
        }
    };

    // 检测不支持明文 ClearKey 提取的 DRM 许可请求（如 tv.dmm.com 的 Widevine / PlayReady / FairPlay）
    const detectUnsupportedDrm = (url) => {
        if (!url || typeof url !== 'string') return null;
        let target = url;
        try {
            target = new URL(url, location.href).pathname;
        } catch { }
        if (/\/drm\/widevine(?:[/?]|$)/i.test(target)) return 'Widevine';
        if (/\/drm\/playready(?:[/?]|$)/i.test(target)) return 'PlayReady';
        if (/\/drm\/fairplay(?:[/?]|$)/i.test(target)) return 'FairPlay';
        return null;
    };

    const recordUnsupportedDrm = (url) => {
        const drm = detectUnsupportedDrm(url);
        if (!drm) return;
        const now = Date.now();
        log.info('[DMM Helper - Injected] ⚠️ Unsupported DRM license detected:', drm);

        const latest = sessions.length > 0 ? sessions[0] : null;
        if (latest && latest.mpd !== null && latest.keys.length === 0 && (now - latest.timestamp) < 10000) {
            if (latest.unsupportedDrm !== drm) {
                latest.unsupportedDrm = drm;
                notifyUpdate();
            }
            return;
        }

        pendingUnsupportedDrm = { drm: drm, timestamp: now };
    };

    const processLicenseResponse = (response) => {
        try {
            if (response instanceof ArrayBuffer) {
                processKey(response);
            } else if (ArrayBuffer.isView(response)) {
                processKey(response.buffer.slice(response.byteOffset, response.byteOffset + response.byteLength));
            } else if (response instanceof Blob) {
                response.arrayBuffer().then(processKey).catch((e) => log.debug('[DMM Helper - Injected] license blob read failed:', e));
            } else if (typeof response === 'string') {
                processKey(new TextEncoder().encode(response).buffer);
            } else if (response && typeof response === 'object') {
                processKey(new TextEncoder().encode(JSON.stringify(response)).buffer);
            }
        } catch (e) {
            log.debug('[DMM Helper - Injected] license response parse failed:', e);
        }
    };

    // 拦截 XMLHttpRequest（MPD + license 响应）
    const originalOpen = XMLHttpRequest.prototype.open;
    const patchedOpen = function (method, url) {
        const urlString = String(url);
        processMPD(urlString);
        recordUnsupportedDrm(urlString);
        if (isLicenseUrl(urlString)) {
            this.addEventListener('load', () => {
                if (this.responseType === '' || this.responseType === 'text') {
                    processLicenseResponse(this.responseText);
                } else {
                    processLicenseResponse(this.response);
                }
            }, { once: true });
        }
        return originalOpen.apply(this, arguments);
    };
    disguiseAsNative(patchedOpen, 'open', originalOpen.length);
    XMLHttpRequest.prototype.open = patchedOpen;
    log.info('[DMM Helper - Injected] ✓ XMLHttpRequest interceptor installed');

    // 拦截 Fetch
    const originalFetch = window.fetch;
    const patchedFetch = async function () {
        const url = (typeof arguments[0] === 'string') ? arguments[0] : (arguments[0]?.url || "");
        processMPD(url);
        recordUnsupportedDrm(url);
        const pending = originalFetch.apply(this, arguments);
        // 新版播放器不一定再经由 MediaKeySession.update 下发明文 key，
        // 这里直接从 license 响应里捞 JSON (JWK)，作为不依赖 EME 钩子的第二条采集路径。
        if (isLicenseUrl(url)) {
            try {
                pending.then((resp) => {
                    try {
                        resp.clone().arrayBuffer()
                            .then((buf) => {
                                log.info('[DMM Helper - Injected] 🔑 license response captured, size:', buf.byteLength);
                                processKey(buf);
                            })
                            .catch((e) => log.debug('[DMM Helper - Injected] license body read failed:', e));
                    } catch (e) {
                        log.debug('[DMM Helper - Injected] license clone failed:', e);
                    }
                }).catch(() => { });
            } catch (e) {
                log.debug('[DMM Helper - Injected] license hook failed:', e);
            }
        }
        return pending;
    };
    disguiseAsNative(patchedFetch, 'fetch', originalFetch.length);
    window.fetch = patchedFetch;
    log.info('[DMM Helper - Injected] ✓ Fetch interceptor installed');

    // 拦截 MediaKeySession
    const originalUpdate = MediaKeySession.prototype.update;
    const patchedUpdate = function (data) {
        log.info('[DMM Helper - Injected] 🔑 MediaKeySession.update called');
        processKey(data);
        return originalUpdate.apply(this, arguments);
    };
    disguiseAsNative(patchedUpdate, 'update', originalUpdate.length);
    MediaKeySession.prototype.update = patchedUpdate;
    log.info('[DMM Helper - Injected] ✓ MediaKeySession interceptor installed');

    // --- 定期扫描 Performance API (优化版本) ---
    let lastPerformanceCheck = 0;

    function scanPerformance() {
        const entries = performance.getEntriesByType('resource');
        const newEntries = entries.slice(lastPerformanceCheck);

        // 只处理新的条目
        newEntries.forEach(entry => {
            if (entry.name.includes('.mpd')) {
                processMPD(entry.name);
            }
        });

        lastPerformanceCheck = entries.length;
    }

    setInterval(scanPerformance, 300); // 提高扫描频率到 300ms
    log.info('[DMM Helper - Injected] ✓ Performance monitor started');

    // --- 定期清理 Performance Buffer ---
    setInterval(() => {
        try {
            const resourceCount = performance.getEntriesByType('resource').length;

            if (resourceCount > 200) {
                log.info('[DMM Helper - Injected] Clearing Performance Buffer (', resourceCount, 'entries)');
                performance.clearResourceTimings();
                lastPerformanceCheck = 0;
            }
        } catch (e) {
            log.error('[DMM Helper - Injected] Error clearing Performance Buffer:', e);
        }
    }, PERFORMANCE_CLEAR_INTERVAL);
    log.info('[DMM Helper - Injected] ✓ Performance Buffer auto-clean enabled');

    log.info('[DMM Helper - Injected] ✅ All interceptors installed');
    log.info('[DMM Helper - Injected] Config: MPD debounce=' + MPD_DEBOUNCE_TIME + 'ms, Keys debounce=' + KEYS_DEBOUNCE_TIME + 'ms, Max wait=' + MAX_WAIT_TIME + 'ms');
    log.info('[DMM Helper - Injected] Debug mode:', DEBUG_MODE ? 'ON' : 'OFF');
})();