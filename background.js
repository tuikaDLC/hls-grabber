import { classify, logicalKey, unitKey } from "./detect.js";
import { serviceOf } from "./services.js";

const MAX_ENTRIES = 300;

// ================= 動画の検出 =================
// storage.session の "tab<id>" に検出結果を置く。
// 読み→書きを直列化しないと、続けて届いたリクエストの片方が上書きで消えるので chain でまとめる。
let detectChain = Promise.resolve();
// 検出は通信のたびに走るので、失敗(タブが閉じた直後など)は警告にとどめる
const serialDetect = (fn) => (detectChain = detectChain.then(fn).catch((e) => console.warn("detect:", e?.message || e)));

// ページの Service Worker 経由の通信は tabId = -1 になるので、送信元オリジンのタブに割り当てる
async function resolveTab(d) {
  if (d.tabId >= 0) return d.tabId;
  if (!d.initiator || !/^https?:/.test(d.initiator)) return -1;
  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: d.initiator + "/*" }); } catch {} // ポート付きなどパターンにできないオリジンは諦める
  const t = tabs.find((x) => x.active) || tabs[0];
  return t ? t.id : -1;
}

async function updateBadge(tabId, list) {
  const n = new Set(list.filter((e) => e.track !== "audio").map(unitKey)).size;
  await chrome.action.setBadgeText({ tabId, text: n ? String(n) : "" }).catch(() => {});
}

function addEntry(d, entry) {
  serialDetect(async () => {
    const tabId = await resolveTab(d);
    if (tabId < 0) return;
    const key = "tab" + tabId, dkey = "dismiss" + tabId;
    const got = await chrome.storage.session.get([key, dkey]);
    const dis = got[dkey] || [];
    if (dis.includes(logicalKey(entry)) || dis.includes(unitKey(entry))) return; // 一覧から消したもの
    const cur = got[key] || [];
    // 同じ URL、またはトークン・範囲指定だけ違う同じファイル/プレイリスト → 新しい URL に差し替えるだけ
    const lk = entry.kind === "file" && entry.asset ? null : logicalKey(entry);
    const old = cur.find((e) => e.url === entry.url || (lk && e.kind === entry.kind && !(e.kind === "file" && e.asset) && logicalKey(e) === lk));
    if (old) {
      let changed = false;
      if (old.url !== entry.url) { old.url = entry.url; changed = true; }
      if (entry.total && !old.total) { old.total = entry.total; changed = true; }
      if (changed) await chrome.storage.session.set({ [key]: cur });
      return;
    }
    // 検出した時点のページとタブ名を記録(SPA では後で別の動画のページに変わるため)
    let page = d.initiator || "", title = "";
    try { const tab = await chrome.tabs.get(tabId); page = tab.url || page; title = (tab.title || "").trim(); } catch {}
    // YouTube は保存に対応していないので、ページ内の効果音なども含めて何も拾わない
    if (serviceOf(page)?.id === "youtube") return;
    cur.push({ ...entry, page, title, t: Date.now() });
    if (cur.length > MAX_ENTRIES) cur.splice(0, cur.length - MAX_ENTRIES); // SPA で溜まり続けるので古いものから捨てる
    await chrome.storage.session.set({ [key]: cur });
    await updateBadge(tabId, cur);
  });
}

// 拡張機能自身の通信は除外
const fromSelf = (d) => d.initiator && d.initiator.startsWith("chrome-extension://");

// URL に .m3u8 / .mpd を含むものはリクエスト時点で拾う
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (fromSelf(d)) return;
    // パターンはクエリ内の一致も拾う(playlist.php?f=x.m3u8 など)。パスが .mpd のものだけ DASH
    const path = (() => { try { return new URL(d.url).pathname; } catch { return ""; } })();
    if (/\.mpd$/i.test(path)) addEntry(d, { kind: "dash", url: d.url });
    else if (/\.m3u8/i.test(d.url)) addEntry(d, { kind: "hls", url: d.url });
  },
  { urls: ["*://*/*.m3u8*", "*://*/*.mpd*"] }
);

