// Kairos PWA service worker
// 目的：只提供「可安装性」（Chrome WebAPK），不缓存任何内容。
// 之前这个站专门关掉了 HTML/JS 缓存，避免手机上吃到旧版本；这里保持同样的原则。
// 所有请求都交回网络，SW 不做 respondWith。

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// 存在 fetch handler 即可被 Chrome 认作可安装 PWA；不拦截、不缓存。
self.addEventListener('fetch', () => {});
