import assert from "node:assert/strict";
const d = await import(new URL("../dash.js", import.meta.url).href);

// SegmentTemplate + SegmentTimeline(よくある形)
const mpd1 = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT0H0M10.000S">
  <BaseURL>https://cdn.example.com/v/</BaseURL>
  <Period>
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true">
      <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number%03d$.m4s" startNumber="1">
        <SegmentTimeline><S t="0" d="4000" r="1"/><S d="2000"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="720" bandwidth="2500000" width="1280" height="720" codecs="avc1.64001f"/>
      <Representation id="1080" bandwidth="5000000" width="1920" height="1080" codecs="hvc1.1.6.L120"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="ja">
      <SegmentTemplate timescale="48000" duration="192000" initialization="a/init.mp4" media="a/$Time$.m4s"/>
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
    <AdaptationSet mimeType="text/vtt" lang="en"><Label>English</Label>
      <Representation id="sub" bandwidth="100"><BaseURL>subs/en.vtt</BaseURL></Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
const r1 = d.parseMpd(mpd1, "https://site.example/watch/manifest.mpd");
assert.equal(r1.duration, 10); assert.equal(r1.live, false); assert.equal(r1.drm, false);
assert.equal(r1.videos[0].id, "1080"); assert.equal(r1.videos[0].codec, "HEVC");
assert.equal(r1.videos[0].init.url, "https://cdn.example.com/v/1080/init.mp4");
assert.deepEqual(r1.videos[0].segs.map((s) => s.url.split("/").pop()), ["seg-001.m4s", "seg-002.m4s", "seg-003.m4s"]);
assert.equal(r1.audios[0].segs.length, 3); // 10秒 / 4秒 → 3
assert.equal(r1.audios[0].segs[1].url, "https://cdn.example.com/v/a/192000.m4s");
assert.equal(r1.audios[0].lang, "ja");
assert.equal(r1.texts[0].file, "https://cdn.example.com/v/subs/en.vtt"); assert.equal(r1.texts[0].label, "English");
console.log("✓ SegmentTemplate / Timeline / duration / 字幕");

// SegmentBase(1ファイル)と DRM
const mpd2 = `<MPD type="static" mediaPresentationDuration="PT1M"><Period>
<AdaptationSet contentType="video"><ContentProtection schemeIdUri="urn:uuid:edef8ba9"/>
<Representation id="v" bandwidth="1" width="640" height="360" mimeType="video/mp4"><BaseURL>v.mp4?a=1&amp;b=2</BaseURL><SegmentBase indexRange="800-900"/></Representation>
</AdaptationSet></Period></MPD>`;
const r2 = d.parseMpd(mpd2, "https://x.example/m.mpd");
assert.equal(r2.drm, true); assert.equal(r2.videos[0].file, "https://x.example/v.mp4?a=1&b=2"); assert.deepEqual(d.repParts(r2.videos[0]), []);
console.log("✓ SegmentBase(単一ファイル)・DRM 判定・実体参照");

// SegmentList とライブ
const mpd3 = `<MPD type="dynamic"><Period><AdaptationSet mimeType="video/mp4"><Representation id="x" bandwidth="1">
<SegmentList><Initialization sourceURL="f.mp4" range="0-99"/><SegmentURL media="f.mp4" mediaRange="100-199"/><SegmentURL media="f.mp4" mediaRange="200-299"/></SegmentList>
</Representation></AdaptationSet></Period></MPD>`;
const r3 = d.parseMpd(mpd3, "https://x.example/live.mpd");
assert.equal(r3.live, true); assert.deepEqual(r3.videos[0].init.range, [0, 99]); assert.deepEqual(r3.videos[0].segs[1].range, [200, 299]);
assert.equal(d.repParts(r3.videos[0]).length, 3);
console.log("✓ SegmentList・ライブ判定");
assert.equal(d.isoDuration("PT1H2M3.5S"), 3723.5);
console.log("DASH PASSED");
