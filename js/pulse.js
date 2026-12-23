// Turns latency samples into an ECG-style trace. Pure functions, no DOM.
// sample: { ms, lost } — every beat is one real measurement; a lost probe is a missing beat.

export const BASE = 44; // distance between two beats of equal latency

// One beat as [dx, dy] from its centre; negative dy is up.
const SHAPE = [[-10, 0], [-7.5, -5], [-5, 0], [-3, 6], [0, -40], [3.5, 16], [6, 0], [8, -4], [10.5, 0]];
const HALF = 11;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// Equal latencies give BASE. A change of latency shifts the beat by 1% per ms
// (limited: beats never overlap, and a slow beat stays distinct from a missing one).
export function beatGap(ms, prevMs) {
  if (!isNum(ms) || !isNum(prevMs)) return BASE;
  return BASE * (1 + Math.min(0.5, Math.max(-0.45, (ms - prevMs) / 100)));
}

// Adds one sample after the last beat, never left of minX. Returns the new beat.
export function addBeat(beats, sample, minX = 0) {
  const last = beats[beats.length - 1];
  const lost = !!sample.lost || !isNum(sample.ms);
  let prevMs = null;
  for (let i = beats.length - 1; i >= 0 && prevMs === null && !beats[i].seriesEnd; i--) if (!beats[i].lost) prevMs = beats[i].ms;
  const x = last ? Math.max(minX, last.x + beatGap(lost ? null : sample.ms, prevMs)) : Math.max(minX, BASE / 2);
  const beat = { x, ms: lost ? null : sample.ms, lost };
  beats.push(beat);
  return beat;
}

// Forgets beats that have not entered the screen yet, so the next sample appears at once.
// The next beat starts a new series: latencies of two different servers are not compared.
export function dropPending(beats, head) {
  const kept = beats.filter((b) => b.x <= head + HALF);
  if (kept.length) kept[kept.length - 1].seriesEnd = true;
  return kept;
}

export function layoutBeats(samples) {
  const beats = [];
  for (const s of samples || []) addBeat(beats, s);
  return { beats, width: beats.length ? beats[beats.length - 1].x + BASE / 2 : 0 };
}

// SVG polyline points for the tape between `from` and `from + width / scale`, drawn from 0 to width.
export function wavePoints(beats, { from = 0, width, mid, scale = 1 }) {
  const to = from + width / scale;
  const out = [`0,${mid}`];
  for (const b of beats) {
    if (b.lost || b.x + HALF < from || b.x - HALF > to) continue;
    for (const [dx, dy] of SHAPE) out.push(`${((b.x + dx - from) * scale).toFixed(1)},${mid + dy}`);
  }
  out.push(`${width},${mid}`);
  return out.join(' ');
}

export function headline(measurement, verdict) {
  const m = measurement || {};
  if (m.aborted) return '途中結果';
  if (m.reachable === false) return 'インターネットに接続できません';
  const s = (verdict && verdict.symptoms) || {};
  const grades = ['meeting', 'page', 'video'].map((k) => (s[k] ? s[k].grade : 'Unknown'));
  if (grades.includes('Bad')) return '問題が見つかりました';
  if (grades.includes('Warn')) return '気になる点があります';
  if (grades.includes('Unknown')) return '一部を判定できませんでした';
  return '回線は良好です';
}
