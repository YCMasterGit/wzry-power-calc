/*
 * 王者荣耀战力计算器 Service Worker
 * 策略：页面导航 network-first（保证热更新及时），静态资源 cache-first（离线可用）
 * 在线部署（GitHub Pages / OSS）生效；file:// 下页面不会注册本文件，无需处理。
 */
const SW_CACHE_VERSION = 'wzry-pwa-v6.1-v1';
const NAV_CACHE_KEY = './index.html';
const PRECACHE_URLS = [
    './index.html',
    './manifest.json',
    './icon-192.png',
    './icon-512.png'
];

// 逐个预缓存：任一资源失败都不阻断 SW 安装，避免托管环境未配置目录索引时整体失效
self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(SW_CACHE_VERSION)
            .then(cache => Promise.all(
                PRECACHE_URLS.map(url =>
                    cache.add(url).catch(() => null)
                )
            ))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys.filter(key => key !== SW_CACHE_VERSION)
                    .map(key => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', event => {
    const req = event.request;
    if (req.method !== 'GET') return;

    // 页面导航：网络优先，失败回退缓存（离线打开）
    if (req.mode === 'navigate') {
        event.respondWith(
            fetch(req)
                .then(res => {
                    const copy = res.clone();
                    caches.open(SW_CACHE_VERSION).then(cache => cache.put(NAV_CACHE_KEY, copy));
                    return res;
                })
                .catch(() => caches.match(NAV_CACHE_KEY)
                    .then(cached => cached || caches.match('./'))
                    .then(cached => cached || caches.match(req)))
        );
        return;
    }

    // 静态资源：缓存优先，未命中再走网络并写入缓存
    event.respondWith(
        caches.match(req).then(cached => {
            if (cached) return cached;
            return fetch(req).then(res => {
                if (res && res.status === 200) {
                    const copy = res.clone();
                    caches.open(SW_CACHE_VERSION).then(cache => cache.put(req, copy));
                }
                return res;
            }).catch(() => cached);
        })
    );
});
