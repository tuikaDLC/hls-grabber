// ネットワーク応答から「保存できそうな動画」を判定する(background から使用・Node でテスト可能)

const HLS_TYPE = /^(application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/(x-)?mpegurl)$/;
const DASH_TYPE = /^application\/dash\+xml$/;
// Instagram / Facebook の動画 CDN
const FB_HOST = /(^|\.)(fbcdn\.net|cdninstagram\.com)$/i;
// HLS / DASH のセグメント(単体では保存対象にしない)
const SEGMENT = /\.(ts|m4s|cmf[va]|aac)$/i;
const MEDIA_EXT = /\.(mp4|m4v|webm|mov|mkv|m4a|mp3|ogg|ogv)$/i;
const MIN_PARTIAL = 512 * 1024;
// 効果音・通知音など(YouTube の音声検索の効果音など)。これより小さいものは動画として扱わない
const MIN_MEDIA = 150 * 1024;

export function header(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : "";
}

// レスポンスヘッダからファイル全体のサイズ
export function totalSize(headers, status) {
  const m = /\/(\d+)\s*$/.exec(header(headers, "content-range"));
  if (m) return +m[1];
  return status === 200 ? +header(headers, "content-length") || 0 : 0;
}

const b64json = (s) => {
  try {
    const b = s.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(b + "=".repeat((4 - (b.length % 4)) % 4)));
  } catch {
    return null;
  }
};

// fbcdn の URL は bytestart/byteend で一部だけ要求しているので外す。efg に映像/音声の種別が入っている
export function parseFb(url) {
  const u = new URL(url);
  u.searchParams.delete("bytestart");
  u.searchParams.delete("byteend");
  const efg = b64json(u.searchParams.get("efg") || "") || {};
  const tag = String(efg.vencode_tag || "");
  // "xpv_progressive.…dash_baseline" は音声入りの単体 mp4。progressive を先に判定する
  const track = /audio/i.test(tag) ? "audio" : /progressive/i.test(tag) ? "av" : /dash/i.test(tag) ? "video" : "av";
  const id = efg.xpv_asset_id ?? efg.video_id ?? null;
  return {
    url: u.href, track, asset: id == null ? null : String(id), tag,
    bitrate: +efg.bitrate || 0, dur: +efg.duration_s || 0,
  };
}

// 検出対象なら { kind, url, track, asset, mime, total } を、そうでなければ null
export function classify({ url, type, statusCode, responseHeaders }) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const ct = header(responseHeaders, "content-type").split(";")[0].trim().toLowerCase();

  // YouTube の配信(googlevideo)は対象外(利用規約で保存が禁止されているため)
  if (/(^|\.)googlevideo\.com$/i.test(u.hostname)) return null;
  // 失敗・リダイレクトの応答は対象外(リダイレクト先は別のリクエストとして届く)
  if (statusCode && statusCode >= 300) return null;
  const tw = twitterAsset(u);
  if (HLS_TYPE.test(ct) || /\.m3u8$/i.test(u.pathname)) return { kind: "hls", url, ...(tw ? { asset: tw } : {}) };
  if (DASH_TYPE.test(ct) || /\.mpd$/i.test(u.pathname)) return { kind: "dash", url };

  if (FB_HOST.test(u.hostname) && /\.mp4$/i.test(u.pathname)) {
    const fb = parseFb(url);
    const track = fb.track === "av" && ct.startsWith("audio/") ? "audio" : fb.track;
    return { kind: "file", url: fb.url, track, asset: fb.asset, mime: "video/mp4", total: 0, bitrate: fb.bitrate, dur: fb.dur };
  }

  const isAV = /^(video|audio)\//.test(ct) && ct !== "video/mp2t" && ct !== "video/iso.segment";
  const looseOk = type === "media" && MEDIA_EXT.test(u.pathname) &&
    (!ct || ct === "application/octet-stream" || ct === "binary/octet-stream");
  if (!isAV && !looseOk) return null;
  if (SEGMENT.test(u.pathname)) return null;

  const total = totalSize(responseHeaders, statusCode);
  if (total && total < MIN_MEDIA) return null;
  // <video src> 以外(fetch/XHR)は、1ファイルを Range で分割取得しているものだけ対象。
  // 小さな 200 応答は HLS/DASH のセグメントであることが多い
  if (type !== "media" && !(statusCode === 206 && total >= MIN_PARTIAL)) return null;

  const track = ct.startsWith("audio/") ? "audio" : "av";
  return { kind: "file", url: stripRangeParams(url), track, asset: tw, mime: ct || "video/mp4", total };
}

// 少しずつ読み込むための範囲指定・キャッシュ避けのパラメーターを外す(同じファイルが別物に見えないように)
const RANGE_PARAM = /^(range|bytes|bytestart|byteend)$/i;
export function stripRangeParams(url) {
  try {
    const u = new URL(url);
    for (const [k, v] of [...u.searchParams]) {
      if ((RANGE_PARAM.test(k) && /^\d+(-\d*)?$/.test(v)) || (k === "_" && /^\d{10,}$/.test(v))) u.searchParams.delete(k);
    }
    return u.href;
  } catch {
    return url;
  }
}

