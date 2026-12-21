// DASH(.mpd)マニフェストの解析。popup / offscreen / Node のテストから使う(DOMParser に頼らない)

// ---- 最小限の XML パーサー(要素・属性・テキストのみ) ----
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m);

export function parseXml(text) {
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const top = stack[stack.length - 1];
    if (m[1] != null) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const attrs = {};
      for (const a of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1].replace(/^.*:/, "")] = unescape(a[2] ?? a[3]);
      const el = { name: m[3].replace(/^.*:/, ""), attrs, children: [], text: "" };
      top.children.push(el);
      if (!m[5]) stack.push(el);
    } else if (m[6] != null) top.text += unescape(m[6]);
  }
  return root;
}
const kids = (el, name) => (el?.children || []).filter((c) => c.name === name);
const kid = (el, name) => kids(el, name)[0] || null;

// ---- ISO 8601 の期間 "PT1H2M3.5S" → 秒 ----
export function isoDuration(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(String(s || "").trim());
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
}

const resolve = (u, base) => new URL(u, base).href;
// 親から子へ BaseURL を積み重ねる
const baseOf = (el, base) => { const b = kid(el, "BaseURL"); return b ? resolve(b.text.trim(), base) : base; };

// $RepresentationID$ / $Number%05d$ / $Time$ / $Bandwidth$
function fill(tpl, v) {
  return tpl.replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?\$|\$\$/g, (m, k, w) => {
    if (m === "$$") return "$";
    const s = String(v[k] ?? "");
    return w ? s.padStart(+w, "0") : s;
  });
}

// SegmentTemplate は Period / AdaptationSet / Representation のどこにでも書けるので属性を重ねる
const tplOf = (el) => { const t = kid(el, "SegmentTemplate"); return t ? { attrs: t.attrs, timeline: kid(t, "SegmentTimeline") } : null; };
const merge = (a, b) => (a || b ? { attrs: { ...(a?.attrs || {}), ...(b?.attrs || {}) }, timeline: b?.timeline || a?.timeline || null } : null);

const range = (s) => { if (!s) return null; const [x, y] = s.split("-").map(Number); return [x, y]; };

function segmentsOf(rep, as, period, base, periodDur) {
  const vars = { RepresentationID: rep.attrs.id || "", Bandwidth: rep.attrs.bandwidth || "" };
  const t = merge(merge(tplOf(period), tplOf(as)), tplOf(rep));
  if (t && t.attrs.media) {
    const timescale = +t.attrs.timescale || 1;
    const start = t.attrs.startNumber != null ? +t.attrs.startNumber : 1;
    const init = t.attrs.initialization ? { url: resolve(fill(t.attrs.initialization, vars), base), range: null } : null;
    const segs = [];
    if (t.timeline) {
      let time = 0, n = start;
      const end = periodDur ? periodDur * timescale + (+t.attrs.presentationTimeOffset || 0) : Infinity;
      for (const s of kids(t.timeline, "S")) {
        if (s.attrs.t != null) time = +s.attrs.t;
        const d = +s.attrs.d;
        let r = +s.attrs.r || 0;
        if (r < 0) r = Number.isFinite(end) ? Math.ceil((end - time) / d) - 1 : 0;
        for (let i = 0; i <= r && segs.length < 100000; i++) {
          segs.push({ url: resolve(fill(t.attrs.media, { ...vars, Number: n, Time: time }), base), range: null, dur: d / timescale });
          time += d;
          n++;
        }
      }
    } else if (t.attrs.duration) {
      const d = +t.attrs.duration / timescale;
      const count = periodDur ? Math.ceil(periodDur / d - 1e-6) : 0;
      for (let i = 0; i < count && i < 100000; i++) {
        segs.push({ url: resolve(fill(t.attrs.media, { ...vars, Number: start + i, Time: i * +t.attrs.duration }), base), range: null, dur: d });
      }
    }
    return { init, segs };
  }
  const list = kid(rep, "SegmentList") || kid(as, "SegmentList");
  if (list) {
    const ini = kid(list, "Initialization");
    const init = ini ? { url: resolve(ini.attrs.sourceURL || "", base), range: range(ini.attrs.range) } : null;
    const segs = kids(list, "SegmentURL").map((s) => ({
      url: resolve(s.attrs.media || "", base), range: range(s.attrs.mediaRange), dur: 0,
    }));
    return { init, segs };
  }
  // SegmentBase / 指定なし → BaseURL が1つのファイル全体
  return { init: null, segs: [], file: base };
}

const codecName = (c) => {
  c = String(c || "").toLowerCase();
  if (/^av01/.test(c)) return "AV1";
  if (/^vp0?9/.test(c)) return "VP9";
  if (/^(hvc1|hev1)/.test(c)) return "HEVC";
  if (/^(avc|h264)/.test(c)) return "H.264";
  if (/^mp4a/.test(c)) return "AAC";
  if (/^(ac-3|ec-3)/.test(c)) return "Dolby";
  if (/^opus/.test(c)) return "Opus";
  return c.split(".")[0].toUpperCase();
};

// MPD → { live, duration, drm, videos[], audios[], texts[] }
// 各 rep: { id, kind, width, height, bandwidth, codec, lang, label, init, segs, file }
export function parseMpd(text, url) {
  const doc = parseXml(text);
  const mpd = kid(doc, "MPD");
  if (!mpd) throw new Error("MPD ではありません");
  const live = mpd.attrs.type === "dynamic";
  const period = kid(mpd, "Period");
  if (!period) throw new Error("Period がありません");
  const duration = isoDuration(period.attrs.duration) || isoDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = baseOf(mpd, url);
  const pBase = baseOf(period, mpdBase);
  const out = { live, duration, drm: false, videos: [], audios: [], texts: [] };
  for (const as of kids(period, "AdaptationSet")) {
    const asBase = baseOf(as, pBase);
    const drm = kids(as, "ContentProtection").length > 0;
    for (const rep of kids(as, "Representation")) {
      const a = { ...as.attrs, ...rep.attrs };
      const mime = a.mimeType || "";
      const type = as.attrs.contentType || mime.split("/")[0];
      const kind = type === "audio" ? "audio" : type === "text" || /vtt|ttml|stpp|wvtt/.test(mime + (a.codecs || "")) ? "text" : type === "video" ? "video" : null;
      if (!kind) continue;
      if (drm || kids(rep, "ContentProtection").length) out.drm = true;
      const role = kid(as, "Role")?.attrs.value || "";
      const label = kid(as, "Label")?.text?.trim() || "";
      const base = baseOf(rep, asBase);
      const s = segmentsOf(rep, as, period, base, duration);
      const item = {
        id: rep.attrs.id || "", kind, mime,
        width: +a.width || 0, height: +a.height || 0, bandwidth: +a.bandwidth || 0,
        codec: kind === "text" ? (/ttml|stpp/.test(mime + (a.codecs || "")) ? "TTML" : "WebVTT") : codecName(a.codecs),
        lang: a.lang || "", label: label || role, ...s,
      };
      out[kind === "video" ? "videos" : kind === "audio" ? "audios" : "texts"].push(item);
    }
  }
  out.videos.sort((x, y) => y.width * y.height - x.width * x.height || y.bandwidth - x.bandwidth);
  out.audios.sort((x, y) => y.bandwidth - x.bandwidth);
  return out;
}

// rep から取得するものの一覧(init → 各セグメント)。単一ファイルなら file
export const repParts = (rep) => (rep.file ? [] : [...(rep.init ? [rep.init] : []), ...rep.segs]);
