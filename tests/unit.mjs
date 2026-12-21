import assert from "node:assert/strict";
import http from "node:http";
const R = new URL("../", import.meta.url).href;
const hls = await import(R + "hls.js");
const det = await import(R + "detect.js");
const net = await import(R + "net.js");
let n = 0; const ok = (name) => console.log("✓", name, ++n);

// ---- master + audio groups ----
const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="日本語",LANGUAGE="ja",URI="audio/ja.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e",AUDIO="aud"
v360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028",AUDIO="aud"
v1080.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframe.m3u8"
`;
const base = "https://cdn.example.com/x/master.m3u8?tok=1";
const vs = hls.parseMaster(master, base);
assert.equal(vs.length, 2); assert.equal(vs[0].height, 1080); assert.equal(vs[0].audio, "aud");
const g = hls.parseAudioGroups(master, base);
const a = hls.pickAudio(g, "aud");
assert.equal(a.url, "https://cdn.example.com/x/audio/en.m3u8"); ok("audio default picked");
// muxed default (no URI) -> null
const g2 = hls.parseAudioGroups(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="main",DEFAULT=YES\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="dub",URI="dub.m3u8"`, base);
assert.equal(hls.pickAudio(g2, "a"), null); ok("muxed default -> null");
assert.equal(hls.pickAudio(g, "none"), null); ok("no group -> null");
// no DEFAULT, falls back to first with URI
const g3 = hls.parseAudioGroups(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="x",URI="x.m3u8"`, base);
assert.equal(hls.pickAudio(g3, "a").name, "x"); ok("fallback first");

// ---- byterange ----
const media = `#EXTM3U
#EXT-X-MAP:URI="main.mp4",BYTERANGE="720@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@720
main.mp4
#EXTINF:4.0,
#EXT-X-BYTERANGE:500
main.mp4
#EXTINF:2.5,
seg3.mp4
#EXT-X-ENDLIST`;
const m = hls.parseMedia(media, base);
assert.deepEqual(m.init.range, [0, 719]);
assert.deepEqual(m.segs[0].range, [720, 1719]);
assert.deepEqual(m.segs[1].range, [1720, 2219]);
assert.equal(m.segs[2].range, null);
assert.equal(m.duration, 10.5); assert.equal(m.live, false); ok("byterange parse");
assert.equal(hls.parseMedia("#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\n#EXTINF:1,\na.ts", base).encrypted, true); ok("encrypted flag");

// ---- classify ----
const H = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));
const efg = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const igV = `https://instagram.fnrt3-1.fna.fbcdn.net/o1/v/t16/f2/m86/AQabc.mp4?stp=x&efg=${efg({ vencode_tag: "ig-xpvds.clips.igwww-C3.dash_r2evevp9-r1gen2vp9_q90", xpv_asset_id: 1792 })}&_nc_ht=x&oh=00_A&oe=6&bytestart=0&byteend=1234`;
const igA = `https://instagram.fnrt3-1.fna.fbcdn.net/o1/v/t16/f2/m69/AQdef.mp4?efg=${efg({ vencode_tag: "dash_ln_heaac_vbr3_audio", xpv_asset_id: 1792 })}&oh=1&bytestart=5000&byteend=9000`;
const cv = det.classify({ url: igV, type: "xmlhttprequest", statusCode: 200, responseHeaders: H({ "Content-Type": "video/mp4" }) });
assert.equal(cv.kind, "file"); assert.equal(cv.track, "video"); assert.equal(cv.asset, "1792");
assert.ok(!cv.url.includes("bytestart") && !cv.url.includes("byteend") && cv.url.includes("oh=00_A")); ok("instagram video");
const ca = det.classify({ url: igA, type: "xmlhttprequest", statusCode: 200, responseHeaders: H({ "Content-Type": "video/mp4" }) });
assert.equal(ca.track, "audio"); assert.equal(ca.asset, "1792"); ok("instagram audio");
const igP = `https://scontent.cdninstagram.com/v/t50/abc.mp4?efg=${efg({ vencode_tag: "vts_vod_urlgen.clips.c2.720.baseline" })}`;
assert.equal(det.classify({ url: igP, type: "media", statusCode: 206, responseHeaders: H({ "content-type": "video/mp4" }) }).track, "av"); ok("instagram progressive");
assert.equal(det.classify({ url: "https://x.com/a/playlist?f=hls", type: "xmlhttprequest", statusCode: 200, responseHeaders: H({ "content-type": "application/vnd.apple.mpegurl; charset=utf-8" }) }).kind, "hls"); ok("m3u8 by content-type");
assert.equal(det.classify({ url: "https://x.com/seg1.ts", type: "xmlhttprequest", statusCode: 200, responseHeaders: H({ "content-type": "video/mp2t" }) }), null); ok("ts skipped");
assert.equal(det.classify({ url: "https://x.com/v/seg-5.m4s", type: "xmlhttprequest", statusCode: 206, responseHeaders: H({ "content-type": "video/mp4", "content-range": "bytes 0-9/99999999" }) }), null); ok("m4s skipped");
assert.equal(det.classify({ url: "https://x.com/v/chunk.mp4", type: "xmlhttprequest", statusCode: 200, responseHeaders: H({ "content-type": "video/mp4", "content-length": "800000" }) }), null); ok("xhr 200 small skipped");
const big = det.classify({ url: "https://x.com/v/file.mp4", type: "xmlhttprequest", statusCode: 206, responseHeaders: H({ "content-type": "video/mp4", "content-range": "bytes 0-999/50000000" }) });
assert.equal(big.total, 50000000); ok("xhr 206 big detected");
const media1 = det.classify({ url: "https://v16.tiktokcdn.com/abc/video/?a=1", type: "media", statusCode: 206, responseHeaders: H({ "content-type": "video/mp4", "content-range": "bytes 0-1/5242880" }) });
assert.equal(media1.kind, "file"); ok("media element src");
assert.equal(det.classify({ url: "https://x.com/a.mp4", type: "media", statusCode: 200, responseHeaders: H({ "content-type": "application/octet-stream" }) }).kind, "file"); ok("octet-stream media");
assert.equal(det.classify({ url: "https://x.com/a.js", type: "xmlhttprequest", statusCode: 200, responseHeaders: H({ "content-type": "text/javascript" }) }), null); ok("non media");
assert.equal(det.classify({ url: "https://x.com/a.mp4", type: "media", statusCode: 302, responseHeaders: H({ "content-type": "video/mp4" }) }), null); ok("redirect skipped");

