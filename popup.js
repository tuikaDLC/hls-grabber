import { FFmpeg } from "./vendor/ffmpeg/index.js";
import {
  isMaster, parseMaster, parseAudioGroups, pickAudio, parseMedia, parseSubtitles,
  fmtDur, fmtSize, fmtRate, noQuery, hostOf,
} from "./hls.js";
import { getText, getBlob, probeSize, fetchPrefix } from "./net.js";
import { groupFiles, parseTkhd, shortSide, logicalKey } from "./detect.js";
import { serviceOf, faviconUrl } from "./services.js";
import { parseMpd, repParts } from "./dash.js";

const $ = (id) => document.getElementById(id);
const h = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
};
const ICON_X = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
const ICON_DL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0 4-4m-4 4-4-4M5 20h14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

let ref = "";
let tabId = -1;
let currentJobs = [];
const cardByUrl = new Map();
// background が再起動中などで届かなくても、未処理エラーにしない
const send = (m) => chrome.runtime.sendMessage({ target: "background", ...m }).catch(() => {});

// ================= 設定 =================
$("gear").onclick = () => {
  const open = $("settings").hidden;
  $("settings").hidden = !open;
  $("gear").setAttribute("aria-expanded", String(open));
};
const mp4 = $("mp4");
// 字幕・通知は既定でオン、ファイル名のひな形は既定で {title}
const settings = { subs: true, notify: true, nameTpl: "{title}" };
const settingsReady = chrome.storage.local.get(["mp4", "parallel", "folder", "bySvc", "saveAs", "subs", "notify", "nameTpl"]).then((r) => {
  mp4.checked = !!r.mp4;
  setPar(r.parallel || 2);
  $("folder").value = r.folder || "";
  $("bySvc").checked = !!r.bySvc;
  $("saveAs").checked = !!r.saveAs;
  settings.subs = r.subs !== false;
  settings.notify = r.notify !== false;
  settings.nameTpl = r.nameTpl || "{title}";
  $("subs").checked = settings.subs;
  $("notify").checked = settings.notify;
  $("nameTpl").value = settings.nameTpl;
  showTplPreview();
});
$("subs").onchange = () => { settings.subs = $("subs").checked; chrome.storage.local.set({ subs: settings.subs }); };
$("notify").onchange = () => { settings.notify = $("notify").checked; chrome.storage.local.set({ notify: settings.notify }); };
$("nameTpl").oninput = () => {
  settings.nameTpl = $("nameTpl").value.trim() || "{title}";
  chrome.storage.local.set({ nameTpl: settings.nameTpl });
  showTplPreview();
};

// ---- ファイル名のひな形 ----
const p2 = (n) => String(n).padStart(2, "0");
function renderName(tpl, v) {
  // 空の項目は、その直前の区切り文字ごと消す(先頭なら直後の区切り)。中身のない括弧も消す
  const out = (tpl || "{title}").replace(/\{(title|user|service|date|time|quality|id)\}/g, (_, k) => v[k] || "\u0000")
    .replace(/[ _\-・.]*\u0000/g, "\u0000").replace(/^\u0000[ _\-・.]*/, "").replace(/\u0000/g, "")
    .replace(/[\[(（【]\s*[\])）】]/g, "");
  return out.replace(/^[ _\-・.]+|[ _\-・.]+$/g, "").replace(/\s{2,}/g, " ").trim() || v.title;
}
function nameVars(title, extra = {}) {
  const d = new Date();
  return {
    title, date: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, time: `${p2(d.getHours())}${p2(d.getMinutes())}`,
    user: "", service: "", quality: "", id: "", ...extra,
  };
}
function showTplPreview() {
  $("tplPreview").textContent = "例: " + renderName(settings.nameTpl, nameVars("動画のタイトル", { user: "user", service: "Instagram", quality: "1080p", id: "DhGk5h5NZun" })) + ".mp4";
}
// 保存先: chrome.downloads はダウンロードフォルダの外に直接書けないため、その中のフォルダ名を指定する
$("folder").onchange = () => chrome.storage.local.set({ folder: $("folder").value.trim() });
$("bySvc").onchange = () => chrome.storage.local.set({ bySvc: $("bySvc").checked });
$("saveAs").onchange = () => chrome.storage.local.set({ saveAs: $("saveAs").checked });
$("openDlSettings").onclick = () => chrome.tabs.create({ url: "chrome://settings/downloads" });
mp4.onchange = () => chrome.storage.local.set({ mp4: mp4.checked });
function setPar(v) {
  for (const b of $("par").children) b.setAttribute("aria-checked", String(+b.dataset.v === +v));
}
for (const b of $("par").children) {
  b.setAttribute("role", "radio");
  b.onclick = () => { setPar(b.dataset.v); chrome.storage.local.set({ parallel: +b.dataset.v }); };
}

// ================= タブ =================
const TABS = ["found", "active", "done"];
function showTab(name) {
  for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === name));
  for (const t of TABS) $("pane-" + t).hidden = t !== name;
  $("dismissAll").hidden = name !== "found" || !$("nFound").textContent;
}
for (const b of document.querySelectorAll(".tabs button")) b.onclick = () => showTab(b.dataset.tab);

// ================= ダウンロード(background の jobs を購読) =================
const STATE = { queued: "待機中", running: "ダウンロード中", saving: "保存中", done: "完了", error: "失敗", saved: "保存済み" };
const ACTIVE = ["queued", "running", "saving", "error"]; // 失敗も対応が必要なので DL中 に出す

