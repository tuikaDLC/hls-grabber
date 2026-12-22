import assert from "node:assert/strict";
const det = await import(new URL("../detect.js", import.meta.url).href);
const efg = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const u = `https://instagram.fnrt3-1.fna.fbcdn.net/o1/v/t2/f2/m86/X.mp4?efg=${efg({ vencode_tag: "ig-xpvds.clips.igwww-C3.dash_r2evevp9-r1gen2vp9_q90", bitrate: 1419554, duration_s: 25, xpv_asset_id: 123 })}&bytestart=818&byteend=921`;
const e = det.classify({ url: u, type: "xmlhttprequest", statusCode: 206, responseHeaders: [{ name: "content-type", value: "video/mp4" }] });
assert.equal(e.bitrate, 1419554); assert.equal(e.dur, 25); assert.equal(e.track, "video"); assert.equal(e.asset, "123");
const a = det.classify({ url: u.replace("r2evevp9-r1gen2vp9_q90", "ln_heaac_vbr3_audio").replace(/efg=[^&]+/, "efg=" + efg({ vencode_tag: "ig-xpvds.clips.igwww-C3.dash_ln_heaac_vbr3_audio", bitrate: 68630, xpv_asset_id: 123 })), type: "xmlhttprequest", statusCode: 206, responseHeaders: [] });
assert.equal(a.track, "audio");
// tkhd synthetic: 4 bytes junk + box(92)
const buf = new Uint8Array(4 + 92); const dv = new DataView(buf.buffer);
dv.setUint32(4, 92); buf.set([0x74, 0x6b, 0x68, 0x64], 8);
dv.setUint32(4 + 92 - 8, 720 << 16); dv.setUint32(4 + 92 - 4, 1280 << 16);
assert.deepEqual(det.parseTkhd(buf), { width: 720, height: 1280 });
assert.equal(det.parseTkhd(new Uint8Array(50)), null);
assert.equal(det.shortSide(720, 1280), 720); assert.equal(det.shortSide(1920, 1080), 1080);
const pv = det.classify({ url: u.replace(/efg=[^&]+/, "efg=" + efg({ vencode_tag: "xpv_progressive.INSTAGRAM.CLIPS.C3.720.dash_baseline_1_v1", xpv_asset_id: 123 })), type: "xmlhttprequest", statusCode: 206, responseHeaders: [] });
assert.equal(pv.track, "av");
console.log("T2 PASSED");
{
  const H = [{ name: "content-type", value: "video/mp4" }];
  assert.equal(det.classify({ url: "https://rr3---sn-x.googlevideo.com/videoplayback?itag=137", type: "media", statusCode: 206, responseHeaders: [...H, { name: "content-range", value: "bytes 0-9/99999999" }] }), null);
  const tw = det.classify({ url: "https://video.twimg.com/ext_tw_video/1870000000000000001/pu/pl/abc.m3u8?tag=12", type: "xmlhttprequest", statusCode: 200, responseHeaders: [] });
  assert.equal(tw.kind, "hls"); assert.equal(tw.asset, "tw1870000000000000001");
  const tw2 = det.classify({ url: "https://video.twimg.com/amplify_video/42/vid/avc1/1280x720/x.mp4", type: "media", statusCode: 206, responseHeaders: [...H, { name: "content-range", value: "bytes 0-1/5000000" }] });
  assert.equal(tw2.asset, "tw42");
  console.log("T3 PASSED (YouTube除外・Xのメディア ID)");
}

// 重複まとめ
{
  const H = [{ name: "content-type", value: "video/mp4" }, { name: "content-range", value: "bytes 0-9/9999999" }];
  const c = (url) => det.classify({ url, type: "xmlhttprequest", statusCode: 206, responseHeaders: H });
  // 範囲指定パラメーターは外す
  assert.equal(c("https://cdn.a/v/abc.mp4?range=0-1000&token=x").url, "https://cdn.a/v/abc.mp4?token=x");
  assert.equal(c("https://cdn.a/v/abc.mp4?_=1734567890123").url, "https://cdn.a/v/abc.mp4");
  // トークン違い・CDN ホスト違いは同じファイル、id 違いは別ファイル
  const long = "/video/tos/alisg/0123456789abcdef0123456789abcdef/v.mp4";
  assert.equal(det.fileKey("https://v16.x.com" + long + "?expires=1&signature=aaa"), det.fileKey("https://v19.x.com" + long + "?expires=2&signature=bbb"));
  assert.notEqual(det.fileKey("https://a.b/play.php?id=12&token=zz"), det.fileKey("https://a.b/play.php?id=13&token=zz"));
  assert.equal(det.fileKey("https://a.b/play.php?id=12&token=zz"), det.fileKey("https://a.b/play.php?token=yy&id=12"));
  assert.notEqual(det.logicalKey({ kind: "hls", url: "https://a.b/p.m3u8?vid=1" }), det.logicalKey({ kind: "hls", url: "https://a.b/p.m3u8?vid=2" }));
  assert.equal(det.logicalKey({ kind: "hls", url: "https://a.b/p.m3u8?token=1" }), det.logicalKey({ kind: "hls", url: "https://a.b/p.m3u8?token=2" }));
  // groupFiles: 同じファイルは1件(新しいものが代表、古いものは extra)
  const f = (url, t, track = "av") => ({ kind: "file", url, track, asset: null, t });
  const us = det.groupFiles([f("https://v16.x.com" + long + "?s=1", 1), f("https://v19.x.com" + long + "?s=2", 5), f("https://a.b/other.mp4", 3)]);
  assert.equal(us.length, 2);
  const u = us.find((x) => x.videos[0].url.includes("v19"));
  assert.equal(u.extra.length, 1);
  console.log("T4 PASSED (重複まとめ)");
}

// 小さすぎる音声(効果音)は拾わない
{
  const r = (total) => det.classify({ url: "https://www.youtube.com/s/search/audio/open.mp3", type: "media", statusCode: 206, responseHeaders: [{ name: "content-type", value: "audio/mpeg" }, { name: "content-range", value: `bytes 0-1/${total}` }] });
  assert.equal(r(9000), null);
  assert.equal(r(5 * 1024 * 1024).kind, "file");
  // 失敗応答の m3u8 は拾わない / v= は動画の ID として区別する
  assert.equal(det.classify({ url: "https://a.b/x.m3u8", type: "xmlhttprequest", statusCode: 404, responseHeaders: [] }), null);
  assert.notEqual(det.fileKey("https://a.b/watch.php?v=aaa"), det.fileKey("https://a.b/watch.php?v=bbb"));
  assert.equal(det.unitKey({ kind: "hls", url: "https://video.twimg.com/ext_tw_video/9/pu/pl/a.m3u8", asset: "tw9" }), "a:tw9");
  console.log("T5 PASSED (効果音を除外・失敗応答・v= の区別)");
}
