// Measurement engine: talks to the Cloudflare endpoints and returns a Measurement.
// Browser APIs are injected (fetchImpl, now, getEntries) so tests can use fakes.
// runDiagnosis never throws; a stage that fails leaves its field null.

import { mean, median, jitter, percentile, windowedMbps } from './stats.js';

export const DEFAULT_LIMITS = { totalMs: 40000, capBytes: 60e6, lowCapBytes: 15e6, slowMbps: 5, downMs: 10000, upMs: 8000, probeTimeoutMs: 2000 };

// Internal stage budgets (overridable through `limits`, not part of the public defaults).
const INTERNAL = {
  idleMs: 8000,        // idle latency stage (21 sequential probes)
  idleRefMs: 3000,     // 5 idle reference probes to 1.1.1.1
  pageMs: 4000,        // page breakdown (3 fresh requests)
  intervalMs: 250,     // loaded-latency probe interval and series window
  idleCount: 21,       // first one is discarded (connection setup)
  idleRefCount: 5,
  pageCount: 3,
  probeMarginBytes: 100000, // headroom for small probes inside the data cap
  minChunkBytes: 100000,    // do not start a down/up request smaller than this
};

const SPEED = 'https://speed.cloudflare.com';
const TRACE_WWW = 'https://www.cloudflare.com/cdn-cgi/trace';
const TRACE_ONE = 'https://1.1.1.1/cdn-cgi/trace';
const FIRST_DOWN_BYTES = 1e6;
const DOWN_SIZES = [10e6, 25e6];
const DOWN_STREAMS = 3;
const UP_SIZES = [1e6, 5e6];

function localIso(d) {
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const a = Math.abs(off);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    + `${off >= 0 ? '+' : '-'}${p(Math.floor(a / 60))}:${p(a % 60)}`;
}

