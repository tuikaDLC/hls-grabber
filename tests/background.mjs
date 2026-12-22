import assert from "node:assert/strict";
const ev = () => { const ls = []; return { addListener: (f) => ls.push(f), fire: (...a) => ls.map((f) => f(...a)), ls }; };
const area = () => { const d = {}; return {
  d,
  get: async (k) => { const ks = k == null ? Object.keys(d) : Array.isArray(k) ? k : [k]; const o = {}; for (const x of ks) if (x in d) o[x] = structuredClone(d[x]); return o; },
  set: async (o) => { Object.assign(d, structuredClone(o)); },
  remove: async (k) => { for (const x of [].concat(k)) delete d[x]; },
}; };
let rules = [], offscreen = false, toOff = [], dlId = 0; const dls = new Map();
const msg = ev(), wr1 = ev(), wr2 = ev(), dlch = ev(), menuClick = ev();
const notes = [], menus = [];
globalThis.chrome = {
  storage: { session: area(), local: area(), onChanged: ev() },
  webRequest: { onBeforeRequest: wr1, onHeadersReceived: wr2 },
  webNavigation: { onCommitted: ev() },
  tabs: { get: async (id) => ({ id, url: id === 31 ? "https://www.youtube.com/watch?v=x" : "https://page.example/" + id }), query: async () => [], onRemoved: ev() },
  action: { setBadgeText: async () => {}, openPopup: async () => { notes.push({ popup: true }); } },
  declarativeNetRequest: { getSessionRules: async () => rules, updateSessionRules: async ({ removeRuleIds, addRules }) => { rules = rules.filter((r) => !removeRuleIds.includes(r.id)).concat(addRules || []); } },
  runtime: { id: "extid", onInstalled: ev(), getURL: (p) => "chrome-extension://extid/" + p, getContexts: async () => (offscreen ? [{}] : []), sendMessage: async (m) => { if (m.target === "offscreen") toOff.push(m); }, onMessage: msg, onConnect: ev() },
  offscreen: { createDocument: async () => { offscreen = true; }, closeDocument: async () => { offscreen = false; } },
  notifications: { create: async (id, o) => { notes.push({ ...o, id }); return id; }, onClicked: ev(), clear() {} },
  contextMenus: { removeAll: (cb) => cb?.(), create: (o) => menus.push(o), onClicked: menuClick },
  downloads: { download: async (o) => { const id = ++dlId; dls.set(id, o); return id; }, search: async ({ id }) => [{ id, state: "in_progress" }], cancel: async () => {}, onChanged: dlch },
};
await import(new URL("../background.js", import.meta.url).href);
const tick = () => new Promise((r) => setTimeout(r, 30));
const S = chrome.storage.session.d;
const bg = (m) => new Promise((res) => { let replied = false; const r = msg.ls[0]({ target: "background", ...m }, {}, (v) => { replied = true; res(v); }); if (r !== true) setTimeout(() => res(undefined), 30); });

// 検出の取りこぼし: 同時に5件
for (let i = 0; i < 5; i++) wr1.fire({ tabId: 7, url: `https://cdn.x/v${i}.m3u8`, initiator: "https://page.example" });
wr2.fire({ tabId: 7, url: "https://cdn.x/self.mp4", type: "media", statusCode: 200, initiator: "chrome-extension://extid", responseHeaders: [{ name: "content-type", value: "video/mp4" }] });
await tick();
assert.equal(S.tab7.length, 5); console.log("✓ 同時検出5件すべて記録・拡張自身の通信は除外");