function jobRow(j) {
  const row = h("div", "job " + j.state);
  row.append(h("div", "jt", j.title + (j.label ? ` ・ ${j.label}` : "")));
  const btns = h("div", "btns");
  if (j.state === "error") {
    const r = h("button", "ghost", "再試行");
    r.onclick = () => send({ type: "retry", id: j.id });
    btns.append(r);
  }
  if (j.state === "done" && j.dls?.length) {
    const f = h("button", "ghost", "フォルダで表示");
    f.onclick = () => chrome.downloads.show(j.dls[0].id);
    btns.append(f);
  }
  const x = h("button", "icon x");
  x.innerHTML = ICON_X;
  x.title = j.state === "done" || j.state === "error" ? "一覧から消す" : "キャンセル";
  x.onclick = () => send({ type: "cancel", id: j.id });
  btns.append(x);
  row.append(btns, h("div", "js", j.text || STATE[j.state] || ""));
  if (j.state !== "done" && j.state !== "error") {
    const bar = h("div", "bar"), fill = h("i");
    if (j.state === "running" && j.max) fill.style.width = `${Math.min(100, ((j.value || 0) / j.max) * 100)}%`;
    bar.append(fill);
    row.append(bar);
  }
  return row;
}

function emptyBox(title, text) {
  const e = h("div", "empty");
  e.append(h("b", null, title), h("span", null, text));
  return e;
}

function renderJobs(jobs) {
  currentJobs = jobs;
  const active = jobs.filter((j) => ACTIVE.includes(j.state));
  const done = jobs.filter((j) => j.state === "done").reverse(); // 新しく保存したものを上に

  const al = $("activeList");
  al.textContent = "";
  active.forEach((j) => al.append(jobRow(j)));
  if (!active.length) al.append(emptyBox("ダウンロード中のものはありません", "「候補」タブで保存を押すとここに表示されます。"));

  const working = active.filter((j) => j.state !== "error").length;
  $("nActive").textContent = active.length || "";
  $("nActive").classList.toggle("live", working > 0);

  for (const c of new Set(cardByUrl.values())) c.state("");
  for (const j of jobs) cardByUrl.get(j.url)?.state(j.state);
}
chrome.storage.session.get("jobs").then((r) => renderJobs(r.jobs || []));
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === "session" && ch.jobs) renderJobs(ch.jobs.newValue || []);
});
// ================= 保存履歴(ブラウザを閉じても残る) =================
let history = [];
const savedByKey = new Map(); // mediaKey -> 最新の履歴
const fmtWhen = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };

function historyRow(e) {
  const row = h("div", "job done");
  row.append(h("div", "jt", e.title + (e.label ? ` ・ ${e.label}` : "")));
  const btns = h("div", "btns");
  const first = e.files?.[0];
  if (first) {
    const open = h("button", "ghost", "開く");
    open.onclick = () => Promise.resolve().then(() => chrome.downloads.open(first.id)).catch(() => { open.textContent = "見つかりません"; });
    const show = h("button", "ghost", "フォルダ");
    show.onclick = () => chrome.downloads.show(first.id);
    btns.append(open, show);
  }
  const x = h("button", "icon x");
  x.innerHTML = ICON_X;
  x.title = "履歴から消す";
  x.onclick = () => send({ type: "history-remove", id: e.id });
  btns.append(x);
  const size = (e.files || []).reduce((n, f) => n + (f.size || 0), 0);
  row.append(btns, h("div", "hmeta", [fmtWhen(e.t), e.service, size ? fmtSize(size) : "", (e.files || []).map((f) => f.filename.split("/").pop()).join(" / ")].filter(Boolean).join(" ・ ")));
  return row;
}
function renderHistory() {
  const q = $("hq").value.trim().toLowerCase();
  const list = history.filter((e) => !q || [e.title, e.service, e.label, ...(e.files || []).map((f) => f.filename)].join(" ").toLowerCase().includes(q));
  const dl = $("doneList");
  dl.textContent = "";
  list.slice(0, 300).forEach((e) => dl.append(historyRow(e)));
  if (!history.length) dl.append(emptyBox("まだ保存したファイルはありません", "保存が終わった動画がここに並びます。ブラウザを閉じても残ります。"));
  else if (!list.length) dl.append(emptyBox("見つかりません", "別の言葉で検索してください。"));
  $("doneHead").hidden = !history.length;
  $("nDone").textContent = history.length || "";
}
function setHistory(list) {
  history = (list || []).slice().sort((a, b) => b.t - a.t);
  savedByKey.clear();
  for (const e of history.slice().reverse()) if (e.mediaKey) savedByKey.set(e.mediaKey, e);
  renderHistory();
  for (const c of allCards) c.refreshSaved?.();
}
const allCards = [];
chrome.storage.local.get("history").then((r) => setHistory(r.history));
chrome.storage.onChanged.addListener((ch, area) => { if (area === "local" && ch.history) setHistory(ch.history.newValue); });
$("hq").oninput = renderHistory;
$("jclear").onclick = () => { if (confirm("保存履歴をすべて消しますか?(保存したファイルは消えません)")) send({ type: "history-clear" }); };

// ================= 解析用の Referer 付与 =================
// ホスト単位で background に確保してもらう。ポップアップを閉じると(ポート切断で)自動的に外れる。
const holder = "popup:" + crypto.randomUUID();
chrome.runtime.connect({ name: holder });
const heldHosts = new Set();
async function hold(urls) {
  const hosts = [...new Set(urls.filter(Boolean).map(hostOf))].filter((x) => x && !heldHosts.has(x));
  if (!hosts.length) return;
  hosts.forEach((x) => heldHosts.add(x));
  await send({ type: "hold", holder, hosts, ref }).catch(() => {});
}