// それ以外(拡張子なしの m3u8、mp4/webm、Instagram 等の分割取得)は Content-Type で判定
chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (fromSelf(d)) return;
    const e = classify(d);
    if (e) addEntry(d, e);
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["responseHeaders"]
);

// ---- Instagram のページから届く動画情報(画質一覧・投稿者・キャプション) ----
const MAX_INFO = 150;
function cleanInfo(i) {
  if (!i || typeof i !== "object" || !Array.isArray(i.reps) || !i.asset) return null;
  const str = (v, n) => String(v ?? "").slice(0, n);
  const https = (u) => { try { return new URL(u).protocol === "https:" ? String(u) : ""; } catch { return ""; } };
  const reps = i.reps.slice(0, 60).map((r) => ({
    url: https(r.url), kind: ["audio", "av"].includes(r.kind) ? r.kind : "video",
    width: +r.width || 0, height: +r.height || 0, bandwidth: +r.bandwidth || 0, codec: str(r.codec, 10),
  })).filter((r) => r.url);
  if (!reps.length) return null;
  return {
    asset: str(i.asset, 80), service: str(i.service, 20), standalone: !!i.standalone, code: str(i.code, 40),
    user: str(i.user, 60), caption: str(i.caption, 200),
    duration: +i.duration || 0, thumb: https(i.thumb), reps, t: Date.now(),
    captions: (Array.isArray(i.captions) ? i.captions : []).slice(0, 10).map((c) => ({ url: https(c?.url), lang: str(c?.lang, 20) })).filter((c) => c.url),
  };
}
function storeInfo(tabId, raw) {
  const info = cleanInfo(raw);
  if (!info || tabId < 0) return;
  serialDetect(async () => {
    const key = "info" + tabId;
    const map = (await chrome.storage.session.get(key))[key] || {};
    delete map[info.asset];
    map[info.asset] = info;
    const ks = Object.keys(map);
    for (const k of ks.slice(0, Math.max(0, ks.length - MAX_INFO))) delete map[k];
    await chrome.storage.session.set({ [key]: map });
  });
}

// ---- 一覧から消す(同じ動画が再び検出されても出さない) ----
function dismiss(tabId, keys) {
  serialDetect(async () => {
    const key = "tab" + tabId, dkey = "dismiss" + tabId;
    const got = await chrome.storage.session.get([key, dkey]);
    const dis = [...new Set([...(got[dkey] || []), ...keys])].slice(-1000);
    const cur = (got[key] || []).filter((e) => !dis.includes(logicalKey(e)) && !dis.includes(unitKey(e)));
    await chrome.storage.session.set({ [key]: cur, [dkey]: dis });
    await updateBadge(tabId, cur);
  });
}

function forgetTab(tabId) {
  chrome.storage.session.remove(["tab" + tabId, "meta" + tabId, "info" + tabId, "dismiss" + tabId]);
  chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
}
// ページ遷移でリセット。SPA の pushState(Instagram 等)ではリセットしない。
// 先読みされた次の動画がすでに検出済みのことがあるため
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId === 0) serialDetect(() => forgetTab(d.tabId));
});
chrome.tabs.onRemoved.addListener((tabId) => serialDetect(() => forgetTab(tabId)));

// ================= Referer の付与 =================
// 取得先ホストごとに DNR ルールを作る。同じホストに別の Referer が必要なジョブは、先行ジョブが終わるまで待つ。
// holds: { [holder]: { ref, hosts: [] } }  holder = ジョブID または "popup:<uuid>"
const livePopups = new Set();
const getHolds = async () => (await chrome.storage.session.get("holds")).holds || {};

