import { gradeMark } from './judge.js';

const COLO = {
  NRT: '東京', HND: '東京', KIX: '大阪', ITM: '大阪', FUK: '福岡', OKA: '那覇',
  CTS: '札幌', ICN: 'ソウル', HKG: '香港', TPE: '台北', SIN: 'シンガポール',
  LAX: 'ロサンゼルス', SJC: 'サンノゼ',
};

export function coloName(code) {
  return Object.prototype.hasOwnProperty.call(COLO, code) ? COLO[code] : code;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function fmtMs(v) {
  return isNum(v) ? `${Math.round(v)}ms` : '—';
}

export function fmtMbps(v) {
  if (!isNum(v)) return '—';
  // floor, never round up across a threshold (9.96 must not show as 10)
  return v < 10 ? `${(Math.floor(v * 10) / 10).toFixed(1)} Mbps` : `${Math.floor(v)} Mbps`;
}

function fmtDate(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function copyText(measurement, verdict, place) {
  const m = measurement || {};
  const sym = (verdict && verdict.symptoms) || {};
  const line = (label, key) => {
    const s = sym[key] || {};
    return `${label} ${gradeMark(s.grade)} ${s.reason || ''}`.trimEnd();
  };
  const colo = m.meta && m.meta.colo;
  const loss = m.idle && m.idle.lossPct;
  return [
    'NetDoctor 診断結果',
    ...(m.aborted ? ['（途中結果：中断されたため一部の値は未測定です）'] : []),
    `日時: ${fmtDate(m.startedAt)}`,
    `場所: ${place || '（名前なし）'}`,
    line('Web会議', 'meeting'),
    line('ページ表示', 'page'),
    line('YouTube', 'video'),
    `下り ${fmtMbps(m.down && m.down.mbps)}`,
    `上り ${fmtMbps(m.up && m.up.mbps)}（参考値）`,
    `遅延 ${fmtMs(m.idle && m.idle.avgMs)}`,
    `揺れ ${fmtMs(m.idle && m.idle.jitterMs)}`,
    `取りこぼし ${isNum(loss) ? `${Math.round(loss * 10) / 10}%` : '—'}`,
    `混雑時の遅延 ${fmtMs(m.loaded && m.loaded.loadedMs)}`,
    `DNS ${fmtMs(m.page && m.page.dnsMs)}`,
    `応答 ${fmtMs(m.page && m.page.ttfbMs)}`,
    colo ? `接続先 ${coloName(colo)} (${colo})` : '接続先 —',
  ].join('\n');
}