const toDataUrl = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = rej;
  r.readAsDataURL(blob);
});

// ================= HLS の解析 (時間・容量・画質・音声トラック) =================
async function analyzeHls(url) {
  await hold([url]);
  let text = await getText(url);
  let variants = [], mediaUrl = url, audio = null, subs = [], renditionKeys = [];
  if (isMaster(text)) {
    subs = parseSubtitles(text, url);
    variants = parseMaster(text, url);
    if (!variants.length) throw new Error("バリアントが見つかりません");
    const groups = parseAudioGroups(text, url);
    audio = pickAudio(groups, variants[0].audio);
    // 音声・字幕の別プレイリストも「このマスターの一部」として一覧から隠す
    renditionKeys = [...[...groups.values()].flat().map((r) => r.url), ...subs.map((x) => x.url)].filter(Boolean).map(noQuery);
    mediaUrl = variants[0].url;
    await hold([mediaUrl]);
    text = await getText(mediaUrl);
  }
  const m = parseMedia(text, mediaUrl);
  const best = variants[0];
  const meta = {
    kind: variants.length ? "master" : "media",
    width: best?.width || 0, height: best?.height || 0,
    variants: variants.map((v) => ({ height: v.height, width: v.width, bandwidth: v.bandwidth })),
    selected: 0,
    audioName: audio ? audio.name || audio.lang || "別トラック" : "",
    subNames: subs.map((x) => x.name || x.lang).filter(Boolean),
    duration: m.duration, live: m.live, encrypted: m.encrypted,
    size: 0, thumb: null,
    mediaUrl,
    variantKeys: [...variants.map((v) => noQuery(v.url)), ...renditionKeys],
    sig: [m.segs[0] ? noQuery(m.segs[0].url) : "", m.segs.length, Math.round(m.duration)].join("|"),
  };
  let sample = null;
  if (!m.encrypted && m.segs.length) {
    // 10% 付近のセグメントを1つ取得 → 実サイズからの容量推定 + サムネ用
    const seg = m.segs[Math.min(m.segs.length - 1, Math.floor(m.segs.length * 0.1))];
    try {
      await hold([seg.url, m.init?.url]);
      const blob = await getBlob(seg.url, { range: seg.range });
      const init = m.init ? await getBlob(m.init.url, { range: m.init.range }) : null;
      sample = { blob, init, name: init ? "in.mp4" : "in.ts" };
      if (seg.dur > 0 && m.duration > 0) meta.size = (blob.size / seg.dur) * m.duration;
    } catch {}
  }
  if (!meta.size && best?.bandwidth && m.duration) meta.size = (best.bandwidth * m.duration) / 8;
  if (m.live) meta.size = 0;
  return { meta, sample };
}

// ================= DASH (.mpd) の解析 =================
async function analyzeDash(url) {
  await hold([url]);
  const mpd = parseMpd(await getText(url), url);
  const audio = mpd.audios[0] || null;
  const dur = mpd.duration;
  const reps = mpd.videos.map((r) => ({
    id: r.id, kind: "video", codec: r.codec, bitrate: r.bandwidth, width: r.width, height: r.height,
    size: r.bandwidth && dur ? (r.bandwidth * dur) / 8 : 0, file: r.file || "",
  }));
  const meta = {
    kind: "dash", reps, selected: 0,
    audio: audio ? "dash:" + audio.id : "", audioId: audio?.id || "",
    audioSize: audio?.bandwidth && dur ? (audio.bandwidth * dur) / 8 : 0,
    audioName: audio?.lang || "",
    audioOnly: !reps.length && !!audio,
    subNames: mpd.texts.filter((t) => t.file).map((t) => t.label || t.lang).filter(Boolean),
    files: [...mpd.videos, ...mpd.audios].map((r) => r.file).filter(Boolean),
    // トークン違いの同じ .mpd をまとめるための目印(最高画質の最初のセグメント/ファイルのパスと長さ)
    sig: (() => { const v = mpd.videos[0] || mpd.audios[0]; const p0 = v ? v.file || repParts(v)[0]?.url || "" : ""; return "dash|" + (p0 ? noQuery(p0) : url) + "|" + Math.round(dur); })(),
    duration: dur, live: mpd.live, encrypted: mpd.drm, width: 0, height: 0, thumb: null,
  };
  // サムネ用: 一番小さい映像の 10% 付近のセグメント(単一ファイルなら先頭)
  let sample = null;
  const small = mpd.videos[mpd.videos.length - 1];
  if (small && !mpd.drm && !mpd.live) {
    try {
      if (small.file) {
        await hold([small.file]);
        sample = { blob: await fetchPrefix(small.file, 2 * 1024 * 1024), init: null, name: /webm/.test(small.mime) ? "in.webm" : "in.mp4" };
      } else if (small.segs.length) {
        const seg = small.segs[Math.min(small.segs.length - 1, Math.floor(small.segs.length * 0.1))];
        await hold([seg.url, small.init?.url]);
        const init = small.init ? await getBlob(small.init.url, { range: small.init.range }) : null;
        sample = { blob: await getBlob(seg.url, { range: seg.range }), init, name: /webm/.test(small.mime) ? "in.webm" : "in.mp4" };
      }
    } catch {}
  }
  return { meta, sample };
}