async function syncRules(holds) {
  const byHost = new Map();
  for (const h of Object.values(holds)) for (const host of h.hosts) byHost.set(host, h.ref);
  const addRules = [];
  for (const [host, ref] of byHost) {
    if (!/^https?:/.test(ref)) continue;
    addRules.push({
      id: addRules.length + 1, priority: 1,
      action: { type: "modifyHeaders", requestHeaders: [
        { header: "referer", operation: "set", value: ref },
        { header: "origin", operation: "set", value: new URL(ref).origin },
      ] },
      condition: { requestDomains: [host], initiatorDomains: [chrome.runtime.id], resourceTypes: ["xmlhttprequest"] },
    });
  }
  const old = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old.map((r) => r.id), addRules });
}

// partial: 競合するホストは諦めて残りだけ確保する(ポップアップの解析用)
async function acquire(holder, hosts, ref, partial = false) {
  const holds = await getHolds();
  const busy = (host) => Object.entries(holds).some(([k, h]) => k !== holder && h.ref !== ref && h.hosts.includes(host));
  const want = [...new Set(hosts.filter(Boolean))];
  if (!partial && want.some(busy)) return false;
  const h = (holds[holder] ||= { ref, hosts: [] });
  let changed = false;
  for (const host of want) if (!busy(host) && !h.hosts.includes(host)) { h.hosts.push(host); changed = true; }
  await chrome.storage.session.set({ holds });
  if (changed) await syncRules(holds);
  return true;
}

// 実行中ジョブと開いているポップアップ以外の確保を外す
async function pruneHolds(jobs) {
  const holds = await getHolds();
  const alive = new Set(jobs.filter((j) => j.state === "running").map((j) => j.id));
  let changed = false;
  for (const k of Object.keys(holds)) {
    if (!alive.has(k) && !livePopups.has(k)) { delete holds[k]; changed = true; }
  }
  if (changed) { await chrome.storage.session.set({ holds }); await syncRules(holds); }
}

chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith("popup:")) return;
  livePopups.add(port.name);
  port.onDisconnect.addListener(() => {
    livePopups.delete(port.name);
    locked(async () => pruneHolds(await getJobs()));
  });
});

// ================= ダウンロードキュー =================
// 状態は storage.session の "jobs" に置き、ポップアップが購読する
let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(fn).catch((e) => console.warn("queue:", e?.message || e)));

const getJobs = async () => (await chrome.storage.session.get("jobs")).jobs || [];
const putJobs = (jobs) => chrome.storage.session.set({ jobs });
const patch = (jobs, id, p) => jobs.map((j) => (j.id === id ? { ...j, ...p } : j));
const ACTIVE = ["queued", "running", "saving"];
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };

const offscreenAlive = async () =>
  (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length > 0;

async function ensureOffscreen() {
  if (await offscreenAlive()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS", "WORKERS"],
    justification: "HLSセグメントの結合と ffmpeg.wasm による変換",
  });
}
async function closeOffscreen() {
  if (await offscreenAlive()) await chrome.offscreen.closeDocument().catch(() => {});
}
const toOffscreen = (m) => chrome.runtime.sendMessage({ target: "offscreen", ...m }).catch(() => {});

// 空きがあればキューから開始し、不要になったルール・offscreen を片付ける
async function pump() {
  let jobs = await getJobs();

  // offscreen が落ちていたら、実行中だったジョブは続行できない
  if (!(await offscreenAlive())) {
    const stale = jobs.filter((j) => j.state === "running" || (j.state === "saving" && !j.dls?.length));
    for (const j of stale) jobs = patch(jobs, j.id, { state: "error", text: "中断されました。もう一度保存してください" });
    if (stale.length) await putJobs(jobs);
  }

  await pruneHolds(jobs); // 保存段階に入った・終わったジョブのホストを先に解放
  const parallel = Math.max(1, Number((await chrome.storage.local.get("parallel")).parallel) || 2);
  for (const next of jobs.filter((j) => j.state === "queued")) {
    if (jobs.filter((j) => j.state === "running").length >= parallel) break;
    // 同じホストに別の Referer で取得中のジョブがあれば後回し
    if (!(await acquire(next.id, [hostOf(next.url), hostOf(next.audio)], next.ref))) continue;
    jobs = patch(jobs, next.id, { state: "running", text: "開始中…" });
    await putJobs(jobs);
    await ensureOffscreen();
    toOffscreen({ type: "run", job: next });
  }
  await pruneHolds(jobs);
  if (!jobs.some((j) => j.state === "running" || j.state === "saving")) await closeOffscreen();
}

