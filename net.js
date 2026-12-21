// popup / offscreen 共通の通信ヘルパー(Referer は background の DNR ルールで付与される)
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(signal.reason); }, { once: true });
});

// 一時的な失敗だけ再試行する(4xx は 408/429 以外は即失敗)
const retryable = (status) => !status || status === 408 || status === 429 || status >= 500;

class HttpError extends Error {
  constructor(status, url) { super(`HTTP ${status}`); this.status = status; this.url = url; }
}

async function withRetry(fn, { signal, tries = 4 } = {}) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (signal?.aborted) throw e;
      if (i >= tries - 1 || !retryable(e.status)) throw e;
      await sleep(500 * 2 ** i, signal);
    }
  }
}

const rangeHeader = (r) => (r ? { Range: `bytes=${r[0]}-${r[1]}` } : {});

export async function getText(url, { signal } = {}) {
  return withRetry(async () => {
    const r = await fetch(url, { credentials: "include", signal });
    if (!r.ok) throw new HttpError(r.status, url);
    return r.text();
  }, { signal });
}

// range: [start, end] (両端含む)。サーバーが Range を無視した場合は切り出す
export async function getBlob(url, { signal, range = null } = {}) {
  try {
    return await withRetry(async () => {
      const r = await fetch(url, { credentials: "include", signal, headers: rangeHeader(range) });
      if (!r.ok) throw new HttpError(r.status, url);
      const b = await r.blob();
      return range && r.status === 200 ? b.slice(range[0], range[1] + 1) : b;
    }, { signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(`取得失敗 (${e.message}): ${url}`);
  }
}

// ファイル全体のサイズ。本文は読まずに打ち切る
export async function probeSize(url) {
  const ctrl = new AbortController();
  const r = await fetch(url, { credentials: "include", signal: ctrl.signal, headers: { Range: "bytes=0-0" } });
  ctrl.abort();
  if (!r.ok) throw new HttpError(r.status, url);
  const m = /\/(\d+)\s*$/.exec(r.headers.get("content-range") || "");
  if (m) return +m[1];
  return r.status === 200 ? +(r.headers.get("content-length") || 0) : 0;
}

// 先頭 n バイトだけ取得(サムネ・長さの解析用)
export async function fetchPrefix(url, n) {
  const ctrl = new AbortController();
  const r = await fetch(url, { credentials: "include", signal: ctrl.signal, headers: { Range: `bytes=0-${n - 1}` } });
  if (!r.ok) throw new HttpError(r.status, url);
  const reader = r.body.getReader();
  const chunks = [];
  let got = 0;
  while (got < n) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.byteLength;
  }
  ctrl.abort();
  return new Blob(chunks).slice(0, n);
}

// 1ファイルを書き込み先へストリーム保存。途中で切れたら Range で続きから再開する
export async function streamToWritable(url, writable, { signal, onBytes } = {}) {
  let written = 0, total = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      const headers = written ? { Range: `bytes=${written}-` } : {};
      const r = await fetch(url, { credentials: "include", signal, headers });
      if (!r.ok) throw new HttpError(r.status, url);
      if (written && r.status !== 206) { // 再開できないサーバー → 最初から
        written = 0;
        await writable.truncate(0);
        await writable.seek(0);
      }
      if (!total) {
        const m = /\/(\d+)\s*$/.exec(r.headers.get("content-range") || "");
        total = m ? +m[1] : +(r.headers.get("content-length") || 0);
      }
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writable.write(value);
        written += value.byteLength;
        onBytes?.(written, total);
      }
      if (total && written < total) throw new Error("途中で切断されました");
      return written;
    } catch (e) {
      if (signal?.aborted) throw e;
      if (attempt >= 4 || (e.status && !retryable(e.status))) throw new Error(`取得失敗 (${e.message}): ${url}`);
      await sleep(500 * 2 ** attempt, signal);
    }
  }
}