// Referer 競合: 同じホストに別 Referer のジョブ
await chrome.storage.local.set({ parallel: 3 });
await bg({ type: "enqueue", url: "https://cdn.x/a.m3u8", ref: "https://siteA/", title: "A" });
await bg({ type: "enqueue", url: "https://cdn.x/b.m3u8", ref: "https://siteB/", title: "B" });
await bg({ type: "enqueue", url: "https://cdn.y/c.m3u8", ref: "https://siteB/", title: "C" });
await tick();
let st = Object.fromEntries(S.jobs.map((j) => [j.title, j.state]));
assert.deepEqual(st, { A: "running", B: "queued", C: "running" }); console.log("✓ 競合ジョブは待機、別ホストは並行", st);
assert.equal(rules.find((r) => r.condition.requestDomains[0] === "cdn.x").action.requestHeaders[0].value, "https://siteA/");
assert.equal(rules.find((r) => r.condition.requestDomains[0] === "cdn.y").action.requestHeaders[0].value, "https://siteB/");
console.log("✓ ホストごとの Referer ルール");
// offscreen から追加ホストを要求: C が cdn.x を要求 → 競合で false
const C = S.jobs.find((j) => j.title === "C"), A = S.jobs.find((j) => j.title === "A");
assert.equal(await bg({ type: "acquire", id: C.id, hosts: ["cdn.x"] }), false);
assert.equal(await bg({ type: "acquire", id: A.id, hosts: ["seg.cdn"] }), true);
console.log("✓ セグメントホストの追加確保と競合判定");
// ポップアップの解析(partial): 競合ホストは取らない
await bg({ type: "hold", holder: "popup:1", hosts: ["cdn.x", "other.z"], ref: "https://siteZ/" });
assert.equal(rules.find((r) => r.condition.requestDomains[0] === "cdn.x").action.requestHeaders[0].value, "https://siteA/");
console.log("✓ ポップアップ解析が実行中ジョブの Referer を上書きしない");

// A が2ファイルで保存 → 両方完了で done、B が開始
toOff = [];
await bg({ type: "save", id: A.id, files: [{ blobUrl: "blob:1", filename: "A.video.ts", size: 10 }, { blobUrl: "blob:2", filename: "A.audio.aac", size: 5 }], note: "別ファイル" });
await tick();
assert.equal(S.jobs.find((j) => j.id === A.id).state, "saving");
assert.equal(S.jobs.find((j) => j.title === "B").state, "running"); console.log("✓ A 保存中に B 開始");
dlch.fire({ id: 1, state: { current: "complete" } }); await tick();
assert.equal(S.jobs.find((j) => j.id === A.id).state, "saving");
dlch.fire({ id: 2, state: { current: "complete" } }); await tick();
const a = S.jobs.find((j) => j.id === A.id);
assert.equal(a.state, "done"); assert.match(a.text, /A.video.ts \/ A.audio.aac/); assert.ok(toOff.some((m) => m.type === "cleanup" && m.id === A.id));
console.log("✓ 2ファイルとも完了で done:", a.text);