// ================= 単体ファイルの解析 =================
// Instagram は画質違いの映像ファイルが複数ある。プレイヤーは表示サイズに合う画質しか読まないので、
// ページから届いた画質一覧(info)があればそれを使い、無ければ通信で見えた分から選ぶ。
async function analyzeFile(unit) {
  const uniq = (l) => [...new Map(l.map((e) => [e.url, e])).values()];
  const inf = unit.info;
  let reps, audio, duration;
  if (inf) {
    duration = inf.duration;
    // 映像のみ(video)と音声込み(av)の両方が選択肢。音声込みはビットレート不明のことが多いので実サイズで比べる
    reps = inf.reps.filter((r) => r.kind !== "audio")
      .map((r) => ({ url: r.url, kind: r.kind, codec: r.codec || "", bitrate: r.bandwidth, width: r.width, height: r.height, size: 0 }));
    await hold(reps.map((r) => r.url));
    await Promise.all(reps.filter((r) => !r.bitrate).slice(0, 6).map(async (r) => { r.size = await probeSize(r.url).catch(() => 0); }));
    const score = (r) => r.bitrate || (r.size && duration ? (r.size * 8) / duration : 0);
    reps.sort((x, y) => y.width * y.height - x.width * x.height || score(y) - score(x));
    audio = inf.reps.filter((r) => r.kind === "audio").sort((x, y) => y.bandwidth - x.bandwidth)[0]
      || unit.audios.slice().sort((x, y) => (y.bitrate || 0) - (x.bitrate || 0))[0] || null;
    await hold([...reps.map((r) => r.url), audio?.url]);
  } else {
    const vids = uniq(unit.videos), auds = uniq(unit.audios);
    await hold([...vids, ...auds].map((e) => e.url));
    duration = Math.max(0, ...[...vids, ...auds].map((e) => e.dur || 0));
    // 各画質の解像度は先頭数KB(moov)から読む
    reps = await Promise.all(vids.map(async (e) => {
      let wh = null;
      try { wh = parseTkhd(new Uint8Array(await (await fetchPrefix(e.url, 8192)).arrayBuffer())); } catch {}
      return { url: e.url, kind: e.track === "video" ? "video" : "av", codec: "", bitrate: e.bitrate || 0, width: wh?.width || 0, height: wh?.height || 0, size: e.total || 0, track: e.track };
    }));
    const byBitrate = reps.length && reps.every((r) => r.bitrate);
    if (!byBitrate) await Promise.all(reps.map(async (r) => { if (!r.size) r.size = await probeSize(r.url).catch(() => 0); }));
    reps.sort((x, y) => (byBitrate ? y.bitrate - x.bitrate : y.size - x.size) || y.width * y.height - x.width * x.height);
    audio = auds.sort((x, y) => (y.bitrate || 0) - (x.bitrate || 0))[0] || null;
  }
  if (reps[0] && !reps[0].size) reps[0].size = await probeSize(reps[0].url).catch(() => 0);
  for (const r of reps) if (!r.size && r.bitrate && duration) r.size = (r.bitrate * duration) / 8; // 推定
  const meta = {
    kind: "file", reps, selected: 0,
    audio: audio?.url || "",
    audioSize: audio ? audio.total || (await probeSize(audio.url).catch(() => 0)) : 0,
    noAudio: reps[0]?.kind === "video" && !audio,
    audioOnly: !reps.length,
    fewReps: !inf && unit.key.startsWith("a:") && reps.length > 0 && reps.length <= 2,
    fromPage: !!inf,
    subNames: inf?.captions?.length ? inf.captions.map((c) => c.lang || "字幕あり") : [],
    duration, width: 0, height: 0, thumb: null,
  };
  let sample = null;
  if (inf?.thumb) {
    meta.thumb = inf.thumb; // 画像 URL のまま使う(data URL にすると storage.session の上限 10MB を圧迫する)
  }
  if (!meta.thumb) {
    const src = reps[0]?.url || meta.audio;
    try {
      const ext = /\.webm$/i.test(new URL(src).pathname) ? "webm" : "mp4";
      sample = { blob: await fetchPrefix(src, 2 * 1024 * 1024), init: null, name: "in." + ext };
    } catch {}
  }
  return { meta, sample };
}

// ================= サムネ生成 (ffmpeg.wasm で1フレーム抽出) =================
let ffmpeg = null, logs = [];
async function getFF() {
  if (ffmpeg) return ffmpeg;
  const f = new FFmpeg();
  f.on("log", ({ message }) => logs.push(message));
  await f.load({
    coreURL: chrome.runtime.getURL("vendor/core/ffmpeg-core.js"),
    wasmURL: chrome.runtime.getURL("vendor/core/ffmpeg-core.wasm"),
  });
  return (ffmpeg = f);
}

async function makeThumb(sample, meta, wantFrame) {
  const f = await getFF();
  logs = [];
  const parts = sample.init ? [sample.init, sample.blob] : [sample.blob];
  await f.writeFile(sample.name, new Uint8Array(await new Blob(parts).arrayBuffer()));
  let thumb = null;
  if (wantFrame) {
    for (const ext of ["jpg", "png"]) {
      const out = "t." + ext;
      const args = ["-i", sample.name, "-frames:v", "1", "-vf", "scale=256:-2", ...(ext === "jpg" ? ["-q:v", "6"] : []), out];
      if ((await f.exec(args)) !== 0) continue;
      try {
        const d = await f.readFile(out);
        thumb = await toDataUrl(new Blob([d], { type: ext === "jpg" ? "image/jpeg" : "image/png" }));
        await f.deleteFile(out);
      } catch {}
      if (thumb) break;
    }
  } else {
    await f.exec(["-i", sample.name]); // 情報だけ読む(失敗扱いで終わるのは正常)
  }
  await f.deleteFile(sample.name).catch(() => {});
  const log = logs.join("\n");
  if (!meta.width) { // RESOLUTION が無い場合は ffmpeg のログから取得
    const m = log.match(/Video:[^\n]*?[\s,](\d{3,5})x(\d{3,5})/);
    if (m) { meta.width = +m[1]; meta.height = +m[2]; }
  }
  if (!meta.duration) {
    const d = /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(log);
    if (d) meta.duration = +d[1] * 3600 + +d[2] * 60 + +d[3];
  }
  return thumb;
}

