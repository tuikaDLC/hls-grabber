// 有名サービスの判定(ページの URL から)。アイコンはブラウザが持っているそのサイトのファビコンを使う。
// special: ページのデータから画質一覧・投稿者・本文を読む専用対応あり(page-main.js)
export const SERVICES = [
  { id: "instagram", name: "Instagram", hosts: ["instagram.com"], special: true },
  { id: "facebook", name: "Facebook", hosts: ["facebook.com", "fb.watch"], special: true },
  { id: "threads", name: "Threads", hosts: ["threads.net", "threads.com"], special: true },
  { id: "x", name: "X", hosts: ["x.com", "twitter.com"], special: true },
  { id: "tiktok", name: "TikTok", hosts: ["tiktok.com"], special: true },
  { id: "bilibili", name: "bilibili", hosts: ["bilibili.com"], special: true },
  { id: "reddit", name: "Reddit", hosts: ["reddit.com", "redd.it"] },
  { id: "bluesky", name: "Bluesky", hosts: ["bsky.app"] },
  { id: "vimeo", name: "Vimeo", hosts: ["vimeo.com"] },
  { id: "twitch", name: "Twitch", hosts: ["twitch.tv"] },
  { id: "kick", name: "Kick", hosts: ["kick.com"] },
  { id: "dailymotion", name: "Dailymotion", hosts: ["dailymotion.com", "dai.ly"] },
  { id: "pinterest", name: "Pinterest", hosts: ["pinterest.com", "pinterest.jp"] },
  { id: "linkedin", name: "LinkedIn", hosts: ["linkedin.com"] },
  { id: "tumblr", name: "Tumblr", hosts: ["tumblr.com"] },
  { id: "niconico", name: "ニコニコ動画", hosts: ["nicovideo.jp"] },
  { id: "youtube", name: "YouTube", hosts: ["youtube.com", "youtu.be", "youtube-nocookie.com"] }, // 保存は非対応(detect.js で配信を拾わない)。注意表示は出さない
];

export function serviceOf(url) {
  let h = "";
  try { h = new URL(url).hostname.toLowerCase(); } catch { return null; }
  return SERVICES.find((s) => s.hosts.some((x) => h === x || h.endsWith("." + x))) || null;
}

// ブラウザが持っているファビコン(manifest の "favicon" 権限が必要)
export const faviconUrl = (pageUrl, size = 32) =>
  `chrome-extension://${chrome.runtime.id}/_favicon/?pageUrl=${encodeURIComponent(pageUrl)}&size=${size}`;