// offscreen が落ちたら running は error に
offscreen = false;
await bg({ type: "clear" }); await tick();
await bg({ type: "enqueue", url: "https://cdn.q/z.m3u8", ref: "", title: "Z" }); await tick();
st = Object.fromEntries(S.jobs.map((j) => [j.title, j.state]));
assert.equal(st.B, "error"); assert.equal(st.C, "error"); assert.equal(st.Z, "running");
console.log("✓ offscreen 消失時の取り残しジョブを回復", st);
// 候補から消す → 同じ動画が再検出されても出ない
const igE = (n) => ({ tabId: 9, url: `https://instagram.f.fbcdn.net/v${n}.mp4?efg=${Buffer.from(JSON.stringify({ vencode_tag: "dash_x_q90", xpv_asset_id: 555 })).toString("base64url")}&bytestart=${n}&byteend=${n + 9}`, type: "xmlhttprequest", statusCode: 200, initiator: "https://www.instagram.com", responseHeaders: [{ name: "content-type", value: "video/mp4" }] });
wr2.fire(igE(1)); wr2.fire({ tabId: 9, url: "https://cdn.x/keep.m3u8", type: "xmlhttprequest", statusCode: 200, responseHeaders: [] }); await tick();
assert.equal(S.tab9.length, 2);
await bg({ type: "dismiss", tabId: 9, keys: ["a:555"] }); await tick();
assert.equal(S.tab9.length, 1);
wr2.fire(igE(2)); await tick();
assert.equal(S.tab9.length, 1); console.log("✓ 消した動画は再検出されない");
// ページからの動画情報(不正な URL は捨てる)
msg.ls[0]({ target: "background", type: "media-info", info: { asset: 555, user: "u", caption: "c", reps: [{ url: "https://s/1.mp4", kind: "video", width: 1080, height: 1920, bandwidth: 3e6 }, { url: "javascript:alert(1)", kind: "video" }] } }, { tab: { id: 9 } }, () => {});
await tick();
assert.equal(S.info9["555"].reps.length, 1); assert.equal(S.info9["555"].reps[0].width, 1080); console.log("✓ ページからの動画情報を保存・検証");
chrome.webNavigation.onCommitted.fire({ tabId: 9, frameId: 0 }); await tick();
assert.ok(!S.tab9 && !S.info9 && !S.dismiss9); console.log("✓ ページ遷移でリセット");
console.log("BG PASSED");
// retry / clear(states)
{
  offscreen = true;
  await chrome.storage.session.set({ jobs: [
    { id: "e1", key: "k1", kind: "hls", url: "https://cdn.r/a.m3u8", ref: "", title: "E", state: "error", text: "x" },
    { id: "d1", key: "k2", url: "https://cdn.r/b.m3u8", title: "D", state: "done", text: "ok" },
  ] });
  await bg({ type: "retry", id: "e1" }); await tick();
  assert.equal(S.jobs.find((j) => j.id === "e1").state, "running"); console.log("✓ 再試行で再開");
  await bg({ type: "clear", states: ["done"] }); await tick();
  assert.deepEqual(S.jobs.map((j) => j.id), ["e1"]); console.log("✓ 保存済みだけ消去");
  console.log("BG2 PASSED");
}
// 保存先フォルダ・サービス別・毎回選ぶ
{
  offscreen = true;
  await chrome.storage.local.set({ folder: "Videos/../ My:Clips. ", bySvc: true, saveAs: true });
  await chrome.storage.session.set({ jobs: [{ id: "s1", url: "https://u/x.mp4", title: "T", service: "Instagram", state: "running" }] });
  const before = dlId;
  await bg({ type: "save", id: "s1", files: [{ blobUrl: "blob:x", filename: "T.mp4", size: 1 }] }); await tick();
  const opt = dls.get(before + 1);
  assert.equal(opt.filename, "Videos/My_Clips/Instagram/T.mp4"); assert.equal(opt.saveAs, true);
  console.log("✓ 保存先:", opt.filename);
  dlch.fire({ id: before + 1, state: { current: "interrupted" }, error: { current: "USER_CANCELED" } }); await tick();
  assert.equal(S.jobs.find((j) => j.id === "s1").text, "保存がキャンセルされました"); console.log("✓ 保存ダイアログのキャンセル表示");
  console.log("BG3 PASSED");
}

