// 対応サービスのページ内(MAIN world)で動く。ページ埋め込みデータと API 応答から
// 動画の画質一覧・投稿者・本文・サムネを読み取り、page-relay.js 経由で background に送る。
// プレイヤーは表示サイズに合う画質しか読み込まないので、通信の検出だけでは最高画質がわからないため。
//
// 送る情報: { asset, service, standalone, user, caption, duration, thumb,
//             reps: [{ url, kind: "video"|"audio"|"av", width, height, bandwidth, codec }] }
//   asset      … 通信で検出した動画と突き合わせる ID
//   standalone … 通信で見つかっていなくても一覧に出してよい(ページの主役の動画)
(() => {
  if (window.__hlsGrabberHooked) return;
  window.__hlsGrabberHooked = true;
  const host = location.hostname;
  const sent = new Set();

  const post = (info) => {
    if (!info || !info.reps?.length || sent.has(info.asset)) return;
    sent.add(info.asset);
    window.postMessage({ __hlsGrabber: "media", info }, location.origin);
  };
  const efgOf = (u) => {
    try {
      const e = new URL(u).searchParams.get("efg").replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(atob(e + "=".repeat((4 - (e.length % 4)) % 4)));
    } catch { return null; }
  };
  const codecName = (c) => {
    c = String(c || "").toLowerCase();
    if (/^av01|av1/.test(c)) return "AV1";
    if (/^vp0?9/.test(c)) return "VP9";
    if (/^(hvc1|hev1)|h265|hevc|bytevc1/.test(c)) return "HEVC";
    if (/^avc|h264/.test(c)) return "H.264";
    return "";
  };
  const isoDur = (s) => {
    const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/.exec(s || "");
    return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
  };
  const clean = (s, n = 200) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

  // DASH マニフェスト(XML) → reps
  function mpdReps(xmlText) {
    const xml = new DOMParser().parseFromString(xmlText, "application/xml");
    const reps = [...xml.querySelectorAll("Representation")].map((r) => {
      const url = r.querySelector("BaseURL")?.textContent?.trim();
      if (!url || !/^https:/.test(url)) return null;
      const mime = r.getAttribute("mimeType") || r.parentElement?.getAttribute("mimeType") || "";
      return {
        url, kind: mime.startsWith("audio") ? "audio" : "video",
        width: +r.getAttribute("width") || 0, height: +r.getAttribute("height") || 0,
        bandwidth: +r.getAttribute("bandwidth") || 0,
        codec: codecName(r.getAttribute("codecs") || r.parentElement?.getAttribute("codecs")),
      };
    }).filter(Boolean);
    return { reps, duration: isoDur(xml.documentElement?.getAttribute("mediaPresentationDuration")) };
  }
  const metaAsset = (reps) => {
    const id = reps.map((r) => efgOf(r.url)?.xpv_asset_id).find((x) => x != null);
    return id == null ? null : String(id);
  };

  // ---------- Instagram / Threads(投稿アイテム) ----------
  function fromIgItem(it, service) {
    let reps = [], duration = +it.video_duration || 0;
    if (typeof it.video_dash_manifest === "string" && it.video_dash_manifest.includes("<MPD")) {
      const m = mpdReps(it.video_dash_manifest);
      reps = m.reps;
      duration ||= m.duration;
    }
    // 音声込みの単体 mp4(DASH が無い投稿や互換性重視の選択肢として)
    for (const v of it.video_versions || []) {
      if (v?.url && !reps.some((r) => r.url === v.url)) reps.push({ url: v.url, kind: "av", width: +v.width || 0, height: +v.height || 0, bandwidth: 0, codec: "H.264" });
    }
    const asset = metaAsset(reps);
    if (!asset) return null;
    const cands = (it.image_versions2?.candidates || []).slice().sort((a, b) => a.width - b.width);
    return {
      asset, service, code: String(it.code || ""),
      user: clean(it.user?.username || it.owner?.username, 60),
      caption: clean(it.caption?.text),
      duration,
      thumb: (cands.find((c) => c.width >= 320) || cands[0])?.url || "",
      reps: dedupeAv(reps),
    };
  }
  // 同じ URL の音声込み mp4 が複数並ぶ(type 101/102/103)ので1つにする
  const dedupeAv = (reps) => {
    const seen = new Set();
    return reps.filter((r) => {
      const k = r.kind === "av" ? new URL(r.url).pathname : r.url;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  // ---------- Facebook(動画オブジェクト) ----------
  function fromFbVideo(v) {
    const f = v.videoDeliveryLegacyFields || {};
    let reps = [], duration = +v.length_in_second || 0;
    if (typeof f.dash_manifest_xml_string === "string" && f.dash_manifest_xml_string.includes("<MPD")) {
      const m = mpdReps(f.dash_manifest_xml_string);
      reps = m.reps;
      duration ||= m.duration;
    }
    for (const [u, h] of [[f.browser_native_hd_url, 720], [f.browser_native_sd_url, 360]]) {
      if (u) reps.push({ url: u, kind: "av", width: 0, height: h, bandwidth: 0, codec: "H.264" });
    }
    const asset = metaAsset(reps);
    if (!asset) return null;
    return {
      asset, service: "facebook",
      user: clean(v.owner?.name, 60),
      caption: clean(v.savable_title?.text || v.title?.text || v.message?.text || v.savable_description?.text),
      duration,
      thumb: v.preferred_thumbnail?.image?.uri || v.thumbnailImage?.uri || "",
      captions: v.captions_url ? [{ url: v.captions_url, lang: "" }] : [],
      reps,
    };
  }

  // ---------- X / Twitter(ツイート) ----------
  const twWH = (u) => { const m = /\/(\d{2,5})x(\d{2,5})\//.exec(u); return m ? [+m[1], +m[2]] : [0, 0]; };
  function fromTwMedia(media, tweet) {
    const vi = media?.video_info;
    if (!vi?.variants || !media.id_str) return null;
    const reps = vi.variants.filter((v) => v.content_type === "video/mp4" && v.url).map((v) => {
      const [w, h] = twWH(v.url);
      return { url: v.url, kind: "av", width: w, height: h, bandwidth: +v.bitrate || 0, codec: /\/hevc\//.test(v.url) ? "HEVC" : "H.264" };
    });
    const user = tweet?.core?.user_results?.result;
    return {
      asset: "tw" + media.id_str, service: "x",
      user: clean(user?.core?.screen_name || user?.legacy?.screen_name, 60),
      caption: clean((tweet?.legacy?.full_text || "").replace(/https:\/\/t\.co\/\S+/g, "")),
      duration: (+vi.duration_millis || 0) / 1000,
      thumb: media.media_url_https || "",
      reps,
    };
  }

  // ---------- TikTok(itemStruct) ----------
  function fromTiktok(item) {
    const v = item.video;
    if (!v || !item.id) return null;
    const reps = [];
    for (const b of v.bitrateInfo || []) {
      const p = b.PlayAddr || {};
      const url = (p.UrlList || [])[0];
      if (url) reps.push({ url, kind: "av", width: +p.Width || 0, height: +p.Height || 0, bandwidth: +b.Bitrate || 0, codec: codecName(b.CodecType) });
    }
    if (!reps.length && v.playAddr) reps.push({ url: v.playAddr, kind: "av", width: +v.width || 0, height: +v.height || 0, bandwidth: +v.bitrate || 0, codec: codecName(v.codecType) });
    return {
      asset: "tt" + item.id, service: "tiktok",
      standalone: location.pathname.includes("/video/" + item.id),
      user: clean(item.author?.uniqueId || item.author, 60),
      caption: clean(item.desc),
      duration: +v.duration || 0,
      thumb: v.cover || v.originCover || "",
      reps,
    };
  }

  // ---------- ビリビリ(playinfo) ----------
  function fromBili(dash, durationMs) {
    const st = window.__INITIAL_STATE__ || {};
    const vd = st.videoData || {};
    const conv = (x, kind) => ({
      url: x.baseUrl || x.base_url, kind,
      width: +x.width || 0, height: +x.height || 0, bandwidth: +x.bandwidth || 0, codec: kind === "video" ? codecName(x.codecs) : "",
    });
    const reps = [...(dash.video || []).map((x) => conv(x, "video")), ...(dash.audio || []).map((x) => conv(x, "audio"))].filter((r) => r.url);
    const p = st.p || 1;
    const page = (vd.pages || []).find((x) => x.page === p);
    return {
      asset: "bili" + (vd.bvid || location.pathname) + ":" + (page?.cid || vd.cid || ""), service: "bilibili", standalone: true,
      user: clean(vd.owner?.name, 60),
      caption: clean(vd.title + (vd.pages?.length > 1 && page ? " " + page.part : "")),
      duration: (durationMs || 0) / 1000 || +dash.duration || 0,
      thumb: vd.pic ? vd.pic.replace(/^http:/, "https:") : "",
      reps,
    };
  }

  // ---------- JSON を歩いてサービスごとの動画を探す ----------
  function walk(o, depth, parent) {
    if (!o || typeof o !== "object" || depth > 90) return;
    if (/instagram\.com|threads\.(net|com)/.test(host) && (typeof o.video_dash_manifest === "string" || Array.isArray(o.video_versions)) && (o.code || o.pk || o.id)) {
      try { post(fromIgItem(o, /threads/.test(host) ? "threads" : "instagram")); } catch {}
    }
    if (/facebook\.com/.test(host) && o.videoDeliveryLegacyFields) {
      try { post(fromFbVideo(o)); } catch {}
    }
    if (/(^|\.)(x|twitter)\.com$/.test(host) && o.legacy?.extended_entities?.media) {
      for (const md of o.legacy.extended_entities.media) { try { post(fromTwMedia(md, o)); } catch {} }
    }
    if (/tiktok\.com/.test(host) && o.video && o.author && o.id && (o.video.bitrateInfo || o.video.playAddr)) {
      try { post(fromTiktok(o)); } catch {}
    }
    if (/bilibili\.com/.test(host) && o.dash?.video && Array.isArray(o.dash.video)) {
      try { post(fromBili(o.dash, o.timelength)); } catch {}
    }
    for (const k in o) walk(o[k], depth + 1, o);
  }
  const scan = (data) => walk(data, 0, null);

  function scanText(t) {
    if (typeof t !== "string" || t.length < 20) return;
    if (!/video_dash_manifest|video_versions|videoDeliveryLegacyFields|video_info|bitrateInfo|playAddr|"dash"/.test(t)) return;
    t = t.replace(/^for \(;;\);/, "");
    try { scan(JSON.parse(t)); return; } catch {}
    for (const line of t.split("\n")) { try { scan(JSON.parse(line)); } catch {} } // 複数 JSON を改行区切りで返す応答
  }

  // API 応答(フィードのスクロール・動画の切り替えで届く)
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      // 終わりのないストリーム(text/event-stream)は複製すると溜まり続けるので読まない
      const ct = res.headers.get("content-type") || "";
      if (/json|javascript|text/.test(ct) && !/event-stream/.test(ct)) res.clone().text().then(scanText, () => {});
    } catch {}
    return res;
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", () => {
      try {
        if (this.responseType === "" || this.responseType === "text") scanText(this.responseText);
        else if (this.responseType === "json") scan(this.response);
      } catch {}
    });
    return origSend.apply(this, args);
  };

  // ページに埋め込まれた初期データ(SPA 遷移で追加されるものも拾う)
  const done = new WeakSet();
  let timer = 0;
  const scanPage = () => {
    timer = 0;
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      if (done.has(s)) continue;
      done.add(s);
      scanText(s.textContent);
    }
    if (window.__playinfo__?.data) { try { scan({ x: window.__playinfo__.data }); } catch {} } // ビリビリ
  };
  new MutationObserver(() => { if (!timer) timer = setTimeout(scanPage, 300); })
    .observe(document.documentElement || document, { childList: true, subtree: true });
  document.addEventListener("DOMContentLoaded", scanPage);
  addEventListener("load", scanPage);
})();
