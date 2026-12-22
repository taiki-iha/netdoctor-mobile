const KEY = 'netdoctor-mobile.history.v1';
const PROBE = 'netdoctor-mobile.probe';
const MAX = 50;

export function createHistory(storage) {
  let available = false;
  if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    try {
      storage.getItem(KEY);
      storage.setItem(PROBE, '1');
      storage.removeItem(PROBE);
      available = true;
    } catch {
      available = false;
    }
  }

  function read() {
    if (!available) return [];
    try {
      const raw = storage.getItem(KEY);
      if (!raw) return [];
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v.filter((r) => r && typeof r === 'object') : [];
    } catch {
      return [];
    }
  }

  function write(arr) {
    if (!available) return false;
    try {
      storage.setItem(KEY, JSON.stringify(arr));
      return true;
    } catch {
      return false;
    }
  }

  return {
    get available() { return available; },
    add(record) {
      if (!available) return false;
      return write([record, ...read()].slice(0, MAX));
    },
    list() { return read(); },
    lastFor(place) {
      if (!place) return null;
      return read().find((r) => r.place === place) || null;
    },
    suggestPlace(asn, colo) {
      if (!colo && asn == null) return null;
      const hit = read().find((r) =>
        r.place && r.colo === colo && (asn == null || r.asn === asn));
      return hit ? hit.place : null;
    },
    places() {
      const out = [];
      for (const r of read()) {
        if (r.place && !out.includes(r.place)) out.push(r.place);
      }
      return out;
    },
    clear() {
      if (!available) return;
      try { storage.removeItem(KEY); } catch { /* ignore */ }
    },
  };
}
