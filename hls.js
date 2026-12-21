// popup / offscreen 共通の HLS ヘルパー
export const abs = (u, base) => new URL(u, base).href;

// クエリ(トークン等)を除いた URL。同一プレイリストの判定用
export const noQuery = (u) => { const x = new URL(u); return x.origin + x.pathname; };

export const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };

export const isMaster = (text) => text.includes("#EXT-X-STREAM-INF");

export function attrs(line) {
  const out = {};
  const s = line.slice(line.indexOf(":") + 1);
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return out;
}

// マスタープレイリスト → バリアント一覧(高画質順)
export function parseMaster(text, base) {
  const lines = text.split(/\r?\n/).map((s) => s.trim());
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const a = attrs(lines[i]);
    let j = i + 1;
    while (j < lines.length && (lines[j] === "" || lines[j].startsWith("#"))) j++;
    if (!lines[j]) continue;
    const [w, h] = (a.RESOLUTION || "").split("x").map(Number);
    variants.push({
      url: abs(lines[j], base),
      bandwidth: +(a["AVERAGE-BANDWIDTH"] || a.BANDWIDTH || 0),
      width: w || 0,
      height: h || 0,
      audio: a.AUDIO || "",
      codecs: a.CODECS || "",
    });
  }
  variants.sort((x, y) => y.height - x.height || y.bandwidth - x.bandwidth);
  return variants;
}

// マスターの #EXT-X-MEDIA:TYPE=AUDIO → グループID ごとの音声トラック一覧
export function parseAudioGroups(text, base) {
  const groups = new Map();
  for (const l of text.split(/\r?\n/).map((s) => s.trim())) {
    if (!l.startsWith("#EXT-X-MEDIA:")) continue;
    const a = attrs(l);
    if (a.TYPE !== "AUDIO" || !a["GROUP-ID"]) continue;
    if (!groups.has(a["GROUP-ID"])) groups.set(a["GROUP-ID"], []);
    groups.get(a["GROUP-ID"]).push({
      url: a.URI ? abs(a.URI, base) : null,
      name: a.NAME || "",
      lang: a.LANGUAGE || "",
      def: a.DEFAULT === "YES",
      auto: a.AUTOSELECT === "YES",
    });
  }
  return groups;
}

// マスターの #EXT-X-MEDIA:TYPE=SUBTITLES → 字幕プレイリスト一覧(URL の重複は除く)
export function parseSubtitles(text, base) {
  const out = [];
  for (const l of text.split(/\r?\n/).map((s) => s.trim())) {
    if (!l.startsWith("#EXT-X-MEDIA:")) continue;
    const a = attrs(l);
    if (a.TYPE !== "SUBTITLES" || !a.URI) continue;
    const url = abs(a.URI, base);
    if (!out.some((x) => x.url === url)) out.push({ url, name: a.NAME || "", lang: a.LANGUAGE || "", forced: a.FORCED === "YES" });
  }
  return out;
}

// セグメントに分かれた WebVTT を1ファイルにする(2つ目以降のヘッダーは捨てる)
export function joinVtt(parts) {
  const body = parts.map((t, i) => {
    t = String(t).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (!/^WEBVTT/.test(t)) return t.trim();
    const cut = t.indexOf("\n\n");
    const head = cut < 0 ? t : t.slice(0, cut);
    const rest = cut < 0 ? "" : t.slice(cut + 2);
    return (i === 0 ? head.split("\n").filter((l) => !/^X-TIMESTAMP-MAP/.test(l)).join("\n") + "\n\n" : "") + rest.trim();
  });
  const out = body.filter(Boolean).join("\n\n");
  return (/^WEBVTT/.test(out) ? out : "WEBVTT\n\n" + out) + "\n";
}

// バリアントに対応する別トラックの音声プレイリスト。映像に音声が含まれていれば null
export function pickAudio(groups, groupId) {
  const list = groups.get(groupId) || [];
  if (!list.length || list.every((r) => !r.url)) return null;
  // URI 無しの DEFAULT がある = 既定の音声はバリアント内に多重化済み
  const def = list.find((r) => r.def);
  if (def && !def.url) return null;
  return def || list.find((r) => r.auto && r.url) || list.find((r) => r.url);
}

// "n@o" / "n" 形式の BYTERANGE
function byteRange(spec, url, lastEnd) {
  const [n, o] = spec.split("@").map(Number);
  const start = Number.isFinite(o) ? o : lastEnd.get(url) || 0;
  lastEnd.set(url, start + n);
  return [start, start + n - 1];
}

// メディアプレイリスト → セグメント一覧・合計時間など
export function parseMedia(text, base) {
  const lines = text.split(/\r?\n/).map((s) => s.trim());
  let init = null, encrypted = false, duration = 0, pending = 0, range = null;
  const lastEnd = new Map();
  const segs = [];
  for (const l of lines) {
    if (l.startsWith("#EXT-X-KEY")) {
      if (!/METHOD=NONE/.test(l)) encrypted = true;
    } else if (l.startsWith("#EXT-X-MAP")) {
      const a = attrs(l);
      if (a.URI) {
        const url = abs(a.URI, base);
        init = { url, range: a.BYTERANGE ? byteRange(a.BYTERANGE, url, lastEnd) : null };
      }
    } else if (l.startsWith("#EXTINF:")) {
      pending = parseFloat(l.slice(8)) || 0;
    } else if (l.startsWith("#EXT-X-BYTERANGE:")) {
      range = l.slice(17);
    } else if (l && !l.startsWith("#")) {
      const url = abs(l, base);
      segs.push({ url, dur: pending, range: range ? byteRange(range, url, lastEnd) : null });
      duration += pending;
      pending = 0;
      range = null;
    }
  }
  return { segs, init, encrypted, duration, live: !text.includes("#EXT-X-ENDLIST") };
}

export function fmtDur(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

export function fmtSize(b) {
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(2) + " GB";
  return (b / 1024 ** 2).toFixed(1) + " MB";
}

export function fmtRate(bps) {
  return bps >= 1e6 ? (bps / 1e6).toFixed(1) + " Mbps" : Math.round(bps / 1e3) + " kbps";
}

export function safeName(s) {
  return (s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 120);
}
