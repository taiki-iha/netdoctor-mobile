// Verdict logic. Thresholds are identical to the Windows tool (Get-NdThresholds).
// A boundary value is the worse grade ("at or above" is worse; downlink: "below" is worse).

export const THRESHOLDS = {
  meeting: { lossWarn: 1, lossBad: 3, jitterWarn: 30, jitterBad: 50, pingWarn: 100, pingBad: 200 },
  page: { dnsWarn: 100, dnsBad: 300, ttfbWarn: 800, ttfbBad: 2000 },
  video: { downWarn: 10, downBad: 3 },
  bloat: { deltaMs: 100, loadedMs: 200 },
};

const RANK = { Good: 0, Warn: 1, Bad: 2 };
const MARKS = { Good: '○', Warn: '△', Bad: '×', Unknown: '？' };
const UNMEASURED = '測定できませんでした';

export function gradeMark(grade) {
  return MARKS[grade] ?? '？';
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const worse = (a, b) => (!a ? b : !b ? a : RANK[b] > RANK[a] ? b : a);
const num = (v) => String(Math.round(v * 10) / 10);
const unknown = (reason = UNMEASURED) => ({ grade: 'Unknown', reason });

function gradeHigh(v, warn, bad) {
  if (!isNum(v)) return null;
  return v >= bad ? 'Bad' : v >= warn ? 'Warn' : 'Good';
}

function addUnique(list, item) {
  if (!list.includes(item)) list.push(item);
}

const ADVICE = {
  NoConnection: [
    'ブラウザで captive.apple.com を開き、ログイン画面が出たら完了してください',
    'Wi-Fi を一度オフにして入れ直してください',
  ],
  SlowLine: [
    'ルーターに近づいてみてください',
    '5GHz の Wi-Fi 名（SSID）があれば切り替えてみてください',
    'モバイル回線と比べて、Wi-Fi だけが遅いか確かめてください',
    '時間をずらして試してください（混んでいる時間帯かもしれません）',
    '施設や管理者に伝えてください（回線が遅い・混んでいる可能性があります）',
  ],
  Unstable: [
    '通信が不安定です（電波・混雑など）。ルーターに近づいてみてください',
    '別の Wi-Fi 名（SSID）に切り替えてみてください',
    'モバイル回線と比べて、Wi-Fi だけが不安定か確かめてください',
  ],
  Bufferbloat: [
    '会議中は動画・同期・アップロードを止めてください（通信が混むと遅延が増えます）',
  ],
  DNS: [
    'Wi-Fi を一度オフにして入れ直してください',
    'iOS の「プライベート Wi-Fi アドレス」を切り替えて再接続してみてください',
    'モバイル回線と比べて、Wi-Fi だけが遅いか確かめてください',
  ],
};
const ADVICE_GOOD = 'このページから見た回線は良好です。特定のアプリやサービス側の問題かもしれません';
const ADVICE_PARTIAL = '一部の項目は測定できませんでした。もう一度測定してみてください';
const CAUSE_ORDER = ['SlowLine', 'Unstable', 'Bufferbloat', 'DNS'];

function judgeMeeting(idle, loaded, flags) {
  let grade = null;
  const reasons = [];
  const rules = [
    [idle?.lossPct, 'lossWarn', 'lossBad', (v, w) => `取りこぼし ${num(v)}% (目安 ${w}% 未満)`, 'unstable'],
    [idle?.jitterMs, 'jitterWarn', 'jitterBad', (v, w) => `揺れ ${num(v)}ms (目安 ${w}ms 未満)`, 'unstable'],
    [idle?.avgMs, 'pingWarn', 'pingBad', (v, w) => `平均遅延 ${num(v)}ms (目安 ${w}ms 未満)`, 'slow'],
  ];
  const t = THRESHOLDS.meeting;
  for (const [v, wk, bk, fmt, flag] of rules) {
    const g = gradeHigh(v, t[wk], t[bk]);
    if (!g) continue;
    grade = worse(grade, g);
    if (g !== 'Good') {
      reasons.push(fmt(v, t[wk]));
      flags[flag] = true;
    }
  }
  if (isNum(loaded?.idleRefMs) && isNum(loaded?.loadedMs)
    && loaded.loadedMs - loaded.idleRefMs >= THRESHOLDS.bloat.deltaMs
    && loaded.loadedMs >= THRESHOLDS.bloat.loadedMs) {
    grade = worse(grade, 'Warn');
    reasons.push('ダウンロード中は遅延が大きくなります');
    flags.bloat = true;
  }
  if (!grade) return unknown();
  return { grade, reason: grade === 'Good' ? '通信品質は良好です' : reasons.join(' / ') };
}

function judgePage(page, flags) {
  let grade = null;
  const reasons = [];
  const t = THRESHOLDS.page;
  const dns = gradeHigh(page?.dnsMs, t.dnsWarn, t.dnsBad);
  if (dns) {
    grade = worse(grade, dns);
    if (dns !== 'Good') {
      reasons.push(`DNS応答 ${num(page.dnsMs)}ms (目安 ${t.dnsWarn}ms 未満)`);
      flags.dns = true;
    }
  }
  const ttfb = gradeHigh(page?.ttfbMs, t.ttfbWarn, t.ttfbBad);
  if (ttfb) {
    grade = worse(grade, ttfb);
    if (ttfb !== 'Good') reasons.push(`ページ応答 ${num(page.ttfbMs)}ms (目安 ${t.ttfbWarn}ms 未満)`);
  }
  if (!grade) return unknown();
  return { grade, reason: grade === 'Good' ? 'ページ表示は良好です' : reasons.join(' / ') };
}

function judgeVideo(down, flags) {
  const mbps = down?.mbps;
  if (!isNum(mbps)) return unknown();
  const t = THRESHOLDS.video;
  if (mbps < t.downWarn) {
    flags.slowVideo = true;
    return { grade: mbps < t.downBad ? 'Bad' : 'Warn', reason: `下り速度 ${Math.floor(mbps * 10) / 10}Mbps (目安 ${t.downWarn}Mbps 以上)` };
  }
  return { grade: 'Good', reason: '動画再生に十分な速度です' };
}

// Never throws: every input field may be null or missing. `up` is display-only.
export function judge(m) {
  const meas = m ?? {};
  if (meas.reachable === false) {
    const u = () => unknown('インターネットに接続できません');
    return {
      symptoms: { meeting: u(), page: u(), video: u() },
      causes: ['NoConnection'],
      advice: [...ADVICE.NoConnection],
    };
  }

  const flags = {};
  const meeting = judgeMeeting(meas.idle, meas.loaded, flags);
  const page = judgePage(meas.page, flags);
  const video = judgeVideo(meas.down, flags);

  const has = {
    SlowLine: !!flags.slowVideo || !!flags.slow,
    Unstable: !!flags.unstable,
    Bufferbloat: !!flags.bloat,
    DNS: !!flags.dns,
  };
  const causes = CAUSE_ORDER.filter((c) => has[c]);
  const advice = [];
  for (const c of causes) for (const a of ADVICE[c]) addUnique(advice, a);

  const anyUnknown = [meeting, page, video].some((s) => s.grade === 'Unknown');
  if (causes.length === 0) addUnique(advice, anyUnknown ? ADVICE_PARTIAL : ADVICE_GOOD);

  return { symptoms: { meeting, page, video }, causes, advice };
}
