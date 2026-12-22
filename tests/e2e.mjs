// 本物のブラウザに拡張機能を読み込んで、検出 → 解析 → ダウンロード → 変換 → 保存 を通しで確かめる。
//   npm run e2e
// Chromium 系ブラウザ(Edge / Chromium / Chrome for Testing)が必要。環境変数 BROWSER で実行ファイルを指定できる。
// 公開されているテスト用の配信を実際にダウンロードするので、ネットワーク接続が必要。
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, statSync, existsSync, openSync, readSync, closeSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import assert from "node:assert/strict";

// 既定はこのリポジトリ。EXT_DIR を指定すると、そのフォルダ(配布 zip を展開したものなど)を試す
const EXT = process.env.EXT_DIR ? resolve(process.env.EXT_DIR) : resolve(fileURLToPath(new URL("..", import.meta.url)));
const BROWSER = process.env.BROWSER || [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].find((p) => existsSync(p));
if (!BROWSER) { console.error("ブラウザが見つかりません。環境変数 BROWSER で指定してください"); process.exit(2); }

// テストに使う公開配信
const CASES = [
  { name: "HLS(TS・音声込み)→ MP4 変換", url: "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8", pick: "lowest", mp4: true, expect: "mp4" },
  { name: "DASH(映像と音声が別)→ 結合", url: "https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd", pick: "lowest", mp4: false, expect: "mp4" },
];
const only = process.argv[2];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = mkdtempSync(join(tmpdir(), "hg-e2e-"));
const dlDir = join(profile, "downloads");
mkdirSync(join(profile, "Default"), { recursive: true });
mkdirSync(dlDir);
// 保存先を一時フォルダにする(利用者のダウンロードフォルダを汚さない)
writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({
  download: { default_directory: dlDir, prompt_for_download: false, directory_upgrade: true },
  savefile: { default_directory: dlDir },
}));

// 配信を読み込むだけのテスト用ページ
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><title>E2E テスト動画</title><meta property="og:title" content="E2E テスト動画">
<script>fetch(${JSON.stringify(u.searchParams.get("src") || "")}).catch(() => {});</script>ok`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PAGE = `http://127.0.0.1:${server.address().port}/`;

