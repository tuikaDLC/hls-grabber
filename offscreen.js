// ポップアップを閉じても動き続けるダウンロード処理(Offscreen Document)。複数ジョブを並行処理できる。
// 取得したデータはメモリに溜めず OPFS(拡張機能専用のディスク領域)に書き出し、そこから保存する。
import { FFmpeg } from "./vendor/ffmpeg/index.js";
import { isMaster, parseMaster, parseAudioGroups, pickAudio, parseMedia, parseSubtitles, joinVtt, safeName, hostOf, fmtSize } from "./hls.js";
import { parseMpd, repParts } from "./dash.js";
import { getText, getBlob, streamToWritable } from "./net.js";

const CONCURRENCY = 6;             // 1ジョブ内のセグメント並列数
const FF_LIMIT = 1.5 * 1024 ** 3;  // ffmpeg.wasm に渡せる上限の目安(出力がメモリに載るため)
const FASTSTART_LIMIT = 700 * 1024 ** 2;

const aborts = new Map(); // id -> AbortController
const ffs = new Map();    // id -> FFmpeg
const urls = new Map();   // id -> [blobUrl]
const lastSent = new Map();

const send = (m) => chrome.runtime.sendMessage({ target: "background", ...m }).catch(() => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function progress(id, text, value, max, force = false) {
  const now = Date.now();
  if (!force && now - (lastSent.get(id) || 0) < 150) return;
  lastSent.set(id, now);
  send({ type: "progress", id, text, value, max });
}

// ---- OPFS ----
const root = navigator.storage.getDirectory();
// offscreen は実行中ジョブが無いときに閉じるので、起動時に残っているものは前回の残骸。
// 片付けが終わってからジョブ用フォルダを作る(新しいジョブのフォルダを巻き込んで消さないため)
const swept = (async () => {
  const r = await root;
  const names = [];
  for await (const name of r.keys()) names.push(name);
  for (const name of names) await r.removeEntry(name, { recursive: true }).catch(() => {});
})().catch(() => {});
const jobDir = async (id) => { await swept; return (await root).getDirectoryHandle("job-" + id, { create: true }); };
async function cleanup(id) {
  for (const u of urls.get(id) || []) URL.revokeObjectURL(u);
  urls.delete(id);
  await (await root).removeEntry("job-" + id, { recursive: true }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== "offscreen") return;
  if (msg.type === "run") {
    const { id } = msg.job;
    const ctrl = new AbortController();
    aborts.set(id, ctrl);
    run(msg.job, ctrl.signal)
      .catch(async (e) => {
        if (ctrl.signal.aborted) return;
        console.info("job failed:", e.message); // 失敗はポップアップに表示する。拡張機能のエラー一覧には出さない
        send({ type: "error", id, message: e.message });
      })
      .finally(() => {
        aborts.delete(id); lastSent.delete(id); extras.delete(id);
        ffs.get(id)?.terminate(); ffs.delete(id);
        if (ctrl.signal.aborted) cleanup(id);
      });
  } else if (msg.type === "abort") {
    aborts.get(msg.id)?.abort();
    ffs.get(msg.id)?.terminate();
  } else if (msg.type === "cleanup") {
    cleanup(msg.id);
  }
});

// ジョブが接続するホストの Referer を background に確保してもらう(他ジョブと競合中は待つ)
async function ensureHosts(id, list, signal) {
  const hosts = [...new Set(list.map(hostOf).filter(Boolean))];
  for (let waited = false; ; waited = true) {
    const r = await chrome.runtime.sendMessage({ target: "background", type: "acquire", id, hosts }).catch(() => false);
    if (r === true) return;
    if (r === "gone" || signal.aborted) throw new Error("キャンセルされました");
    if (!waited) progress(id, "同じサイトの別ダウンロードが終わるのを待っています…", 0, 1, true);
    await sleep(1000);
  }
}

// セグメント群を順番どおりに1ファイルへ書き出す(並列取得するが、メモリに置くのは数個分だけ)
async function segsToFile(dir, name, list, signal, onDone) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  // 1つ失敗したら、並行して取りに行っている残りも止める
  const inner = new AbortController();
  const stop = () => inner.abort();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const pending = [];
    let i = 0;
    const start = () => {
      const s = list[i++];
      const p = getBlob(s.url, { signal: inner.signal, range: s.range });
      p.catch(() => {});
      pending.push(p);
    };
    while (i < list.length && pending.length < CONCURRENCY) start();
    while (pending.length) {
      const b = await pending.shift();
      await w.write(b);
      onDone();
      if (i < list.length) start();
    }
    await w.close();
  } catch (e) {
    inner.abort();
    await w.abort().catch(() => {});
    throw e;
  } finally {
    signal.removeEventListener("abort", stop);
  }
  return fh.getFile();
}