// ---- groupFiles ----
const t0 = 1000;
const units = det.groupFiles([
  { ...cv, t: t0 }, { ...ca, t: t0 + 1 },
  { ...cv, url: cv.url + "&q=hi", t: t0 + 2 },
  { kind: "file", url: "https://a.com/v1.mp4", track: "video", asset: null, t: t0 },
  { kind: "file", url: "https://a.com/a1.mp4", track: "audio", asset: null, t: t0 + 500 },
  { kind: "file", url: "https://a.com/a2.mp4", track: "audio", asset: null, t: t0 + 90000 },
  { kind: "file", url: "https://b.com/p.mp4", track: "av", asset: null, t: t0 + 3 },
]);
const ig = units.find((u) => u.key === "a:1792");
assert.equal(ig.videos.length, 2); assert.equal(ig.audios.length, 1);
const v1 = units.find((u) => u.key === "f:a.com/v1.mp4");
assert.equal(v1.audios[0].url, "https://a.com/a1.mp4");
assert.ok(units.find((u) => u.key === "f:a.com/a2.mp4" && !u.videos.length));
assert.ok(units.find((u) => u.key === "f:b.com/p.mp4" && !u.audios.length));
assert.equal(units.length, 4); ok("groupFiles");

// ---- net: range / resume / retry ----
const body = Buffer.alloc(300000, 0); for (let i = 0; i < body.length; i++) body[i] = i % 251;
let hits = { flaky: 0, e500: 0 };
const srv = http.createServer((req, res) => {
  const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
  if (req.url.startsWith("/e404")) { res.writeHead(404); return res.end(); }
  if (req.url.startsWith("/e500")) { if (hits.e500++ < 2) { res.writeHead(503); return res.end(); } }
  const start = r ? +r[1] : 0, end = r && r[2] ? +r[2] : body.length - 1;
  const slice = body.subarray(start, end + 1);
  const norange = req.url.startsWith("/norange");
  if (r && !norange) res.writeHead(206, { "content-range": `bytes ${start}-${end}/${body.length}`, "content-length": slice.length });
  else res.writeHead(200, { "content-length": body.length });
  const out = r && !norange ? slice : body;
  if (req.url.startsWith("/flaky") && hits.flaky++ === 0) { res.write(out.subarray(0, 100000)); return setTimeout(() => res.destroy(), 20); }
  res.end(out);
});
await new Promise((r) => srv.listen(0, r));
const U = `http://127.0.0.1:${srv.address().port}`;
assert.equal(await net.probeSize(U + "/f"), body.length); ok("probeSize 206");
assert.equal(await net.probeSize(U + "/norange"), body.length); ok("probeSize 200");
const b = await net.getBlob(U + "/f", { range: [10, 19] });
assert.deepEqual(Buffer.from(await b.arrayBuffer()), body.subarray(10, 20)); ok("getBlob range");
const b2 = await net.getBlob(U + "/norange", { range: [10, 19] });
assert.deepEqual(Buffer.from(await b2.arrayBuffer()), body.subarray(10, 20)); ok("getBlob range ignored by server -> sliced");
assert.equal((await net.fetchPrefix(U + "/norange", 5000)).size, 5000); ok("fetchPrefix");
await assert.rejects(net.getBlob(U + "/e404"), /HTTP 404/); ok("404 no retry");
assert.equal((await net.getBlob(U + "/e500")).size, body.length); ok("503 retried");
class W { constructor() { this.parts = []; } async write(v) { this.parts.push(Buffer.from(v)); } async truncate() { this.parts = []; } async seek() {} get buf() { return Buffer.concat(this.parts); } }
const w = new W(); let last;
await net.streamToWritable(U + "/flaky", w, { onBytes: (a, t) => (last = [a, t]) });
assert.deepEqual(w.buf, body); assert.deepEqual(last, [body.length, body.length]); ok("stream resume after disconnect");
srv.close();
console.log("ALL PASSED", n);