const PORT = 9333 + Math.floor(Math.random() * 500);
const proc = spawn(BROWSER, [
  "--headless=new", `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`,
  `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
  "--disable-features=DisableLoadExtensionCommandLineSwitch",
  "--no-first-run", "--no-default-browser-check", "--mute-audio", "about:blank",
], { stdio: "ignore" });

let ws, seq = 0;
const waiters = new Map();
const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++seq;
  waiters.set(id, { res, rej, method });
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
async function evalIn(sessionId, expression) {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
async function open(url) {
  const { targetId } = await cdp("Target.createTarget", { url });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  await cdp("Runtime.enable", {}, sessionId);
  // 読み込みが終わるまで待つ(拡張機能のページなら chrome.tabs が使えるようになるまで)
  const ext = url.startsWith("chrome-extension://");
  for (let i = 0; i < 60; i++) {
    const ok = await evalIn(sessionId, `document.readyState === "complete" && location.href !== "about:blank"${ext ? ' && typeof chrome !== "undefined" && !!chrome.tabs' : ""}`).catch(() => false);
    if (ok) break;
    await sleep(250);
  }
  return { targetId, sessionId };
}

let failed = false;
try {
  let info;
  for (let i = 0; i < 60 && !info; i++) {
    await sleep(500);
    info = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()).catch(() => null);
  }
  assert.ok(info, "ブラウザに接続できません");
  console.log("ブラウザ:", info.Browser);
  ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    const w = m.id && waiters.get(m.id);
    if (!w) return;
    waiters.delete(m.id);
    m.error ? w.rej(new Error(`${w.method}: ${m.error.message}`)) : w.res(m.result);
  };
  // 保存先はプロフィールの設定(Preferences)で指定済み。CDP の setDownloadBehavior を使うと、
  // ファイル名がランダムな ID に置き換わってしまい、拡張機能が付けた名前を確かめられない

  // 拡張機能の Service Worker が起動するのを待つ
  let extId = "";
  for (let i = 0; i < 40 && !extId; i++) {
    const { targetInfos } = await cdp("Target.getTargets");
    // ブラウザ内蔵の拡張機能にも Service Worker があるので、manifest の名前で自分のものを選ぶ
    for (const t of targetInfos.filter((x) => x.type === "service_worker" && x.url.startsWith("chrome-extension://"))) {
      const { sessionId } = await cdp("Target.attachToTarget", { targetId: t.targetId, flatten: true });
      const name = await evalIn(sessionId, "chrome.runtime.getManifest().name").catch(() => "");
      await cdp("Target.detachFromTarget", { sessionId }).catch(() => {});
      if (name === "HLS Grabber") { extId = new URL(t.url).hostname; break; }
    }
    if (!extId) await sleep(500);
  }
  assert.ok(extId, "拡張機能が読み込まれませんでした(このブラウザは --load-extension に対応していない可能性があります)");
  console.log("✓ 拡張機能を読み込み、Service Worker が起動");

  for (const c of CASES) {
    if (only && !c.name.includes(only)) continue;
    console.log(`\n=== ${c.name} ===`);
    const before = new Set(readdirSync(dlDir));
    const page = await open(PAGE + "?src=" + encodeURIComponent(c.url));
    await sleep(2500);

    // ポップアップを、テスト用ページのタブを対象にして開く
    const probe = await open(`chrome-extension://${extId}/popup.html?tab=0`);
    if (process.env.E2E_DEBUG) console.log("probe:", await evalIn(probe.sessionId, `JSON.stringify({ href: location.href, rs: document.readyState, chrome: typeof chrome, keys: typeof chrome !== "undefined" ? Object.keys(chrome) : [], body: document.body?.innerText.slice(0, 200) })`));
    const tabId = await evalIn(probe.sessionId, `chrome.tabs.query({}).then((ts) => ts.find((t) => (t.url || "").startsWith(${JSON.stringify(PAGE)}) && (t.url || "").includes(${JSON.stringify(encodeURIComponent(c.url))}))?.id)`);
    await cdp("Target.closeTarget", { targetId: probe.targetId });
    assert.ok(tabId, "テスト用ページのタブが見つかりません");
    const detected = await (async () => {
      const p = await open(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
      return { ...p };
    })();
    const pop = detected.sessionId;

    // カードが解析されるまで待つ
    let card;
    for (let i = 0; i < 80; i++) {
      card = await evalIn(pop, `(() => { const c = document.querySelector(".card"); if (!c) return null;
        return { n: document.querySelectorAll(".card").length, chips: [...c.querySelectorAll(".chip")].map((x) => x.textContent), note: c.querySelector(".note").textContent,
          name: c.querySelector(".name").value, opts: [...c.querySelectorAll("select option")].map((o) => o.textContent), disabled: c.querySelector(".primary").disabled,
          dur: c.querySelector(".dur")?.textContent || "", thumb: !!c.querySelector(".thumb img"), src: c.querySelector(".src").textContent }; })()`);
      if (card && card.chips.length && !card.disabled && (card.thumb || i > 50)) break;
      await sleep(500);
    }
    assert.ok(card, "候補のカードが出ません(検出に失敗)");
    console.log("✓ 検出・解析:", JSON.stringify({ 件数: card.n, 名前: card.name, 情報: card.chips, 長さ: card.dur, サムネ: card.thumb, 種別: card.src, 注記: card.note }));
    console.log("  画質の選択肢:", card.opts.join(" | ") || "(1つだけ)");
    assert.equal(card.n, 1, "同じ動画が複数のカードになっています");
    assert.ok(!card.disabled, "保存ボタンが押せません");
    assert.ok(card.chips.length > 0, "解像度などの情報が出ていません");

    // 画質を選び、設定を合わせて保存(前のケースのジョブと取り違えないよう、今ある ID を控える)
    const known = await evalIn(pop, `chrome.storage.session.get("jobs").then((r) => (r.jobs || []).map((j) => j.id))`);
    await evalIn(pop, `(async () => {
      await chrome.storage.local.set({ mp4: ${c.mp4}, notify: false, saveAs: false, folder: "", bySvc: false });
      document.getElementById("mp4").checked = ${c.mp4};
      const sel = document.querySelector(".card select");
      if (sel.options.length) { sel.value = String(${c.pick === "lowest" ? "sel.options.length - 1" : "0"}); sel.dispatchEvent(new Event("change")); }
      document.querySelector(".card .primary").click();
    })()`);

    // ジョブの完了を待つ
    let job, last = "";
    const t0 = Date.now();
    while (Date.now() - t0 < 300000) {
      job = await evalIn(pop, `chrome.storage.session.get("jobs").then((r) => (r.jobs || []).find((j) => !${JSON.stringify("__KNOWN__")}.includes(j.id)) || null)`.replace('"__KNOWN__"', JSON.stringify(known)));
      if (job && job.text !== last) { last = job.text; process.stdout.write(`\r  ${job.state}: ${String(job.text).slice(0, 70).padEnd(70)}`); }
      if (job && (job.state === "done" || job.state === "error")) break;
      await sleep(700);
    }
    process.stdout.write("\n");
    assert.ok(job, "ジョブが作られていません");
    assert.equal(job.state, "done", "保存に失敗: " + job.text);

    // 保存されたファイルを確かめる
    await sleep(800);
    const files = readdirSync(dlDir).filter((f) => !before.has(f) && !f.endsWith(".crdownload"));
    assert.ok(files.length >= 1, "ファイルが保存されていません");
    for (const f of files) {
      const p = join(dlDir, f), size = statSync(p).size;
      const head = Buffer.alloc(12); const fd = openSync(p, "r"); readSync(fd, head, 0, 12, 0); closeSync(fd);
      console.log(`✓ 保存: ${f} (${(size / 1048576).toFixed(2)} MB)`);
      if (f.endsWith(".mp4")) assert.equal(head.subarray(4, 8).toString("latin1"), "ftyp", "MP4 の形式になっていません");
      assert.ok(size > 50000, "ファイルが小さすぎます");
    }
    assert.ok(files.some((f) => f.endsWith("." + c.expect)), `.${c.expect} が保存されていません: ${files.join(", ")}`);
    assert.ok(files.some((f) => f.startsWith("E2E テスト動画")), `保存名がタイトルになっていません: ${files.join(", ")}`);
    const hist = await evalIn(pop, `chrome.storage.local.get("history").then((r) => (r.history || []).length)`);
    assert.ok(hist >= 1, "保存履歴に記録されていません");
    console.log("✓ 保存履歴に記録");
    await cdp("Target.closeTarget", { targetId: detected.targetId });
    await cdp("Target.closeTarget", { targetId: page.targetId });
  }
  console.log("\nE2E PASSED");
} catch (e) {
  failed = true;
  console.error("\nE2E FAILED:", e.message);
} finally {
  try { ws?.close(); } catch {}
  proc.kill();
  server.close();
  await sleep(1500);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
}
