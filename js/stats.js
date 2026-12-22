// Pure statistics helpers. Empty input yields null (windowedMbps yields []).

export function mean(xs) {
  if (!xs || xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

export function median(xs) {
  if (!xs || xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

// Mean absolute difference of consecutive samples; null when fewer than 2.
export function jitter(xs) {
  if (!xs || xs.length < 2) return null;
  let s = 0;
  for (let i = 1; i < xs.length; i++) s += Math.abs(xs[i] - xs[i - 1]);
  return s / (xs.length - 1);
}

// Linear interpolation between closest ranks; p in 0..100.
export function percentile(xs, p) {
  if (!xs || xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(Math.max(p, 0), 100) / 100 * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

// points: [{t (ms), bytes (cumulative)}] sorted by t. Returns Mbps per full window.
export function windowedMbps(points, windowMs) {
  if (!points || points.length < 2 || !(windowMs > 0)) return [];
  const t0 = points[0].t;
  const tEnd = points[points.length - 1].t;
  const at = (t) => {
    let i = 0;
    while (i < points.length - 1 && points[i + 1].t <= t) i++;
    const a = points[i];
    const b = points[i + 1];
    if (!b || b.t === a.t) return a.bytes;
    return a.bytes + (b.bytes - a.bytes) * ((t - a.t) / (b.t - a.t));
  };
  const out = [];
  for (let start = t0; start + windowMs <= tEnd + 1e-9; start += windowMs) {
    const bytes = at(start + windowMs) - at(start);
    out.push((bytes * 8) / (windowMs / 1000) / 1e6);
  }
  return out;
}