// ================= 表示 =================
// 画質の選択肢: { width, height, rate, size }
function optionsOf(meta) {
  if (meta.kind === "file" || meta.kind === "dash") {
    return (meta.reps || []).map((r, i) => ({
      width: r.width || (i === 0 ? meta.width : 0), height: r.height || (i === 0 ? meta.height : 0),
      rate: r.bitrate, codec: r.codec || "",
      size: r.size ? r.size + (r.kind === "video" ? meta.audioSize || 0 : 0) : 0,
    }));
  }
  const best = meta.variants?.[0];
  return (meta.variants || []).map((v) => ({
    width: v.width, height: v.height, rate: v.bandwidth,
    size: meta.size && best?.bandwidth && v.bandwidth ? (meta.size * v.bandwidth) / best.bandwidth : 0,
  }));
}
const qLabel = (o) => (o?.height ? shortSide(o.width, o.height) + "p" : "");

function makeCard({ srcText, icon, title, mediaKey, onSave, onDismiss, onPick }) {
  const el = h("div", "card");
  const pick = h("input", "pick");
  pick.type = "checkbox";
  pick.title = "まとめて保存する動画として選ぶ";
  pick.onchange = () => { el.classList.toggle("selected", pick.checked); onPick?.(); };
  const thumb = h("div", "thumb");
  const dur = h("span", "dur");
  thumb.append(h("div", "skeleton"));
  const info = h("div", "info");

  // 保存名(タブ名が動画と違うことがあるので、保存前に書き換えられる)
  const titlerow = h("div", "titlerow");
  const name = h("input", "name");
  name.value = title;
  name.title = "保存するファイル名(クリックで編集・拡張子は自動)";
  name.placeholder = "ファイル名";
  const state = h("span", "state");
  titlerow.append(name, state);

  const chips = h("div", "chips");
  chips.append(h("div", "skeleton"));
  const note = h("div", "note");
  const src = h("div", "src");
  if (icon) {
    const fav = h("img", "fav");
    fav.src = icon;
    fav.alt = "";
    fav.onerror = () => fav.remove();
    src.append(fav);
  }
  src.append(h("span", null, srcText));
  src.title = srcText;

  const actions = h("div", "actions");
  const sel = h("select");
  sel.title = "画質";
  const btn = h("button", "primary");
  btn.innerHTML = ICON_DL + "<span>保存</span>";
  btn.disabled = true;
  actions.append(sel, btn);

  const close = h("button", "icon close");
  close.innerHTML = ICON_X;
  close.title = "候補から消す";

  info.append(titlerow, chips, note, src, actions);
  el.append(pick, thumb, info, close);
  const saveLabel = btn.querySelector("span");

  const card = {
    el, meta: null, keys: new Set(),
    name: () => name.value.trim() || title,
    setName(v) { if (v && name.value === title) { name.value = v; title = v; } },
    jobState: "",
    state(s) {
      this.jobState = s;
      const saved = !s && savedByKey.get(mediaKey);
      const v = s || (saved ? "saved" : "");
      state.className = "state " + v;
      state.textContent = v ? STATE[v] : "";
      state.title = saved ? `${fmtWhen(saved.t)} に保存: ${(saved.files || []).map((f) => f.filename).join(" / ")}` : "";
      saveLabel.textContent = saved ? "もう一度保存" : "保存";
    },
    refreshSaved() { this.state(this.jobState); },
    picked: () => pick.checked && el.isConnected && !btn.disabled,
    setPicked(v) { pick.checked = v; el.classList.toggle("selected", v); },
    save: () => onSave(card),
    remove() { el.classList.add("leaving"); setTimeout(() => el.remove(), 180); },
    merged(n) { note.textContent = `同じ動画 ${n} 件をまとめました`; },
    set(meta) {
      this.meta = meta;
      chips.textContent = "";
      if (meta.error) {
        note.textContent = "解析できませんでした: " + meta.error;
        note.className = "note warn";
        thumb.textContent = "!";
        btn.disabled = false; // 解析に失敗しても保存は試せる
        return;
      }
      const opts = optionsOf(meta);
      if (sel.options.length !== (opts.length > 1 ? opts.length : 0)) {
        sel.textContent = "";
        if (opts.length > 1) opts.forEach((o, i) => {
          const op = h("option", null, [qLabel(o) || "画質" + (i + 1), o.codec, o.rate ? fmtRate(o.rate) : "", o.size ? fmtSize(o.size) : ""].filter(Boolean).join(" ・ "));
          op.value = String(i);
          sel.append(op);
        });
      }
      sel.value = String(meta.selected || 0);
      const cur = opts[meta.selected || 0] || { width: meta.width, height: meta.height, size: meta.size };

      if (qLabel(cur)) chips.append(h("span", "chip q", qLabel(cur)));
      if (cur.codec) chips.append(h("span", "chip", cur.codec));
      if (cur.height) chips.append(h("span", "chip", `${cur.width}×${cur.height}`));
      if (cur.size) chips.append(h("span", "chip", "約 " + fmtSize(cur.size)));
      if (meta.live) chips.append(h("span", "chip", "ライブ"));
      dur.textContent = !meta.live && meta.duration ? fmtDur(meta.duration) : "";

      const notes = [];
      let warn = false;
      if (meta.kind === "file" || meta.kind === "dash") {
        const r = meta.reps?.[meta.selected || 0];
        if (meta.audioOnly) notes.push("音声のみ");
        else if (r?.kind === "av") notes.push("音声込みの単体ファイル");
        else if (meta.audio) notes.push("映像と音声を結合して保存");
        const lack = [meta.fewReps && "高画質", meta.noAudio && "音声"].filter(Boolean);
        if (lack.length) { notes.push(`${lack.join("・")}が未検出です。この動画を再生してから開き直してください`); warn = true; }
      } else if (meta.audioName) {
        notes.push("音声: " + meta.audioName + "(結合して保存)");
      }
      if (meta.subNames?.length) notes.push("字幕: " + meta.subNames.slice(0, 4).join(", ") + (meta.subNames.length > 4 ? " ほか" : ""));
      if (meta.encrypted) { notes.unshift("暗号化された動画は保存できません"); warn = true; }
      else if (meta.live) { notes.unshift("ライブ配信は保存できません"); warn = true; }
      if (notes.length) { note.textContent = notes.join(" / "); note.className = "note" + (warn ? " warn" : ""); }
      btn.disabled = !!(meta.encrypted || meta.live);

      if (meta.thumb) {
        thumb.textContent = "";
        const i = new Image();
        i.onerror = () => { thumb.textContent = meta.audioOnly ? "♪" : "▶"; thumb.append(dur); }; // 画像 URL の期限切れなど
        i.src = meta.thumb;
        thumb.append(i, dur);
      }
      else if (meta.thumb === false) { thumb.textContent = meta.audioOnly ? "♪" : "▶"; thumb.append(dur); }
    },
  };
  btn.onclick = () => onSave(card);
  name.onkeydown = (e) => { if (e.key === "Enter" && !btn.disabled) btn.click(); };
  sel.onchange = () => { if (card.meta) { card.meta.selected = +sel.value; card.set(card.meta); } };
  close.onclick = () => onDismiss(card);
  return card;
}

