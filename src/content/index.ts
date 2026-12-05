// src/content/index.ts

import type { MessageData } from '../types';

console.log('[DMM Helper - Content] Content script started');
console.log('[DMM Helper - Content] Page URL:', window.location.href);

// 页面上下文脚本由 manifest 以 document_start + MAIN world 直接注入。
// 这里仅负责接收页面消息并转发给 background。

// 监听来自页面的消息
window.addEventListener('message', (event) => {
  // 只处理来自同源的消息
  if (event.source !== window) return;

  const data = event.data as MessageData;

  if (data.type === 'DMM_UPDATE_SESSIONS') {
    console.log('[DMM Helper - Content] 📨 Received sessions update:', data.sessions.length, 'sessions');
    console.log('[DMM Helper - Content] Sessions data:', data.sessions);

    // 转发到 background
    chrome.runtime.sendMessage(data)
      .then(() => {
        console.log('[DMM Helper - Content] ✅ Message sent to background successfully');
      })
      .catch(err => {
        console.error('[DMM Helper - Content] ❌ Failed to send message to background:', err);
      });
  }
});

console.log('[DMM Helper - Content] Message listener registered');
console.log('[DMM Helper - Content] Waiting for video player...');