async function completeDownload(downloadId, ok, reason = "") {
  const jobs = await getJobs();
  const j = jobs.find((x) => x.state === "saving" && x.dls?.some((d) => d.id === downloadId));
  if (!j) return;
  const dls = j.dls.map((d) => (d.id === downloadId ? { ...d, done: true, ok, reason } : d));
  if (dls.some((d) => !d.done)) { await putJobs(patch(jobs, j.id, { dls })); return; }
  const allOk = dls.every((d) => d.ok);
  const size = dls.reduce((s, d) => s + d.size, 0);
  const names = dls.map((d) => d.filename).join(" / ");
  await putJobs(patch(jobs, j.id, {
    dls, state: allOk ? "done" : "error", value: 1, max: 1,
    text: allOk ? `完了: ${names} (${(size / 1048576).toFixed(1)} MB)${j.note ? " ※" + j.note : ""}`
      : dls.some((d) => d.reason === "USER_CANCELED") ? "保存がキャンセルされました" : "ファイルの保存に失敗しました",
  }));
  toOffscreen({ type: "cleanup", id: j.id });
  if (allOk) await addHistory(j, dls);
  notify(allOk ? "保存しました" : "保存できませんでした", j.title, allOk ? dls[0]?.id : null);
  await pump();
}

// ================= 保存履歴(storage.local に残す) =================
const MAX_HISTORY = 1000;
async function addHistory(j, dls) {
  const { history = [] } = await chrome.storage.local.get("history");
  history.push({
    id: j.id, title: j.title, label: j.label || "", service: j.service || "", page: j.page || "", mediaKey: j.mediaKey || "",
    files: dls.map((d) => ({ id: d.id, filename: d.filename, size: d.size })), t: Date.now(),
  });
  await chrome.storage.local.set({ history: history.slice(-MAX_HISTORY) });
}

// ================= 完了通知 =================
// 通知 ID にダウンロード ID を入れておく(Service Worker が眠ったあとのクリックでも保存先を開ける)
async function notify(title, message, downloadId) {
  const { notify: on } = await chrome.storage.local.get("notify");
  if (on === false) return;
  try {
    await chrome.notifications.create(`hg:${downloadId || 0}:${crypto.randomUUID()}`, {
      type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title, message: String(message || "").slice(0, 200),
    });
  } catch (e) {
    console.info("notify:", e?.message);
  }
}
chrome.notifications.onClicked.addListener((id) => {
  const d = +(/^hg:(\d+):/.exec(id)?.[1] || 0);
  if (d) chrome.downloads.show(d);
  chrome.notifications.clear(id);
});

// 保存先フォルダ(ダウンロードフォルダからの相対パス)。chrome.downloads はその外には保存できない
const segment = (s) => String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/[. ]+$/, "").trim().slice(0, 60);
async function saveDir(job) {
  const { folder, bySvc } = await chrome.storage.local.get(["folder", "bySvc"]);
  const segs = String(folder || "").split(/[\\/]+/).map(segment).filter((x) => x && x !== "." && x !== "..");
  if (bySvc) segs.push(segment(job.service) || "その他");
  return segs;
}