async function fileToOpfs(dir, name, url, signal, onBytes) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  try {
    await streamToWritable(url, w, { signal, onBytes });
    await w.close();
  } catch (e) {
    await w.abort().catch(() => {});
    throw e;
  }
  return fh.getFile();
}

// ffmpeg.wasm 実行。入力は WORKERFS でマウントするのでメモリにコピーしない
async function ffmpegRun(id, dir, inputs, args, outName, label, signal) {
  const ff = new FFmpeg();
  ffs.set(id, ff);
  const logs = [];
  ff.on("log", ({ message }) => { logs.push(message); if (logs.length > 30) logs.shift(); });
  ff.on("progress", ({ progress: p }) => {
    const v = Math.max(0, Math.min(p, 1));
    progress(id, `${label} ${(v * 100).toFixed(0)}%`, v, 1);
  });
  progress(id, "ffmpeg を読み込み中…", 0, 1, true);
  try {
    await ff.load({
      coreURL: chrome.runtime.getURL("vendor/core/ffmpeg-core.js"),
      wasmURL: chrome.runtime.getURL("vendor/core/ffmpeg-core.wasm"),
    });
    await ff.createDir("/in");
    if (!(await ff.mount("WORKERFS", { files: inputs }, "/in"))) throw new Error("ffmpeg の WORKERFS が使えません");
    const code = await ff.exec(args);
    if (signal.aborted) return null;
    if (code !== 0) throw new Error(`ffmpeg が失敗しました (code ${code}) ${logs.slice(-3).join(" / ")}`);
    const data = await ff.readFile(outName);
    ff.terminate();
    const fh = await dir.getFileHandle(outName.replace(/^\//, ""), { create: true });
    const w = await fh.createWritable();
    await w.write(data);
    await w.close();
    return fh.getFile();
  } finally {
    ff.terminate();
    ffs.delete(id);
  }
}

// 字幕など、本体と一緒に保存するファイル(ジョブごと)
const extras = new Map(); // id -> [{ file, filename }]

function save(id, files, note = "") {
  files = [...files, ...(extras.get(id) || [])];
  extras.delete(id);
  const list = files.map(({ file, filename }) => {
    const blobUrl = URL.createObjectURL(file);
    return { blobUrl, filename, size: file.size };
  });
  urls.set(id, list.map((f) => f.blobUrl));
  send({ type: "save", id, files: list, note });
}

const baseName = (title) => safeName(title) || "video_" + Date.now();
// URL の拡張子。動画・音声として知られたものだけ採用する(play.php などを拡張子にしない)
const MEDIA_EXTS = new Set(["mp4", "m4v", "webm", "mov", "mkv", "m4a", "mp3", "aac", "ogg", "ogv", "opus", "wav", "flac", "ts", "flv", "avi"]);
const extOf = (url, fallback) => {
  const ext = /\.([a-z0-9]{2,4})$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase();
  return MEDIA_EXTS.has(ext) ? ext : fallback;
};

// 映像と音声を1つの mp4 にまとめる。できなければ別々のファイルで保存
async function muxOrSplit(id, dir, v, a, vExt, aExt, title, signal) {
  const base = baseName(title);
  if (v.size + a.size <= FF_LIMIT) {
    try {
      const out = await ffmpegRun(id, dir, [v, a], [
        "-i", "/in/" + v.name, "-i", "/in/" + a.name,
        "-map", "0:v:0", "-map", "1:a:0", "-c", "copy",
        ...(v.size + a.size <= FASTSTART_LIMIT ? ["-movflags", "+faststart"] : []),
        "/out.mp4",
      ], "/out.mp4", "映像と音声を結合中", signal);
      if (!out) return;
      return save(id, [{ file: out, filename: base + ".mp4" }]);
    } catch (e) {
      if (signal.aborted) return;
      console.info("mux failed:", e.message);
      return save(id, [
        { file: v, filename: `${base}.video.${vExt}` },
        { file: a, filename: `${base}.audio.${aExt}` },
      ], "結合に失敗したため映像と音声を別ファイルで保存しました");
    }
  }
  save(id, [
    { file: v, filename: `${base}.video.${vExt}` },
    { file: a, filename: `${base}.audio.${aExt}` },
  ], `${fmtSize(FF_LIMIT)} を超えるため映像と音声を別ファイルで保存しました`);
}

// ================= HLS =================
async function runHls(job, signal) {
  const { id } = job;
  await ensureHosts(id, [job.url], signal);
  let url = job.url;
  let text = await getText(url, { signal });
  let audioUrl = null, subs = [];
  if (isMaster(text)) {
    if (job.subs) subs = parseSubtitles(text, url);
    const variants = parseMaster(text, url);
    if (!variants.length) throw new Error("バリアントが見つかりません");
    const v = variants[Math.min(job.vi || 0, variants.length - 1)];
    audioUrl = pickAudio(parseAudioGroups(text, url), v.audio)?.url || null;
    url = v.url;
    await ensureHosts(id, [url, audioUrl], signal);
    text = await getText(url, { signal });
  }

  const vm = parseMedia(text, url);
  if (vm.live) throw new Error("ライブ配信は保存できません(終了後のアーカイブなら保存できます)");
  if (vm.encrypted) throw new Error("暗号化されたストリームです(非暗号化のみ対応)");
  if (!vm.segs.length) throw new Error("セグメントが見つかりません");
  let am = null;
  if (audioUrl) {
    am = parseMedia(await getText(audioUrl, { signal }), audioUrl);
    if (am.encrypted) throw new Error("暗号化された音声トラックです(非暗号化のみ対応)");
    if (!am.segs.length) am = null;
  }
  const lists = [vm, am].filter(Boolean).map((m) => [...(m.init ? [m.init] : []), ...m.segs]);
  await ensureHosts(id, lists.flat().map((s) => s.url), signal);

  const dir = await jobDir(id);
  const total = lists.reduce((n, l) => n + l.length, 0);
  let done = 0;
  const tick = () => { done++; progress(id, `ダウンロード中 ${done} / ${total}`, done, total, done === total); };

  const vExt = vm.init ? "mp4" : "ts";
  const v = await segsToFile(dir, "v." + vExt, lists[0], signal, tick);
  if (signal.aborted) return;
  await collectSubs(job, dir, signal, { hls: subs });

  if (am) {
    const aExt = am.init ? "m4a" : extOf(am.segs[0].url, "ts") === "aac" ? "aac" : "ts";
    const a = await segsToFile(dir, "a." + aExt, lists[1], signal, tick);
    if (signal.aborted) return;
    return muxOrSplit(id, dir, v, a, vExt, aExt, job.title, signal);
  }

  const base = baseName(job.title);
  if (vExt === "ts" && job.mp4) {
    if (v.size > FF_LIMIT) return save(id, [{ file: v, filename: base + ".ts" }], `${fmtSize(FF_LIMIT)} を超えるため MP4 変換を省略しました`);
    try {
      const out = await ffmpegRun(id, dir, [v], [
        "-i", "/in/" + v.name, "-c", "copy",
        ...(v.size <= FASTSTART_LIMIT ? ["-movflags", "+faststart"] : []), "/out.mp4",
      ], "/out.mp4", "MP4に変換中", signal);
      if (!out) return;
      return save(id, [{ file: out, filename: base + ".mp4" }]);
    } catch (e) {
      if (signal.aborted) return;
      return save(id, [{ file: v, filename: base + ".ts" }], "MP4 変換に失敗したため .ts で保存しました");
    }
  }
  save(id, [{ file: v, filename: `${base}.${vExt}` }]);
}

// ================= 単体ファイル (mp4 / webm / Instagram の映像+音声) =================
async function runFile(job, signal) {
  const { id } = job;
  await ensureHosts(id, [job.url, job.audio], signal);
  const dir = await jobDir(id);
  const parts = [job.url, job.audio].filter(Boolean);
  const got = parts.map(() => 0), sizes = parts.map(() => 0);
  const onBytes = (k) => (n, t) => {
    got[k] = n; sizes[k] = t;
    const sum = got.reduce((a, b) => a + b, 0), all = sizes.reduce((a, b) => a + b, 0);
    progress(id, `ダウンロード中 ${fmtSize(sum)}${all ? " / " + fmtSize(all) : ""}`, all ? sum : 0, all || 1);
  };
  const vExt = extOf(job.url, "mp4");
  const v = await fileToOpfs(dir, "v." + vExt, job.url, signal, onBytes(0));
  if (signal.aborted) return;
  await collectSubs(job, dir, signal, {});
  if (job.audio) {
    const aExt = extOf(job.audio, "m4a") === "mp4" ? "m4a" : extOf(job.audio, "m4a");
    const a = await fileToOpfs(dir, "a." + aExt, job.audio, signal, onBytes(1));
    if (signal.aborted) return;
    return muxOrSplit(id, dir, v, a, vExt, aExt, job.title, signal);
  }
  save(id, [{ file: v, filename: `${baseName(job.title)}.${vExt}` }]);
}

// ================= DASH (.mpd) =================
async function runDash(job, signal) {
  const { id } = job;
  await ensureHosts(id, [job.url], signal);
  const mpd = parseMpd(await getText(job.url, { signal }), job.url);
  if (mpd.live) throw new Error("ライブ配信は保存できません");
  if (mpd.drm) throw new Error("DRM で保護された動画は保存できません");
  const v = mpd.videos.find((r) => r.id === job.vid) || mpd.videos[0] || null;
  const a = mpd.audios.find((r) => r.id === job.aid) || mpd.audios[0] || null;
  const tracks = [v, a].filter(Boolean);
  if (!tracks.length) throw new Error("映像・音声が見つかりません");
  await ensureHosts(id, tracks.flatMap((r) => (r.file ? [r.file] : repParts(r).map((p) => p.url))), signal);

  const dir = await jobDir(id);
  const files = [];
  for (const r of tracks) {
    const webm = /webm/.test(r.mime);
    const ext = r.kind === "video" ? (webm ? "webm" : "mp4") : webm ? "webm" : "m4a";
    const label = r.kind === "video" ? "映像" : "音声";
    let f;
    if (r.file) {
      f = await fileToOpfs(dir, (r.kind === "video" ? "v." : "a.") + ext, r.file, signal,
        (n, t) => progress(id, `${label}をダウンロード中 ${fmtSize(n)}${t ? " / " + fmtSize(t) : ""}`, t ? n : 0, t || 1));
    } else {
      const parts = repParts(r);
      let done = 0;
      f = await segsToFile(dir, (r.kind === "video" ? "v." : "a.") + ext, parts, signal, () => {
        done++;
        progress(id, `${label}をダウンロード中 ${done} / ${parts.length}`, done, parts.length, done === parts.length);
      });
    }
    if (signal.aborted) return;
    files.push({ f, ext });
  }
  await collectSubs(job, dir, signal, { dash: mpd.texts });
  if (files.length === 2) return muxOrSplit(id, dir, files[0].f, files[1].f, files[0].ext, files[1].ext, job.title, signal);
  save(id, [{ file: files[0].f, filename: `${baseName(job.title)}.${files[0].ext}` }]);
}

// ================= 字幕 =================
// 失敗しても本体の保存は続ける(字幕は付録扱い)
async function collectSubs(job, dir, signal, { hls = [], dash = [] }) {
  const out = [];
  const base = baseName(job.title);
  const used = new Set();
  const nameFor = (lang, i, ext) => {
    let n = `${base}.${safeName(lang) || "sub" + (i + 1)}`;
    while (used.has(n)) n += "_";
    used.add(n);
    return `${n}.${ext}`;
  };
  const write = async (name, text) => {
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(text);
    await w.close();
    return fh.getFile();
  };
  const tasks = [];
  if (job.subs) {
    hls.slice(0, 8).forEach((s, i) => tasks.push(async () => {
      const m = parseMedia(await getText(s.url, { signal }), s.url);
      const parts = [];
      for (const seg of m.segs.slice(0, 2000)) parts.push(await getText(seg.url, { signal }));
      return { lang: s.lang || s.name, ext: "vtt", text: joinVtt(parts), i };
    }));
    dash.filter((t) => t.file).slice(0, 8).forEach((t, i) => tasks.push(async () => {
      const text = await getText(t.file, { signal });
      const ext = t.codec === "TTML" ? "ttml" : /\.srt(\?|$)/i.test(t.file) ? "srt" : "vtt";
      return { lang: t.lang || t.label, ext, text, i };
    }));
  }
  (job.subFiles || []).forEach((t, i) => tasks.push(async () => {
    const text = await getText(t.url, { signal });
    const ext = /^WEBVTT/.test(text.trim()) ? "vtt" : /<tt[\s>]/.test(text) ? "ttml" : "srt";
    return { lang: t.lang, ext, text, i };
  }));
  if (!tasks.length) return;
  progress(job.id, "字幕をダウンロード中…", 1, 1, true);
  // 字幕のホストにも Referer を付ける(他のジョブと競合していたら待たずに諦める)
  const subHosts = [...new Set([...hls.map((s) => s.url), ...dash.map((t) => t.file), ...(job.subFiles || []).map((t) => t.url)].filter(Boolean).map(hostOf))];
  await chrome.runtime.sendMessage({ target: "background", type: "acquire", id: job.id, hosts: subHosts }).catch(() => {});
  for (const [k, t] of tasks.entries()) {
    if (signal.aborted) return;
    try {
      const r = await t();
      if (!r.text.trim()) continue;
      const filename = nameFor(r.lang, r.i, r.ext);
      out.push({ file: await write(`sub${k}.${r.ext}`, r.text), filename });
    } catch (e) {
      console.info("subtitle failed:", e.message);
    }
  }
  if (out.length) extras.set(job.id, out);
}

const run = (job, signal) => (job.kind === "file" ? runFile(job, signal) : job.kind === "dash" ? runDash(job, signal) : runHls(job, signal));