// クエリのうち「どの動画か」を表しそうなものだけ残す(video.php?id=12 の id など)。
// 署名・期限・トークン類や長いランダム値は、同じ動画でも毎回変わるので捨てる
const VOLATILE = /^(token|sig|signature|s|h|l|expires?|expire|x-expires|exp|e|st|hash|auth|policy|key-pair-id|hdnts|hdnea|hmac|acl|x-amz-.+|_nc_.+|nc_.+|oh|oe|ccb|efg|vs|tag|t|ts|time|timestamp|_|range|bytes|bytestart|byteend|ver)$/i;
function stableQuery(u) {
  const keep = [...u.searchParams].filter(([k, v]) => !VOLATILE.test(k) && v.length <= 20).sort(([a], [b]) => (a < b ? -1 : 1));
  return keep.length ? "?" + keep.map(([k, v]) => `${k}=${v}`).join("&") : "";
}

// 同じファイルかどうかのキー。署名・トークンの違いは無視する。
// パスが長い(ハッシュ入りなど)ときは CDN のホスト違いも同じとみなす
export function fileKey(url) {
  try {
    const u = new URL(url);
    // ハッシュ入りの長いパスはそれだけでファイルが決まる(クエリは毎回変わる署名類)
    if (u.pathname.length >= 30 && /[0-9a-f]{16,}|[A-Za-z0-9_-]{24,}/i.test(u.pathname)) return u.pathname;
    return u.hostname + u.pathname + stableQuery(u);
  } catch {
    return url;
  }
}

// X(Twitter) の動画 URL に入っているメディア ID。ページから読んだ情報との突き合わせに使う
export function twitterAsset(u) {
  if (!/(^|\.)video\.twimg\.com$/i.test(u.hostname)) return null;
  const m = /^\/(?:ext_tw_video|amplify_video|tweet_video)\/(\d+)\//.exec(u.pathname);
  return m ? "tw" + m[1] : null;
}

// 「同じ動画」の単位。ページから読んだ ID(asset)があればそれを優先する(バッジの件数・候補から消す判定に使う)
export const unitKey = (e) => (e.asset ? "a:" + e.asset : logicalKey(e));

// 検出エントリーごとのキー(プレイリスト・ファイル単位)
export function logicalKey(e) {
  if (e.kind === "hls" || e.kind === "dash") { const u = new URL(e.url); return (e.kind === "hls" ? "h:" : "d:") + u.origin + u.pathname + stableQuery(u); }
  return e.asset ? "a:" + e.asset : "f:" + fileKey(e.url);
}

// 単体ファイルの検出結果を「1本の動画」単位にまとめる。
// Instagram 等は映像と音声が別ファイルで、画質違いの映像も複数届くので asset ID ごとにまとめる。
// asset ID が無い映像のみファイルは、同じホストで前後 30 秒以内に検出された音声と組にする。
export function groupFiles(files) {
  const units = [];
  const byAsset = new Map();
  const loose = [];
  for (const f of files) {
    if (!f.asset) { loose.push(f); continue; }
    if (!byAsset.has(f.asset)) byAsset.set(f.asset, []);
    byAsset.get(f.asset).push(f);
  }
  for (const [asset, list] of byAsset) {
    units.push({
      key: "a:" + asset,
      videos: list.filter((f) => f.track !== "audio"),
      audios: list.filter((f) => f.track === "audio"),
      t: Math.min(...list.map((f) => f.t || 0)),
    });
  }
  // トークン違いの同じファイルは、新しく検出したもの(署名が新しい)を代表にして1つにまとめる
  const byFile = new Map();
  for (const f of loose) {
    const k = f.track + "|" + fileKey(f.url);
    const cur = byFile.get(k);
    if (!cur) byFile.set(k, { f, extra: [] });
    else if ((f.t || 0) >= (cur.f.t || 0)) { cur.extra.push(cur.f); cur.f = f; } else cur.extra.push(f);
  }
  const extraOf = new Map([...byFile.values()].map((x) => [x.f, x.extra]));
  loose.length = 0;
  loose.push(...[...byFile.values()].map((x) => x.f));

  const host = (u) => new URL(u).hostname;
  const used = new Set();
  for (const f of loose.filter((x) => x.track !== "audio")) {
    let audios = [];
    if (f.track === "video") {
      const a = loose
        .filter((x) => x.track === "audio" && !used.has(x) && host(x.url) === host(f.url) && Math.abs((x.t || 0) - (f.t || 0)) <= 30000)
        .sort((x, y) => Math.abs((x.t || 0) - (f.t || 0)) - Math.abs((y.t || 0) - (f.t || 0)))[0];
      if (a) { used.add(a); audios = [a]; }
    }
    units.push({ key: "f:" + fileKey(f.url), videos: [f], audios, extra: [...extraOf.get(f), ...audios.flatMap((x) => extraOf.get(x))], t: f.t || 0 });
  }
  for (const a of loose.filter((x) => x.track === "audio" && !used.has(x))) {
    units.push({ key: "f:" + fileKey(a.url), videos: [], audios: [a], extra: extraOf.get(a), t: a.t || 0 });
  }
  return units.sort((x, y) => x.t - y.t);
}

// mp4 先頭(moov)の tkhd から映像の幅・高さを読む。見つからなければ null
export function parseTkhd(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 4; i + 4 <= bytes.length; i++) {
    if (bytes[i] !== 0x74 || bytes[i + 1] !== 0x6b || bytes[i + 2] !== 0x68 || bytes[i + 3] !== 0x64) continue; // "tkhd"
    const size = dv.getUint32(i - 4);
    const end = i - 4 + size;
    if (size < 84 || end > bytes.length) continue;
    const width = dv.getUint32(end - 8) >>> 16, height = dv.getUint32(end - 4) >>> 16;
    if (width && height) return { width, height };
  }
  return null;
}

// 縦動画でも「720p」のように短辺で呼ぶ
export const shortSide = (w, h) => (w && h ? Math.min(w, h) : h || w || 0);