async function startSave(msg) {
  let jobs = await getJobs();
  const j = jobs.find((x) => x.id === msg.id);
  if (!j || j.state !== "running") { toOffscreen({ type: "cleanup", id: msg.id }); return; }
  jobs = patch(jobs, msg.id, { state: "saving", text: "保存中…", value: 1, max: 1, note: msg.note || "", dls: [] });
  await putJobs(jobs);
  const dls = [];
  const dir = await saveDir(j);
  const { saveAs } = await chrome.storage.local.get("saveAs");
  try {
    for (const f of msg.files) {
      const id = await chrome.downloads.download({
        url: f.blobUrl, filename: [...dir, f.filename].join("/"), conflictAction: "uniquify", saveAs: !!saveAs,
      });
      dls.push({ id, filename: f.filename, size: f.size, done: false, ok: false });
      await putJobs(patch(await getJobs(), msg.id, { dls }));
    }
  } catch (e) {
    for (const d of dls) chrome.downloads.cancel(d.id).catch(() => {});
    const canceled = /cancel/i.test(e?.message || ""); // 「名前を付けて保存」でキャンセルした場合
    await putJobs(patch(await getJobs(), msg.id, { state: "error", text: canceled ? "保存がキャンセルされました" : "保存に失敗: " + e.message }));
    toOffscreen({ type: "cleanup", id: msg.id });
    await pump();
    return;
  }
  // 一瞬で終わった場合は onChanged を取り逃がすので確認する
  for (const d of dls) {
    const [it] = await chrome.downloads.search({ id: d.id });
    if (it && it.state !== "in_progress") await completeDownload(d.id, it.state === "complete");
  }
  await pump(); // 次のキューを開始
}

async function handle(msg) {
  let jobs = await getJobs();
  switch (msg.type) {
    case "enqueue": {
      const key = `${msg.url}|${msg.vi ?? ""}|${msg.vid || ""}|${msg.audio || ""}`;
      if (jobs.some((j) => j.key === key && ACTIVE.includes(j.state))) return;
      jobs.push({
        id: crypto.randomUUID(), key, kind: msg.kind || "hls", url: msg.url, audio: msg.audio || "",
        vi: msg.vi ?? 0, vid: String(msg.vid || ""), aid: String(msg.aid || ""),
        subs: !!msg.subs, // HLS / DASH の字幕トラックも保存する
        subFiles: (Array.isArray(msg.subFiles) ? msg.subFiles : []).slice(0, 10)
          .filter((x) => /^https:/.test(x?.url || "")).map((x) => ({ url: String(x.url), lang: String(x.lang || "").slice(0, 20) })),
        mediaKey: String(msg.mediaKey || ""), page: String(msg.ref || ""), ref: String(msg.ref || ""),
        title: String(msg.title || "video"), label: String(msg.label || ""), service: String(msg.service || ""),
        mp4: !!msg.mp4, state: "queued", text: "待機中", value: 0, max: 1,
      });
      await putJobs(jobs);
      await pump();
      break;
    }
    case "progress": {
      const j = jobs.find((x) => x.id === msg.id);
      if (j?.state === "running") await putJobs(patch(jobs, msg.id, { text: msg.text, value: msg.value, max: msg.max }));
      break;
    }
    case "save":
      await startSave(msg);
      break;
    case "error": {
      toOffscreen({ type: "cleanup", id: msg.id });
      const j = jobs.find((x) => x.id === msg.id);
      if (j?.state !== "running") break; // キャンセル済みなど
      await putJobs(patch(jobs, msg.id, { state: "error", text: "エラー: " + msg.message }));
      notify("保存できませんでした", `${j.title}: ${msg.message}`);
      await pump();
      break;
    }
    case "cancel": {
      const j = jobs.find((x) => x.id === msg.id);
      if (!j) break;
      if (j.state === "running") toOffscreen({ type: "abort", id: j.id });
      if (j.state === "saving") {
        for (const d of j.dls || []) if (!d.done) chrome.downloads.cancel(d.id).catch(() => {});
        toOffscreen({ type: "cleanup", id: j.id });
      }
      await putJobs(jobs.filter((x) => x.id !== msg.id));
      await pump();
      break;
    }
    case "clear": { // states 指定時はその状態だけ消す(保存済みタブの「履歴を消去」)
      const drop = Array.isArray(msg.states) ? msg.states : ["done", "error"];
      await putJobs(jobs.filter((j) => ACTIVE.includes(j.state) || !drop.includes(j.state)));
      break;
    }
    case "history-remove": {
      const { history = [] } = await chrome.storage.local.get("history");
      await chrome.storage.local.set({ history: history.filter((e) => e.id !== msg.id) });
      break;
    }
    case "history-clear":
      await chrome.storage.local.set({ history: [] });
      break;
    case "retry": { // 失敗したジョブを同じ設定で待機列に戻す
      const j = jobs.find((x) => x.id === msg.id);
      if (j?.state !== "error") break;
      await putJobs(patch(jobs, j.id, { state: "queued", text: "待機中", value: 0, max: 1, dls: [], note: "" }));
      await pump();
      break;
    }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target !== "background") return;
  if (msg.type === "media-info") { storeInfo(sender.tab?.id ?? -1, msg.info); return; }
  if (msg.type === "dismiss") { if (Array.isArray(msg.keys)) dismiss(msg.tabId, msg.keys.map(String)); return; }
  if (msg.type === "acquire") { // offscreen: ジョブが新しいホストに接続する前に Referer を確保
    locked(async () => {
      const j = (await getJobs()).find((x) => x.id === msg.id);
      reply(j?.state === "running" ? await acquire(j.id, msg.hosts, j.ref) : "gone");
    });
    return true;
  }
  if (msg.type === "hold") { // popup: 解析用(競合するホストは諦める)
    locked(async () => { await acquire(msg.holder, msg.hosts, msg.ref, true); reply(true); });
    return true;
  }
  locked(() => handle(msg));
});

