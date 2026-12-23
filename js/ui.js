import { runDiagnosis } from './measure.js';
import { judge, gradeMark } from './judge.js';
import { createHistory } from './history.js';
import { addBeat, dropPending, layoutBeats, wavePoints, headline } from './pulse.js';
import { coloName, fmtMs, fmtMbps, copyText } from './format.js';

const $ = (id) => document.getElementById(id);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

const STAGES = {
  connect: '接続を確認しています',
  idle: '遅延を測っています',
  page: 'ページ応答を測っています',
  down: '下り速度を測っています',
  up: '上り速度を測っています',
};
const CAUSES = {
  NoConnection: '接続なし／ログイン待ちの可能性',
  SlowLine: '回線（館内・宅内・会社のネット）が遅い／混んでいる',
  Unstable: '通信が不安定（電波・混雑）',
  Bufferbloat: '混雑すると遅延が大きくなる',
  DNS: 'DNS が遅い',
};
const MSG_HIDDEN = '画面が切り替わったため中断されました。もう一度診断してください。';
const MSG_CANCEL = '中止しました。もう一度診断してください。';
const NEW_PLACE = '__new__';
const NO_PLACE = '';
const CHART_H = 72;
const CANCEL_GUARD_MS = 1000;
const STAGE_ORDER = ['connect', 'idle', 'page', 'down', 'up'];

let storage = null;
try { storage = window.localStorage; } catch { storage = null; }
const history = createHistory(storage);

const state = {
  running: false,
  ctl: null,
  hiddenAbort: false,
  measurement: null,
  verdict: null,
  saved: false,
  downSeries: [],
  upSeries: [],
  startedAt: 0,
  lastStage: null,
  idleSamples: [],
};

// ---------- small DOM helpers (textContent only) ----------
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function setText(id, text) { $(id).textContent = text; }
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