// ================= 保存(1件・まとめて) =================
function enqueueUnit(unit, card, { page, service, srcText }) {
  const mm = card.meta && !card.meta.error ? card.meta : null;
  const o = mm ? optionsOf(mm)[mm.selected || 0] || mm : null;
  const quality = qLabel(o);
  const label = [quality, mm?.duration && !mm.live ? fmtDur(mm.duration) : ""].filter(Boolean).join(" ");
  const title = renderName(settings.nameTpl, nameVars(card.name(), {
    user: unit.info?.user || "", service: service?.name || "", quality,
    id: unit.info?.code || String(unit.info?.asset || "").replace(/^[a-z]+/, ""),
  }));
  const common = {
    ref: page, title, label, service: service?.name || "", mediaKey: unit.mediaKey,
    subs: settings.subs, subFiles: settings.subs ? unit.info?.captions || [] : [],
  };
  const r = mm?.reps?.[mm.selected || 0];
  if (unit.type === "hls") {
    send({ type: "enqueue", kind: "hls", url: unit.entry.url, vi: mm?.selected || 0, mp4: mp4.checked, ...common });
  } else if (unit.type === "dash") {
    send({ type: "enqueue", kind: "dash", url: unit.entry.url, vid: r?.id || "", aid: mm?.audioId || "", mp4: false, ...common });
  } else {
    send({ type: "enqueue", kind: "file", url: r?.url || mm?.audio || srcText, audio: r?.kind === "video" ? mm.audio : "", mp4: false, ...common });
  }
}

function updateBulk() {
  const live = allCards.filter((c) => c.el.isConnected);
  const n = live.filter((c) => c.picked()).length;
  $("bulk").hidden = !n;
  $("bulkN").textContent = `${n} 件を選択中`;
  $("bulkAll").textContent = n === live.length ? "選択を解除" : "すべて選択";
}
$("bulkAll").onclick = () => {
  const live = allCards.filter((c) => c.el.isConnected);
  const all = live.every((c) => c.picked());
  live.forEach((c) => c.setPicked(!all));
  updateBulk();
};
$("bulkSave").onclick = () => {
  const picked = allCards.filter((c) => c.picked());
  picked.forEach((c) => { c.save(); c.setPicked(false); });
  updateBulk();
};

function updateCount(cards) {
  const n = cards.filter((c) => c.el.isConnected && !c.el.classList.contains("leaving")).length;
  $("nFound").textContent = n || "";
  $("dismissAll").hidden = !n || $("pane-found").hidden;
  if (!n) showEmpty();
}
function showEmpty() {
  const list = $("list");
  list.textContent = "";
  list.append(emptyBox("動画が見つかりません", "ページで動画を再生してから、もう一度開いてください。"));
}

// ページから読んだ投稿情報から保存名を作る(@投稿者 本文の先頭)
const infoTitle = (inf) => {
  if (!inf) return "";
  const cap = (inf.caption || "").replace(/#\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 50);
  return [inf.user && "@" + inf.user, cap].filter(Boolean).join(" ") || "";
};

// ページの og:title など(専用対応のないサイトの保存名に使う)
async function pageMeta(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const m = (p) => document.querySelector(`meta[property="${p}"],meta[name="${p}"]`)?.content?.trim() || "";
        return { title: m("og:title") || m("twitter:title"), image: m("og:image") || m("twitter:image") };
      },
    });
    return r?.result || {};
  } catch {
    return {}; // chrome:// やウェブストアなど、拡張機能が触れないページ
  }
}

