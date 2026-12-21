// page-main.js(ページ側)から受け取った動画情報を background に中継する
window.addEventListener("message", (e) => {
  if (e.source !== window || e.origin !== location.origin || e.data?.__hlsGrabber !== "media") return;
  // 拡張機能を再読み込みすると、開いたままのタブのこのスクリプトは切り離され、
  // sendMessage が同期的に "Extension context invalidated" を投げる。その場合は黙って無視する
  try {
    chrome.runtime.sendMessage({ target: "background", type: "media-info", info: e.data.info }).catch(() => {});
  } catch {}
});