function fmtPct(v) { return isNum(v) ? `${Math.round(v * 10) / 10}%` : '—'; }
function fmtBytes(v) {
  if (!isNum(v) || v <= 0) return '—';
  return v >= 1e6 ? `${(v / 1e6).toFixed(1)} MB` : `${Math.round(v / 1e3)} KB`;
}
function fmtWhen(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function placeLabel(place, colo) {
  return place || `（名前なし）${colo || ''}`;
}

// ---------- verdict / causes ----------
function renderVerdict(v) {
  for (const key of ['meeting', 'page', 'video']) {
    const li = $(`v-${key}`);
    const s = v ? v.symptoms[key] : null;
    li.dataset.grade = s ? s.grade : 'none';
    li.querySelector('.mark').textContent = s ? gradeMark(s.grade) : '—';
    li.querySelector('.reason').textContent = s ? s.reason : '未測定';
  }
  const causes = $('causes');
  const advice = $('advice');
  clear(causes);
  clear(advice);
  if (v) {
    for (const c of v.causes) causes.appendChild(el('li', null, CAUSES[c] || c));
    for (const a of v.advice) advice.appendChild(el('li', null, a));
  }
  $('cause-empty').hidden = !!v;
  $('captive').hidden = !(state.measurement && state.measurement.reachable === false);
}

// ---------- details ----------
function renderDetails(m) {
  const x = m || {};
  setText('d-down', fmtMbps(x.down && x.down.mbps));
  setText('d-up', fmtMbps(x.up && x.up.mbps));
  setText('d-ping', fmtMs(x.idle && x.idle.avgMs));
  setText('d-jitter', fmtMs(x.idle && x.idle.jitterMs));
  setText('d-loss', fmtPct(x.idle && x.idle.lossPct));
  const l = x.loaded || {};
  setText('d-loaded', fmtMs(l.loadedMs));
  setText('d-loaded-delta', isNum(l.loadedMs) && isNum(l.idleRefMs)
    ? `無負荷 ${fmtMs(l.idleRefMs)}、差 ${l.loadedMs - l.idleRefMs >= 0 ? '+' : ''}${fmtMs(l.loadedMs - l.idleRefMs)}`
    : '無負荷との差 —');
  setText('d-dns', fmtMs(x.page && x.page.dnsMs));
  setText('d-connect', fmtMs(x.page && x.page.connectMs));
  setText('d-ttfb', fmtMs(x.page && x.page.ttfbMs));
  const meta = x.meta || {};
  setText('d-colo', meta.colo ? `${meta.colo}` : '—');
  const where = meta.colo && coloName(meta.colo) !== meta.colo ? coloName(meta.colo) : '';
  setText('d-asn', [where, meta.asn ? `AS${meta.asn}` : ''].filter(Boolean).join(' / '));
  setText('d-used', fmtBytes(x.usedBytes));
}

// ---------- live chart ----------
let chartW = 300;
function points(series, max) {
  if (!series.length) return '';
  const n = Math.max(series.length - 1, 1);
  return series.map((v, i) => {
    const x = (i / n) * chartW;
    const y = CHART_H - 2 - (Math.max(0, v) / max) * (CHART_H - 8);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
}
function drawChart() {
  const svg = $('chart-svg');
  svg.setAttribute('viewBox', `0 0 ${chartW} ${CHART_H}`);
  const all = [...state.downSeries, ...state.upSeries].filter(isNum);
  const max = Math.max(1, ...all) * 1.1;
  $('line-down').setAttribute('points', points(state.downSeries.filter(isNum), max));
  $('line-up').setAttribute('points', points(state.upSeries.filter(isNum), max));
}
if (typeof ResizeObserver === 'function') {
  new ResizeObserver((entries) => {
    const w = Math.round(entries[0].contentRect.width);
    if (w > 0 && w !== chartW) { chartW = w; drawChart(); }
  }).observe($('chart'));
}

// ---------- monitor (ECG) ----------
// Idle samples arrive in a burst and play back at two beats a second. While downloading,
// samples arrive every 250 ms and the tape runs twice as fast, so those beats are live.
const WAVE_H = 96;
const WAVE_MID = 62;
const TAPE_SPEED = 88; // px per second = two beats
const TAPE_SPEED_DOWN = 176; // four beats
const reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
const wave = { w: 300, beats: [], head: 0, last: 0, raf: 0, shown: null };

function setWave(pts) { $('wave-line').setAttribute('points', pts); }
function setReading(label, value) { setText('r-label', label); setText('r-value', value); }

// All samples fitted into one still frame.
function drawStill(samples) {
  const { beats, width } = layoutBeats(samples);
  const scale = Math.min(1, wave.w / (width || 1));
  setWave(wavePoints(beats, { width: wave.w, mid: WAVE_MID, scale }));
}
function showBeatReading(beat) {
  // from the download on, the reading shows speed instead
  if (STAGE_ORDER.indexOf(state.lastStage) >= STAGE_ORDER.indexOf('down') && (state.downSeries.length || state.upSeries.length)) return;
  if (!beat || beat === wave.shown) return;
  wave.shown = beat;
  setReading('遅延', beat.lost ? '取りこぼし' : fmtMs(beat.ms));
}
// Moves the tape to the current time. Also called when a sample arrives, so a beat
// lands in the right place even if the browser is skipping frames.
function advanceTape() {
  if (!wave.raf) return;
  const now = performance.now();
  const speed = state.lastStage === 'down' ? TAPE_SPEED_DOWN : TAPE_SPEED;
  wave.head += (Math.max(0, now - wave.last) / 1000) * speed;
  wave.last = now;
}
function tick() {
  advanceTape();
  setWave(wavePoints(wave.beats, { from: wave.head - wave.w, width: wave.w, mid: WAVE_MID }));
  let passed = null;
  for (const b of wave.beats) if (b.x <= wave.head) passed = b; else break;
  showBeatReading(passed);
  wave.raf = requestAnimationFrame(tick);
}
function startWave() {
  wave.beats = [];
  wave.head = 0;
  wave.shown = null;
  setWave(wavePoints([], { width: wave.w, mid: WAVE_MID }));
  if (reduceMotion.matches) return;
  wave.last = performance.now();
  wave.raf = requestAnimationFrame(tick);
}
// The download has its own latency samples: show them right away instead of queueing
// them behind idle beats. All idle samples are still in the result's still frame.
function startLoadedBeats() {
  wave.beats = wave.raf ? dropPending(wave.beats, wave.head) : [];
}
function stopWave() {
  cancelAnimationFrame(wave.raf);
  wave.raf = 0;
}
function pushSample(sample) {
  const beat = addBeat(wave.beats, sample, wave.raf ? wave.head + 12 : 0);
  if (!wave.raf) {
    drawStill(wave.beats);
    showBeatReading(beat);
  }
}
function resizeWave(w) {
  wave.w = w;
  $('wave-svg').setAttribute('viewBox', `0 0 ${w} ${WAVE_H}`);
  let d = '';
  for (let x = 24; x < w; x += 24) d += `M${x} 0V${WAVE_H}`;
  for (let y = 14; y < WAVE_H; y += 24) d += `M0 ${y}H${w}`;
  $('wave-grid').setAttribute('d', d);
  if (!wave.raf) drawStill(state.running ? wave.beats : state.idleSamples);
}
if (typeof ResizeObserver === 'function') {
  new ResizeObserver((entries) => {
    const w = Math.round(entries[0].contentRect.width);
    if (w > 0 && w !== wave.w) resizeWave(w);
  }).observe($('wave'));
}

function renderSteps() {
  const at = STAGE_ORDER.indexOf(state.lastStage);
  for (const li of $('steps').children) {
    const i = STAGE_ORDER.indexOf(li.dataset.stage);
    li.dataset.state = i < at ? 'done' : i === at ? 'now' : 'todo';
  }
}
function renderResultMonitor(m) {
  setText('stage', headline(m, state.verdict));
  drawStill(state.idleSamples);
  setReading('下り', fmtMbps(m.down && m.down.mbps));
  setText('r-sub', `上り ${fmtMbps(m.up && m.up.mbps)}、遅延 ${fmtMs(m.idle && m.idle.avgMs)}、揺れ ${fmtMs(m.idle && m.idle.jitterMs)}`);
  $('reading').hidden = m.reachable === false;
  $('verdicts').hidden = false;
  $('monitor').dataset.state = 'result';
}

// ---------- place ----------
function fillPlaces(selected) {
  const sel = $('place-select');
  clear(sel);
  const none = el('option', null, '（名前なし）');
  none.value = NO_PLACE;
  sel.appendChild(none);
  for (const p of history.places()) {
    const o = el('option', null, p);
    o.value = p;
    sel.appendChild(o);
  }
  const add = el('option', null, '新しい場所…');
  add.value = NEW_PLACE;
  sel.appendChild(add);
  sel.value = selected && history.places().includes(selected) ? selected : NO_PLACE;
  $('place-new').value = '';
  $('place-new-wrap').hidden = true;
}
function currentPlace() {
  const v = $('place-select').value;
  if (v === NEW_PLACE) return $('place-new').value.trim();
  return v;
}

// ---------- history ----------
function arrow(now, prev, higherIsBetter) {
  if (!isNum(now) || !isNum(prev)) return '';
  if (Math.abs(now - prev) < 1e-9) return ' →';
  const up = now > prev;
  return `${up ? ' ↑' : ' ↓'}${up === higherIsBetter ? '良' : '悪'}`;
}
function renderCompare() {
  const box = $('compare');
  const m = state.measurement;
  const place = currentPlace();
  if (!history.available || !m || m.aborted || !place) { box.hidden = true; return; }
  const prev = history.list().find((r) => r.place === place && r.time !== m.startedAt);
  if (!prev) { box.hidden = true; return; }
  setText('compare-title', `「${place}」の前回（${fmtWhen(prev.time)}）との比較`);
  const list = $('compare-list');
  clear(list);
  const rows = [
    ['下り', fmtMbps(m.down && m.down.mbps), fmtMbps(prev.downMbps), arrow(m.down && m.down.mbps, prev.downMbps, true)],
    ['上り', fmtMbps(m.up && m.up.mbps), fmtMbps(prev.upMbps), arrow(m.up && m.up.mbps, prev.upMbps, true)],
    ['遅延', fmtMs(m.idle && m.idle.avgMs), fmtMs(prev.idleAvgMs), arrow(m.idle && m.idle.avgMs, prev.idleAvgMs, false)],
  ];
  for (const [label, now, before, ar] of rows) {
    list.appendChild(el('li', null, `${label} ${now}（前回 ${before}）${ar}`));
  }
  box.hidden = false;
}
function renderHistory() {
  if (!history.available) {
    $('history-card').hidden = true;
    $('history-off').hidden = false;
    return;
  }
  const list = $('history-list');
  clear(list);
  const recs = history.list().slice(0, 10);
  for (const r of recs) {
    const li = el('li');
    li.appendChild(el('span', 'h-when', fmtWhen(r.time)));
    const marks = el('span', 'h-marks');
    const g = r.grades || {};
    [['会議', g.meeting], ['ページ', g.page], ['動画', g.video]].forEach(([n, grade], i) => {
      if (i) marks.appendChild(document.createTextNode(' '));
      marks.appendChild(document.createTextNode(n));
      marks.appendChild(el('span', 'm', gradeMark(grade)));
    });
    li.appendChild(marks);
    const pl = el('span', 'h-place', placeLabel(r.place, r.colo));
    pl.appendChild(el('span', 'h-down', `下り ${fmtMbps(r.downMbps)}`));
    li.appendChild(pl);
    list.appendChild(li);
  }
  $('history-empty').hidden = recs.length > 0;
  $('clear').disabled = recs.length === 0;
  renderCompare();
}

// ---------- run ----------
function setRunning(on) {
  state.running = on;
  const b = $('run');
  b.textContent = on ? '中止' : '診断する';
  b.classList.toggle('running', on);
  $('keep').hidden = !on;
  $('steps').hidden = !on;
  if (on) {
    $('monitor').dataset.state = 'running';
    $('verdicts').hidden = true;
    $('reading').hidden = false;
    setReading('遅延', '—');
    setText('r-sub', '');
    renderSteps();
    startWave();
  } else {
    stopWave();
  }
}

// For an aborted run, drop the inputs of every stage that did not complete, so the
// verdict shows ？ for them instead of grading partial data. Stages before the last
// one that started are complete; the last one was interrupted.
function completedOnly(m) {
  const last = STAGE_ORDER.indexOf(state.lastStage);
  const done = (stage) => last > STAGE_ORDER.indexOf(stage);
  return {
    ...m,
    idle: done('idle') ? m.idle : null,
    page: done('page') ? m.page : null,
    down: done('down') ? m.down : null,
    loaded: done('down') ? m.loaded : null,
    up: done('up') ? m.up : null,
  };
}

function onProgress(p) {
  advanceTape(); // before the stage (and so the speed) changes
  if (STAGES[p.stage] && p.stage !== state.lastStage) { // once per stage: the text is a live region
    state.lastStage = p.stage;
    setText('stage', STAGES[p.stage]);
    renderSteps();
    if (p.stage === 'down') startLoadedBeats();
  }
  if (p.sample) {
    if (p.stage === 'idle') state.idleSamples.push(p.sample);
    pushSample(p.sample);
  }
  if (p.down && Array.isArray(p.down.series)) {
    state.downSeries = p.down.series.slice();
    setText('d-down', fmtMbps(p.down.mbps));
    if (state.downSeries.length) setReading('下り', fmtMbps(p.down.mbps));
    drawChart();
  }
  if (p.up && isNum(p.up.mbps)) {
    state.upSeries.push(p.up.mbps);
    setText('d-up', fmtMbps(p.up.mbps));
    setReading('上り', fmtMbps(p.up.mbps));
    drawChart();
  }
}

async function start() {
  state.ctl = new AbortController();
  state.hiddenAbort = false;
  state.measurement = null;
  state.verdict = null;
  state.saved = false;
  state.downSeries = [];
  state.upSeries = [];
  state.lastStage = null;
  state.idleSamples = [];
  state.startedAt = Date.now();
  $('notice').hidden = true;
  $('intro').hidden = true;
  $('place-card').hidden = true;
  $('copy').disabled = true;
  $('copy-text').hidden = true;
  $('copy-msg').hidden = true;
  $('compare').hidden = true;
  renderVerdict(null);
  renderDetails(null);
  drawChart();
  setText('stage', STAGES.connect);
  setRunning(true);

  const m = await runDiagnosis({ signal: state.ctl.signal, onProgress });
  setRunning(false);
  state.ctl = null;
  state.measurement = m;
  state.verdict = judge(m.aborted ? completedOnly(m) : m);
  if (m.down && Array.isArray(m.down.series)) state.downSeries = m.down.series.slice();
  drawChart();
  renderVerdict(state.verdict);
  renderDetails(m);
  renderResultMonitor(m.aborted ? completedOnly(m) : m);
  $('copy').disabled = false;

  if (m.aborted) {
    const n = $('notice');
    n.textContent = state.hiddenAbort ? MSG_HIDDEN : MSG_CANCEL;
    n.hidden = false;
  } else if (history.available && m.reachable !== false) {
    fillPlaces(history.suggestPlace(m.meta && m.meta.asn, m.meta && m.meta.colo));
    $('save').disabled = false;
    $('save-msg').hidden = true;
    $('place-card').hidden = false;
  }
  renderHistory();
}

$('run').addEventListener('click', () => {
  if (state.running) {
    // A double tap on 診断する must not immediately cancel the run it just started.
    if (Date.now() - state.startedAt < CANCEL_GUARD_MS) return;
    if (state.ctl) state.ctl.abort();
    return;
  }
  start();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && state.running && state.ctl) {
    state.hiddenAbort = true;
    state.ctl.abort();
  }
});

$('place-select').addEventListener('change', () => {
  const isNew = $('place-select').value === NEW_PLACE;
  $('place-new-wrap').hidden = !isNew;
  if (isNew) $('place-new').focus();
  renderCompare();
});
$('place-new').addEventListener('input', renderCompare);

$('save').addEventListener('click', () => {
  const m = state.measurement;
  const v = state.verdict;
  if (!m || !v || m.aborted || m.reachable === false || state.saved) return;
  const place = currentPlace() || null;
  const meta = m.meta || {};
  const ok = history.add({
    time: m.startedAt,
    place,
    colo: meta.colo ?? null,
    asn: meta.asn ?? null,
    grades: { meeting: v.symptoms.meeting.grade, page: v.symptoms.page.grade, video: v.symptoms.video.grade },
    downMbps: m.down ? m.down.mbps ?? null : null,
    upMbps: m.up ? m.up.mbps ?? null : null,
    idleAvgMs: m.idle ? m.idle.avgMs ?? null : null,
    loadedMs: m.loaded ? m.loaded.loadedMs ?? null : null,
  });
  const msg = $('save-msg');
  if (ok) {
    state.saved = true;
    $('save').disabled = true;
    msg.textContent = `「${placeLabel(place, meta.colo)}」として記録しました。`;
  } else {
    msg.textContent = '記録できませんでした（保存領域がいっぱいの可能性があります）。';
  }
  msg.hidden = false;
  renderHistory();
});

function closeConfirm() {
  $('clear-confirm').hidden = true;
  $('clear').hidden = false;
}
$('clear').addEventListener('click', () => {
  $('clear-confirm').hidden = false;
  $('clear').hidden = true;
  $('clear-yes').focus();
});
$('clear-no').addEventListener('click', () => {
  closeConfirm();
  $('clear').focus();
});
$('clear-yes').addEventListener('click', () => {
  history.clear();
  closeConfirm();
  if (!$('place-card').hidden) fillPlaces(null);
  renderHistory();
  // 全削除 is disabled once the list is empty, so focus the section heading instead.
  if ($('clear').disabled) $('h-history').focus(); else $('clear').focus();
});

$('copy').addEventListener('click', () => {
  const m = state.measurement;
  if (!m) return;
  const place = currentPlace();
  const text = copyText(m.aborted ? completedOnly(m) : m, state.verdict, place ? place : placeLabel(null, m.meta && m.meta.colo));
  const msg = $('copy-msg');
  const fallback = () => {
    const ta = $('copy-text');
    ta.value = text;
    ta.hidden = false;
    msg.textContent = '自動でコピーできませんでした。下の文字を長押ししてコピーしてください。';
    msg.hidden = false;
    ta.focus();
    ta.select();
    try { ta.setSelectionRange(0, text.length); } catch { /* ignore */ }
  };
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') { fallback(); return; }
    navigator.clipboard.writeText(text).then(() => {
      $('copy-text').hidden = true;
      msg.textContent = 'コピーしました。メールやチャットに貼り付けられます。';
      msg.hidden = false;
    }, fallback);
  } catch { fallback(); }
});

// initial paint
resizeWave(wave.w);
renderVerdict(null);
renderDetails(null);
renderHistory();
drawChart();