function siteBar(tab, svc) {
  const bar = $("site");
  bar.textContent = "";
  const fav = h("img", "fav");
  fav.src = faviconUrl(tab.url || "", 32);
  fav.alt = "";
  fav.onerror = () => fav.remove();
  let host = "";
  try { host = new URL(tab.url).hostname.replace(/^www\./, ""); } catch {}
  bar.append(fav, h("b", null, svc?.name || host || "このページ"));
  if (svc?.special) bar.append(h("span", "badge-special", "専用対応"));
  bar.hidden = false;
}

// ================= 起動 =================
// ポップアップを閉じた後に終わる通信などの失敗で「未処理のエラー」を出さない(原因は DevTools の情報ログに残す)
addEventListener("unhandledrejection", (e) => { e.preventDefault(); console.info("unhandled:", e.reason); });

(async () => {
  // popup.html?tab=<タブID> で開くと、そのタブの検出結果を表示する(別ウィンドウでの表示・自動テスト用)
  const forced = +new URLSearchParams(location.search).get("tab");
  const tab = forced ? await chrome.tabs.get(forced).catch(() => null) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab) { showEmpty(); return; }
  tabId = tab.id;
  ref = tab.url || "";
  let host = "";
  try { host = new URL(ref).hostname; } catch {}
  const tabTitle = (tab.title || "").trim() || host || "(無題)";
  const svc = serviceOf(ref);
  siteBar(tab, svc);
  await settingsReady;
  const pm = svc?.special ? {} : await pageMeta(tab.id);

  const keys = ["tab" + tab.id, "meta" + tab.id, "info" + tab.id];
  const got = await chrome.storage.session.get(keys);
  const items = got[keys[0]] || [];
  const cache = got[keys[1]] || {};
  const infos = got[keys[2]] || {};
  const list = $("list");

  // ページから読んだ情報と、通信で検出した動画を突き合わせる
  const pathKey = (u) => { try { const x = new URL(u); return x.hostname + x.pathname; } catch { return u; } };
  const infoByPath = new Map();
  for (const inf of Object.values(infos)) for (const r of inf.reps) infoByPath.set(pathKey(r.url), inf);
  const infoFor = (entries, asset) => (asset && infos[asset]) || entries.map((e) => infoByPath.get(pathKey(e.url))).find(Boolean) || null;

  // 検出結果を「カード1枚 = 動画1本」の単位にする(新しく検出したものを上に)
  const used = new Set();
  const units = [];
  for (const e of items.filter((x) => x.kind !== "file")) {
    const inf = infoFor([e], e.asset);
    if (inf) { // X など: HLS より、ページから読んだ音声込み mp4 の一覧を使う
      const u = units.find((x) => x.info === inf);
      if (u) { u.entries.push(e); continue; }
      used.add(inf.asset);
      units.push({ type: "file", key: "a:" + inf.asset, videos: [], audios: [], entries: [e], info: inf, t: e.t || 0, page: e.page, title: e.title });
      continue;
    }
    units.push({ type: e.kind === "dash" ? "dash" : "hls", key: e.url, entry: e, t: e.t || 0, entries: [e] });
  }
  for (const u of groupFiles(items.filter((e) => e.kind === "file"))) {
    const entries = [...u.videos, ...u.audios, ...(u.extra || [])];
    const inf = infoFor(entries, u.key.startsWith("a:") ? u.key.slice(2) : null);
    if (inf) used.add(inf.asset);
    units.push({ type: "file", ...u, entries, info: inf });
  }
  // ページの主役の動画(ビリビリ、TikTok の動画ページ)は、通信で見つかっていなくても出す
  for (const inf of Object.values(infos)) {
    if (inf.standalone && !used.has(inf.asset)) {
      units.push({ type: "file", key: "a:" + inf.asset, videos: [], audios: [], entries: [], info: inf, t: inf.t || Date.now(), page: ref, title: tabTitle });
    }
  }
  units.sort((a, b) => b.t - a.t);
  if (!units.length) { showEmpty(); return; }
  list.textContent = "";
  // 検出元ページ(SPA では遷移ごとに変わる)を Referer に使う
  const pageOf = (u) => u.page || (u.entry || u.videos[0] || u.audios[0])?.page || ref;

  const cards = [];
  const dismissCards = (cs) => {
    const ks = [...new Set(cs.flatMap((c) => [...c.keys]))];
    if (ks.length) send({ type: "dismiss", tabId, keys: ks }).catch(() => {});
    cs.forEach((c) => c.remove());
    setTimeout(() => { updateCount(cards); updateBulk(); }, 200);
  };
  $("dismissAll").onclick = () => dismissCards(cards.filter((c) => c.el.isConnected));

  units.forEach((unit) => {
    const first = unit.entry || unit.videos[0] || unit.audios[0] || unit.entries[0] || { url: unit.info?.reps[0]?.url || ref, page: unit.page, title: unit.title };
    const srcText = first.url;
    const page = pageOf(unit);
    const s = serviceOf(page);
    const kindLabel = unit.info ? "最高画質を取得済み" : unit.type === "hls" ? "HLS" : unit.type === "dash" ? "DASH" : "動画ファイル";
    // 同じ動画かどうかの判定キー(保存履歴との照合に使う)
    // (file 単位の unit.key は "a:<ID>" か "f:<ファイルのキー>" で、右クリック保存の履歴とも一致する)
    unit.mediaKey = unit.info ? "a:" + unit.info.asset : unit.entry ? logicalKey(unit.entry) : unit.key;
    const c = makeCard({
      mediaKey: unit.mediaKey,
      onPick: updateBulk,
      srcText: `${s?.name || hostOf(page)} ・ ${kindLabel}`,
      icon: faviconUrl(page, 16),
      title: infoTitle(unit.info) || (first.title && first.title !== tabTitle ? first.title : "") || pm.title || first.title || tabTitle,
      onDismiss: (card) => dismissCards([card]),
      onSave: (card) => enqueueUnit(unit, card, { page, service: s, srcText }),
    });
    if (unit.info) c.keys.add("a:" + unit.info.asset);
    unit.entries.forEach((e) => c.keys.add(logicalKey(e)));
    cardByUrl.set(srcText, c);
    list.append(c.el);
    cards.push(c);
    allCards.push(c);
    c.refreshSaved();
  });
  updateCount(cards);
  renderJobs(currentJobs);

  // 1段階目: 全件の時間・容量・画質を並列で取得
  const results = await Promise.all(units.map(async (unit, i) => {
    const cacheId = unit.type === "file"
      ? `v4|${unit.key}|${unit.videos.length}|${unit.audios.length}|${unit.info ? 1 : 0}`
      : "v4|" + unit.key; // v4: 音声・字幕プレイリストの情報を持たない古いキャッシュを使わない
    try {
      const r = cache[cacheId] ? { meta: cache[cacheId], sample: null }
        : unit.type === "hls" ? await analyzeHls(unit.entry.url)
        : unit.type === "dash" ? await analyzeDash(unit.entry.url)
        : await analyzeFile(unit);
      r.cacheId = cacheId;
      if (r.meta.kind === "file") {
        for (const rp of r.meta.reps || []) cardByUrl.set(rp.url, cards[i]);
        if (r.meta.audio) cardByUrl.set(r.meta.audio, cards[i]);
      }
      cards[i].set(r.meta);
      return r;
    } catch (err) {
      cards[i].set({ error: err.message });
      return null;
    }
  }));
  renderJobs(currentJobs);

  // 重複・子プレイリストの整理 (マスターと各画質、トークン違いの同一プレイリストなど)
  const hidden = new Map(); // 隠すカード → 代表カード
  const drop = new Set();   // 他のカードと重複するので消すだけのカード
  const masterOf = new Map();
  results.forEach((r, i) => r?.meta.variantKeys?.forEach((k) => masterOf.set(k, i)));
  const groups = new Map();
  units.forEach((unit, i) => {
    const r = results[i];
    // Instagram / Facebook がプレイヤー用に読んだ .mpd は、ページから読んだ情報のカードと重複するので隠す
    if (r && unit.type === "dash" && r.meta.files?.some((f) => infoByPath.has(pathKey(f)))) { drop.add(i); return; }
    if (!r || (unit.type !== "hls" && unit.type !== "dash")) return;
    const m = masterOf.get(noQuery(unit.entry.url));
    if (unit.type === "hls" && r.meta.kind === "media" && m != null && m !== i) { hidden.set(i, m); return; }
    const gk = r.meta.live ? "live:" + noQuery(r.meta.mediaUrl || unit.entry.url) : r.meta.sig || unit.entry.url;
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push(i);
  });
  for (const idxs of groups.values()) {
    if (idxs.length < 2) continue;
    // マスター優先、同条件なら新しく検出されたもの(トークンが新しい)を残す
    idxs.sort((a, b) => (results[b].meta.kind === "master") - (results[a].meta.kind === "master") || units[b].t - units[a].t);
    idxs.slice(1).forEach((i) => hidden.set(i, idxs[0]));
    cards[idxs[0]].merged(idxs.length);
  }
  for (const [i, keep] of hidden) {
    let k = keep;
    while (hidden.has(k)) k = hidden.get(k);
    cards[i].keys.forEach((x) => cards[k].keys.add(x)); // 代表カードを消すと隠れたものも一緒に消える
    cards[i].el.remove();
  }
  drop.forEach((i) => cards[i].el.remove());
  updateCount(cards);

  // 2段階目: サムネは ffmpeg を使うので1件ずつ。結果はタブ単位でキャッシュ(遷移・タブを閉じると消える)
  for (let i = 0; i < units.length; i++) {
    const r = results[i];
    if (!r || hidden.has(i) || !cards[i].el.isConnected) continue;
    if (r.sample && r.meta.thumb == null) {
      try { r.meta.thumb = await makeThumb(r.sample, r.meta, !r.meta.audioOnly); } catch (e) { console.info("thumb:", e?.message); }
      if (!r.meta.thumb) r.meta.thumb = false;
      cards[i].set(r.meta);
    } else if (r.meta.thumb == null) {
      r.meta.thumb = false;
      cards[i].set(r.meta);
    }
    if (!r.meta.live) {
      cache[r.cacheId] = r.meta;
      const ks = Object.keys(cache); // タブごとのキャッシュは新しい 60 件まで
      for (const k of ks.slice(0, Math.max(0, ks.length - 60))) delete cache[k];
      await chrome.storage.session.set({ ["meta" + tabId]: cache }).catch(() => {});
    }
  }
})().catch((e) => {
  console.info("popup:", e);
  const l = $("list");
  l.textContent = "";
  l.append(emptyBox("読み込みに失敗しました", e?.message || String(e)));
});