// 保存履歴・通知・右クリック
{
  offscreen = true;
  await chrome.storage.local.set({ saveAs: false, folder: "", bySvc: false, history: [] });
  await chrome.storage.session.set({ jobs: [{ id: "h1", url: "https://u/v.mp4", title: "動画H", label: "720p", service: "X", mediaKey: "a:tw1", page: "https://x.com/a", state: "running" }] });
  const before = dlId;
  await bg({ type: "save", id: "h1", files: [{ blobUrl: "blob:h", filename: "動画H.mp4", size: 5 }] }); await tick();
  dlch.fire({ id: before + 1, state: { current: "complete" } }); await tick();
  const hist = chrome.storage.local.d.history;
  assert.equal(hist.length, 1); assert.equal(hist[0].mediaKey, "a:tw1"); assert.equal(hist[0].files[0].filename, "動画H.mp4");
  const done = notes.findLast((n) => n.title === "保存しました");
  assert.ok(done && done.id.startsWith(`hg:${before + 1}:`)); console.log("✓ 完了で履歴に追加・通知(通知 ID に保存先の ID)");
  await bg({ type: "history-remove", id: "h1" }); await tick();
  assert.equal(chrome.storage.local.d.history.length, 0); console.log("✓ 履歴から削除");
  await chrome.storage.local.set({ notify: false });
  const n0 = notes.length;
  await bg({ type: "error", id: "h1", message: "x" }); await tick();
  assert.equal(notes.length, n0); console.log("✓ 通知オフなら出さない");
  // 右クリック: 直リンクの mp4 は即保存、blob はポップアップを開く
  chrome.runtime.onInstalled.fire(); await tick();
  assert.ok(menus.some((m) => m.id === "save-media"));
  menuClick.fire({ menuItemId: "save-link", linkUrl: "https://cdn.z/movie.mp4?sig=1", pageUrl: "https://z.example/" }, { url: "https://z.example/", title: "Zのページ" }); await tick();
  assert.ok(S.jobs.some((j) => j.url === "https://cdn.z/movie.mp4?sig=1" && j.kind === "file" && j.title === "Zのページ"));
  menuClick.fire({ menuItemId: "save-media", srcUrl: "blob:https://z.example/123" }, { url: "https://z.example/" }); await tick();
  assert.ok(notes.some((n) => n.popup)); console.log("✓ 右クリック保存(直リンク即保存 / blob はポップアップ)");
  console.log("BG4 PASSED");
}

// 同じプレイリストのトークン違いは1件(URL は新しいものに差し替え)
{
  wr1.fire({ tabId: 21, url: "https://cdn.q/live/master.m3u8?token=old", initiator: "https://q.example" });
  await tick();
  wr1.fire({ tabId: 21, url: "https://cdn.q/live/master.m3u8?token=new", initiator: "https://q.example" });
  wr1.fire({ tabId: 21, url: "https://cdn.q/live/master.m3u8?vid=2&token=x", initiator: "https://q.example" });
  await tick();
  assert.equal(S.tab21.length, 2); assert.equal(S.tab21[0].url, "https://cdn.q/live/master.m3u8?token=new");
  console.log("✓ トークン違いは1件・id 違いは別");
  console.log("BG5 PASSED");
}

// YouTube のタブでは何も拾わない
{
  wr2.fire({ tabId: 31, url: "https://cdn.other/big.mp4", type: "media", statusCode: 206, responseHeaders: [{ name: "content-type", value: "video/mp4" }, { name: "content-range", value: "bytes 0-1/99999999" }] });
  wr1.fire({ tabId: 31, url: "https://manifest.googlevideo.com/api/manifest/hls_variant/x/file/index.m3u8" });
  await tick();
  assert.ok(!S.tab31 || S.tab31.length === 0); console.log("✓ YouTube のタブは記録しない");
  console.log("BG6 PASSED");
}

// 消した動画(asset)は別の画質のプレイリストが来ても出さない / キャンセル済みジョブのエラーは無視
{
  const tw = (p) => ({ tabId: 41, url: `https://video.twimg.com/ext_tw_video/77/pu/pl/${p}.m3u8`, type: "xmlhttprequest", statusCode: 200, responseHeaders: [] });
  wr2.fire(tw("master")); await tick();
  assert.equal(S.tab41.length, 1);
  await bg({ type: "dismiss", tabId: 41, keys: ["a:tw77"] }); await tick();
  wr2.fire(tw("720p")); await tick();
  assert.equal(S.tab41.length, 0); console.log("✓ 消した動画は別プレイリストでも再表示しない");
  const n0 = notes.length;
  await bg({ type: "error", id: "no-such-job", message: "x" }); await tick();
  assert.equal(notes.length, n0); console.log("✓ 存在しないジョブのエラーは無視");
  console.log("BG7 PASSED");
}