chrome.downloads.onChanged.addListener((d) => {
  if (!d.state) return;
  const cur = d.state.current;
  if (cur === "complete" || cur === "interrupted") locked(() => completeDownload(d.id, cur === "complete", d.error?.current || ""));
});

// ================= 右クリックメニュー =================
const MEDIA_LINK = ["mp4", "m4v", "webm", "mov", "mkv", "m4a", "mp3", "m3u8", "mpd"].map((x) => `*://*/*.${x}*`);
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "save-media", title: "この動画を保存(HLS Grabber)", contexts: ["video", "audio"] });
    chrome.contextMenus.create({ id: "save-link", title: "リンク先の動画を保存(HLS Grabber)", contexts: ["link"], targetUrlPatterns: MEDIA_LINK });
    chrome.contextMenus.create({ id: "open-popup", title: "このページの動画を一覧で見る(HLS Grabber)", contexts: ["page", "video"] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const url = info.menuItemId === "save-link" ? info.linkUrl : info.srcUrl;
  // <video src> が普通の URL ならそのまま保存。blob:(MSE 再生)の場合は検出済みの一覧から選んでもらう
  if (info.menuItemId !== "open-popup" && /^https?:/.test(url || "")) {
    const path = (() => { try { return new URL(url).pathname; } catch { return ""; } })();
    const kind = /\.m3u8$/i.test(path) ? "hls" : /\.mpd$/i.test(path) ? "dash" : "file";
    const page = tab?.url || info.pageUrl || "";
    locked(() => handle({
      type: "enqueue", kind, url, ref: page, title: (tab?.title || "").trim() || "video",
      service: serviceOf(page)?.name || "", mediaKey: logicalKey({ kind, url }), subs: true,
    }));
    notify("保存を開始しました", (tab?.title || url).slice(0, 120));
    return;
  }
  // openPopup は Chrome 127 以降。使えない・開けないときは通知で案内する
  Promise.resolve().then(() => chrome.action.openPopup()).catch(() => notify("ツールバーの HLS Grabber から選んでください", "この動画はページ内で組み立てて再生されているため、一覧から保存します"));
});

// Service Worker 起動時: 取り残されたジョブ・ルールを整理
locked(pump);