// Child AbortController linked to a parent signal. release() unlinks it.
function childController(parent) {
  const c = new AbortController();
  if (!parent) return { ctl: c, release() {} };
  if (parent.aborted) { c.abort(); return { ctl: c, release() {} }; }
  const on = () => c.abort();
  parent.addEventListener('abort', on, { once: true });
  return { ctl: c, release: () => parent.removeEventListener('abort', on) };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (!(ms > 0) || (signal && signal.aborted)) return resolve();
    const done = () => { clearTimeout(id); if (signal) signal.removeEventListener('abort', done); resolve(); };
    const id = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

function parseTrace(text) {
  if (typeof text !== 'string') return null;
  const out = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return /^colo=/m.test(text) ? out : null;
}

function headerOf(res, name) {
  try {
    const v = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null;
    return v ? String(v) : null;
  } catch { return null; }
}

function positiveDiff(a, b) {
  if (typeof a !== 'number' || typeof b !== 'number') return null;
  const d = b - a;
  return a > 0 && d > 0 ? d : null;
}

export async function runDiagnosis({
  fetchImpl = (...a) => fetch(...a),
  now = () => performance.now(),
  getEntries = (url) => performance.getEntriesByName(url),
  clearTimings = () => {
    if (typeof performance !== 'undefined' && typeof performance.clearResourceTimings === 'function') performance.clearResourceTimings();
  },
  signal,
  onProgress = () => {},
  limits = DEFAULT_LIMITS,
} = {}) {
  const lim = { ...DEFAULT_LIMITS, ...INTERNAL, ...(limits || {}) };
  const m = {
    startedAt: localIso(new Date()),
    reachable: null,
    aborted: false,
    meta: { colo: null, loc: null, asn: null },
    idle: null,
    loaded: null,
    page: null,
    down: null,
    up: null,
    usedBytes: 0,
  };
  if (signal && signal.aborted) { m.aborted = true; return m; }
  // The Resource Timing buffer holds ~250 entries and one run adds ~90; clear it so a
  // second run without a reload still gets entries for its own requests.
  try { clearTimings(); } catch { /* not available */ }

  const t0 = now();
  const deadline = t0 + lim.totalMs;
  const { ctl: master, release: releaseCaller } = childController(signal);
  // Real-time guard in case the injected clock and wall time disagree.
  const guard = setTimeout(() => master.abort(), lim.totalMs);
  let seq = 0;
  const runId = Date.now().toString(36);
  const bust = () => `${runId}-${++seq}`;
  const st = { cap: lim.capBytes, reserved: 0, oneOk: false, idleRef: [], coldEntry: null };

  const progress = (p) => { try { onProgress(p); } catch { /* UI errors never stop measuring */ } };
  const stopped = () => master.signal.aborted || now() >= deadline;
  const remaining = () => deadline - now();
  const account = (n) => { if (n > 0) m.usedBytes += n; };
  const grant = (want, limit) => {
    const g = Math.max(0, Math.min(want, limit - m.usedBytes - st.reserved));
    st.reserved += g;
    return g;
  };

  // One request with its own timeout, tied to `parent`. fn(res) consumes the body.
  // The request controller is always aborted afterwards, so nothing keeps running.
  async function request(url, init, timeoutMs, parent, fn) {
    const { ctl, release } = childController(parent);
    const id = setTimeout(() => ctl.abort(), Math.max(0, timeoutMs));
    try {
      const res = await fetchImpl(url, { ...init, signal: ctl.signal, cache: 'no-store', credentials: 'omit' });
      return await fn(res, ctl.signal);
    } finally {
      clearTimeout(id);
      release();
      ctl.abort();
    }
  }

  // Small GET returning { ok, ms, text, res }; throws on network error / timeout.
  async function probe(url, timeoutMs, parent = master.signal) {
    const ts = now();
    return request(url, { method: 'GET' }, timeoutMs, parent, async (res) => {
      const tHead = now();
      let text = '';
      try { text = await res.text(); } catch { text = ''; }
      account(text.length);
      return { ok: !!res.ok, headMs: tHead - ts, ms: now() - ts, text, res };
    });
  }

  // Latest Resource Timing entry for url (after the body was read), or null.
  async function entryFor(url) {
    await sleep(0); // let the entry be recorded
    try {
      const list = getEntries(url);
      return list && list.length ? list[list.length - 1] : null;
    } catch { return null; }
  }

  const probeTimeout = (stageEnd) => Math.min(lim.probeTimeoutMs, stageEnd - now());

  // ---------- 1. connect ----------
  async function connectStage() {
    progress({ stage: 'connect' });
    const end = Math.min(now() + lim.probeTimeoutMs, deadline);
    const one = async (base) => {
      try {
        const r = await probe(`${base}?r=${bust()}`, probeTimeout(end));
        return r.ok ? parseTrace(r.text) : null;
      } catch { return null; }
    };
    const [www, oneOne] = await Promise.all([one(TRACE_WWW), one(TRACE_ONE)]);
    st.oneOk = !!oneOne;
    const t = www || oneOne;
    if (t) {
      m.meta.colo = t.colo || null;
      m.meta.loc = t.loc || null;
      m.reachable = true;
    } else if (!(signal && signal.aborted)) {
      m.reachable = false;
    }
  }

  const noteAsn = (res) => { if (!m.meta.asn) m.meta.asn = headerOf(res, 'cf-meta-asn'); };

  // ---------- 2. idle latency ----------
  async function idleStage() {
    progress({ stage: 'idle' });
    const end = Math.min(now() + lim.idleMs, deadline);
    const ok = [];
    let attempts = 0;
    let lost = 0;
    for (let i = 0; i < lim.idleCount; i++) {
      if (master.signal.aborted || end - now() < lim.probeTimeoutMs) break;
      let ms = null;
      const url = `${SPEED}/__down?bytes=0&r=${bust()}`;
      try {
        const r = await probe(url, lim.probeTimeoutMs);
        noteAsn(r.res);
        if (r.ok && r.headMs < lim.probeTimeoutMs) ms = r.headMs;
        // The first request to speed.cloudflare.com in a run opens the connection: its
        // DNS/connect timings feed the page breakdown (later requests reuse the connection).
        if (i === 0 && r.ok) st.coldEntry = await entryFor(url);
      } catch { /* timeout or network error = lost */ }
      if (master.signal.aborted) break; // an abort is not a loss
      if (i === 0) continue;            // connection setup, discarded
      attempts++;
      if (ms === null) lost++; else ok.push(ms);
      progress({ stage: 'idle', sample: { ms, lost: ms === null } });
    }
    // zero successes = the idle target is unreachable/blocked, not 100% loss: leave unmeasured
    if (attempts > 0 && ok.length > 0) {
      m.idle = { avgMs: mean(ok), jitterMs: jitter(ok), lossPct: (lost / attempts) * 100, samples: ok.length };
    }
    // idle reference for loaded latency: same target as the loaded probes
    if (st.oneOk) {
      const refEnd = Math.min(now() + lim.idleRefMs, deadline);
      for (let i = 0; i < lim.idleRefCount; i++) {
        if (master.signal.aborted || refEnd - now() <= 0) break;
        try {
          const r = await probe(`${TRACE_ONE}?r=${bust()}`, probeTimeout(refEnd));
          if (r.ok) st.idleRef.push(r.ms);
        } catch { /* ignore */ }
      }
    }
  }

  // ---------- 3. page breakdown ----------
  async function pageStage() {
    progress({ stage: 'page' });
    const end = Math.min(now() + lim.pageMs, deadline);
    const dns = [];
    const con = [];
    const ttfb = [];
    const cold = st.coldEntry;
    if (cold) {
      const d = positiveDiff(cold.domainLookupStart, cold.domainLookupEnd);
      const c = positiveDiff(cold.connectStart, cold.connectEnd);
      if (d !== null) dns.push(d);
      if (c !== null) con.push(c);
    }
    for (let i = 0; i < lim.pageCount; i++) {
      if (master.signal.aborted || end - now() <= 0) break;
      const url = `${SPEED}/__down?bytes=0&r=${bust()}`;
      let r;
      try { r = await probe(url, probeTimeout(end)); } catch { continue; }
      if (!r.ok) continue;
      noteAsn(r.res);
      const e = await entryFor(url);
      const d = e ? positiveDiff(e.domainLookupStart, e.domainLookupEnd) : null;
      const c = e ? positiveDiff(e.connectStart, e.connectEnd) : null;
      if (d !== null) dns.push(d);
      if (c !== null) con.push(c);
      const t = e && e.responseStart > 0 && e.responseStart - e.startTime > 0 ? e.responseStart - e.startTime : r.headMs;
      ttfb.push(t);
    }
    if (ttfb.length) m.page = { dnsMs: median(dns), connectMs: median(con), ttfbMs: median(ttfb) };
  }

  // ---------- 4+5. download with concurrent loaded latency ----------
  async function downStage() {
    progress({ stage: 'down' });
    const start = now();
    const end = Math.min(start + lim.downMs, deadline);
    const { ctl: stage, release } = childController(master.signal);
    const timer = setTimeout(() => stage.abort(), Math.max(0, end - now()));
    const downLimit = () => st.cap - Math.min(6e6, st.cap * 0.1) - lim.probeMarginBytes;
    const points = [{ t: start, bytes: 0 }];
    let bytes = 0;
    let lastEmit = start;
    const done = () => stage.signal.aborted || now() >= end;

    const emit = () => {
      const series = windowedMbps(points, lim.intervalMs);
      progress({ stage: 'down', down: { mbps: series.length ? series[series.length - 1] : null, series } });
    };

    // returns bytes received in this request
    async function fetchDown(size) {
      const g = grant(size, downLimit());
      if (g < Math.min(size, lim.minChunkBytes)) { st.reserved -= g; return 0; }
      let got = 0;
      try {
        await request(`${SPEED}/__down?bytes=${Math.floor(g)}&r=${bust()}`, { method: 'GET' }, end - now(), stage.signal, async (res) => {
          noteAsn(res);
          if (!res.ok || !res.body || typeof res.body.getReader !== 'function') return;
          const reader = res.body.getReader();
          try {
            for (;;) {
              const { done: fin, value } = await reader.read();
              if (fin) break;
              const n = value ? value.byteLength : 0;
              got += n;
              bytes += n;
              account(n);
              const t = now();
              points.push({ t, bytes });
              if (t - lastEmit >= lim.intervalMs) { lastEmit = t; emit(); }
              if (got >= g || done()) break;
            }
          } finally {
            try { reader.cancel(); } catch { /* ignore */ }
          }
        });
      } catch { /* timeout / abort / network error: keep what arrived */ }
      st.reserved -= g;
      return got;
    }

    // loaded latency: probe 1.1.1.1 every intervalMs while downloading
    const loadedSamples = [];
    const loadedTask = st.oneOk ? (async () => {
      while (!done()) {
        const ts = now();
        try {
          const r = await probe(`${TRACE_ONE}?r=${bust()}`, Math.min(lim.probeTimeoutMs, end - now()), stage.signal);
          if (r.ok) loadedSamples.push(r.ms); // an in-flight probe is aborted when the download ends
          progress({ stage: 'down', sample: { ms: r.ok ? r.ms : null, lost: !r.ok } });
        } catch {
          if (!done()) progress({ stage: 'down', sample: { ms: null, lost: true } }); // an aborted probe is not a loss
        }
        await sleep(lim.intervalMs - (now() - ts), stage.signal);
      }
    })() : Promise.resolve();

    try {
      const tFirst = now();
      const first = await fetchDown(FIRST_DOWN_BYTES);
      const dt = now() - tFirst;
      if (first > 0 && dt > 0 && (first * 8) / (dt / 1000) / 1e6 < lim.slowMbps) st.cap = Math.min(st.cap, lim.lowCapBytes);
      const worker = async () => {
        for (let i = 0; !done(); i++) {
          const got = await fetchDown(DOWN_SIZES[Math.min(i, DOWN_SIZES.length - 1)]);
          if (got === 0) break;
        }
      };
      if (!done()) await Promise.all(Array.from({ length: DOWN_STREAMS }, worker));
    } finally {
      clearTimeout(timer);
      stage.abort();
      release();
      await loadedTask;
    }

    if (bytes > 0) {
      const series = windowedMbps(points, lim.intervalMs);
      let mbps = percentile(series.slice(Math.floor(series.length / 2)), 90);
      if (mbps === null) {
        const dur = points[points.length - 1].t - start;
        mbps = dur > 0 ? (bytes * 8) / (dur / 1000) / 1e6 : null;
      }
      m.down = { mbps, bytes, series };
    }
    if (st.oneOk) {
      const idleRefMs = median(st.idleRef);
      const loadedMs = median(loadedSamples);
      m.loaded = idleRefMs === null && loadedMs === null ? null : { idleRefMs, loadedMs };
    }
  }

  // ---------- 6. upload (display only) ----------
  async function upStage() {
    progress({ stage: 'up' });
    const start = now();
    const end = Math.min(start + lim.upMs, deadline);
    let sent = 0;
    let mbps = null;
    let lastMs = null;
    for (const size of UP_SIZES) {
      if (master.signal.aborted || now() >= end) break;
      if (lastMs !== null && lastMs * (size / UP_SIZES[0]) > end - now()) break; // would not finish in time
      const g = grant(size, st.cap - lim.probeMarginBytes);
      st.reserved -= g;
      if (g < Math.min(size, lim.minChunkBytes)) break;
      const n = Math.floor(g);
      const body = '0'.repeat(n);
      account(n); // sent bytes count even if the request fails
      const ts = now();
      try {
        const ok = await request(`${SPEED}/__up?r=${bust()}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body }, end - now(), master.signal, async (res) => {
          const ms = now() - ts;
          try { await res.text(); } catch { /* ignore */ }
          if (!res.ok || !(ms > 0)) return false;
          lastMs = ms;
          mbps = (n * 8) / (ms / 1000) / 1e6;
          return true;
        });
        if (!ok) break;
        sent += n;
        progress({ stage: 'up', up: { mbps } });
      } catch { break; }
    }
    if (sent > 0 && mbps !== null) m.up = { mbps, bytes: sent };
  }

  try {
    await connectStage();
    if (m.reachable === true) {
      for (const stage of [idleStage, pageStage, downStage, upStage]) {
        if (stopped()) break;
        try { await stage(); } catch { /* stage failure leaves its field null */ }
      }
    }
  } catch { /* never throw */ } finally {
    clearTimeout(guard);
    master.abort();
    releaseCaller();
  }
  m.aborted = !!(signal && signal.aborted);
  progress({ stage: 'done' });
  return m;
}
