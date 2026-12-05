/* 서버와 브라우저가 함께 쓰는 상태·변경(op) 로직.
   모든 변경은 op 하나로 표현되고, 서버가 정한 순서대로 모든 화면에 똑같이 적용된다. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SeatShared = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MAX_ROW = 99, NAME_MAX = 40, FLIGHT_MAX = 12, MAX_IDS = 99 * 26;
  var SEAT_RE = /^([1-9]\d?)([A-Z])$/;
  var DEFAULT_PATTERN = "AC|DEFG|HK";

  function parsePattern(str) {
    /* 영문자가 아닌 것은 모두 통로로 본다: | - / , 공백 */
    var raw = String(str == null ? "" : str).toUpperCase().slice(0, 80).replace(/[^A-Z]+/g, "|");
    var seen = {};
    return raw.split("|").map(function (p) {
      var out = [];
      p.split("").forEach(function (c) { if (!seen[c]) { seen[c] = 1; out.push(c); } });
      return out;
    }).filter(function (p) { return p.length; });
  }
  function countSeats(groups) { return groups.reduce(function (n, g) { return n + g.length; }, 0); }
  function patternString(groups) { return groups.map(function (g) { return g.join(""); }).join("|"); }
  function lettersOf(groups) { return [].concat.apply([], groups); }
  function validGroups(groups) { return countSeats(groups) >= 2; }

  function clampInt(v, lo, hi, d) {
    var n = parseInt(v, 10);
    if (!isFinite(n)) n = d;
    return Math.min(hi, Math.max(lo, n));
  }
  function cleanText(v, max) { return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max); }
  function cleanName(v) { return cleanText(v, NAME_MAX); }
  function cleanFlight(v) { return cleanText(v, FLIGHT_MAX).trim().toUpperCase(); }
  function isSeat(id) { return typeof id === "string" && SEAT_RE.test(id); }
  function rowOf(id) { return parseInt(id, 10); }
  function seatSorter(letters) {
    return function (a, b) {
      return (rowOf(a) - rowOf(b)) || (letters.indexOf(a.slice(-1)) - letters.indexOf(b.slice(-1)));
    };
  }

  function defaultState() {
    return { flight: "", pattern: DEFAULT_PATTERN, from: 1, to: 56, ours: [], names: {}, bags: {} };
  }

  function normalizeState(s) {
    s = s && typeof s === "object" ? s : {};
    var d = defaultState();
    var groups = parsePattern(s.pattern != null ? s.pattern : d.pattern);
    if (!validGroups(groups)) groups = parsePattern(d.pattern);
    var letters = lettersOf(groups);
    var out = {
      flight: s.flight != null ? cleanFlight(s.flight) : d.flight,
      pattern: patternString(groups),
      from: clampInt(s.from, 1, MAX_ROW, d.from),
      to: clampInt(s.to, 1, MAX_ROW, d.to),
      ours: [], names: {}, bags: {}
    };
    if (out.to < out.from) { var t = out.from; out.from = out.to; out.to = t; }
    var seen = {};
    (Array.isArray(s.ours) ? s.ours : []).forEach(function (id) {
      if (isSeat(id) && !seen[id] && letters.indexOf(id.slice(-1)) !== -1) { seen[id] = 1; out.ours.push(id); }
    });
    out.ours.sort(seatSorter(letters));
    if (s.names && typeof s.names === "object") Object.keys(s.names).forEach(function (id) {
      if (!isSeat(id)) return;
      var v = cleanName(s.names[id]);
      if (v) out.names[id] = v;
    });
    if (s.bags && typeof s.bags === "object") Object.keys(s.bags).forEach(function (id) {
      if (!isSeat(id) || !s.bags[id]) return;
      var c = clampInt(s.bags[id].c, 0, 99, 0), h = clampInt(s.bags[id].h, 0, 99, 0);
      if (c || h) out.bags[id] = { c: c, h: h };
    });
    return out;
  }

  /* 클라이언트가 보낸 op를 검증·정리. 이상하면 null */
  /* 한 방 = 출국편(out) + 귀국편(ret). 모든 변경(op)은 어느 편인지(leg)를 가진다 */
  var LEGS = ["out", "ret"];
  function defaultRoom() { return { out: defaultState(), ret: defaultState() }; }
  function normalizeRoom(s) {
    s = s && typeof s === "object" ? s : {};
    /* 예전 형식(편 구분 없이 저장된 상태)은 출국편으로 본다 */
    if (!s.out && !s.ret && (s.pattern || s.ours || s.names || s.bags)) return { out: normalizeState(s), ret: defaultState() };
    return { out: normalizeState(s.out), ret: normalizeState(s.ret) };
  }
  function sanitizeOp(op) {
    if (!op || typeof op !== "object") return null;
    var l = op.leg == null ? "out" : op.leg;   // 예전 기록(편 구분 없음)은 출국편
    if (LEGS.indexOf(l) === -1) return null;
    var o = sanitizeLegOp(op);
    if (o) o.leg = l;
    return o;
  }
  function applyOp(room, op) { return applyLegOp(room[op.leg], op); }

  function sanitizeLegOp(op) {
    if (!op || typeof op !== "object") return null;
    switch (op.t) {
      case "flight": return { t: "flight", v: cleanFlight(op.v) };
      case "layout": {
        var g = parsePattern(op.pattern);
        return validGroups(g) ? { t: "layout", pattern: patternString(g) } : null;
      }
      case "range": return { t: "range", from: clampInt(op.from, 1, MAX_ROW, 1), to: clampInt(op.to, 1, MAX_ROW, 1) };
      case "mark":
        if (!Array.isArray(op.ids)) return null;
        return { t: "mark", ids: op.ids.slice(0, MAX_IDS).filter(isSeat) };
      case "unmark": return { t: "unmark" };
      case "toggle": return isSeat(op.id) ? { t: "toggle", id: op.id } : null;
      case "name": return isSeat(op.id) ? { t: "name", id: op.id, v: cleanName(op.v) } : null;
      case "bag":
        if (!isSeat(op.id)) return null;
        return { t: "bag", id: op.id, c: clampInt(op.c, 0, 99, 0), h: clampInt(op.h, 0, 99, 0) };
      case "bulk":
        if (["c", "h", "both"].indexOf(op.key) === -1) return null;
        return { t: "bulk", key: op.key, val: clampInt(op.val, 0, 99, 0) };
      case "clear": return { t: "clear" };
    }
    return null;
  }

  /* 상태에 op 적용 (상태를 직접 바꿈). 화면 안내용 정보를 돌려준다 */
  function applyLegOp(s, op) {
    var letters = lettersOf(parsePattern(s.pattern));
    var sort = seatSorter(letters);
    function expand(ids) {
      var grew = false;
      ids.forEach(function (id) {
        var r = rowOf(id);
        if (r < s.from) { s.from = r; grew = true; }
        if (r > s.to) { s.to = r; grew = true; }
      });
      return grew;
    }
    switch (op.t) {
      case "flight": s.flight = op.v; return {};
      case "layout": {
        s.pattern = op.pattern;
        letters = lettersOf(parsePattern(s.pattern));
        var kept = [], dropped = 0;
        s.ours.forEach(function (id) { if (letters.indexOf(id.slice(-1)) !== -1) kept.push(id); else dropped++; });
        kept.sort(seatSorter(letters));
        s.ours = kept;
        return { dropped: dropped };
      }
      case "range": {
        var a = op.from, b = op.to;
        if (b < a) { var t = a; a = b; b = t; }
        s.from = a; s.to = b;
        return {};
      }
      case "mark": {
        var seen = {}, ok = [], bad = [];
        op.ids.forEach(function (id) {
          if (seen[id]) return;
          seen[id] = 1;
          (letters.indexOf(id.slice(-1)) !== -1 ? ok : bad).push(id);
        });
        if (!ok.length) return { marked: 0, bad: bad, grew: false };
        ok.sort(sort);
        s.ours = ok;
        return { marked: ok.length, bad: bad, grew: expand(ok) };
      }
      case "unmark": s.ours = []; return {};
      case "toggle": {
        var i = s.ours.indexOf(op.id);
        if (i !== -1) { s.ours.splice(i, 1); return { added: false }; }
        if (letters.indexOf(op.id.slice(-1)) === -1) return { added: false };
        s.ours.push(op.id);
        s.ours.sort(sort);
        expand([op.id]);
        return { added: true };
      }
      case "name":
        if (op.v) s.names[op.id] = op.v; else delete s.names[op.id];
        return {};
      case "bag":
        if (op.c || op.h) s.bags[op.id] = { c: op.c, h: op.h }; else delete s.bags[op.id];
        return {};
      case "bulk":
        s.ours.forEach(function (id) {
          var cur = s.bags[id] || { c: 0, h: 0 };
          var nb = { c: cur.c, h: cur.h };
          if (op.key === "both") { nb.c = op.val; nb.h = op.val; } else nb[op.key] = op.val;
          if (nb.c || nb.h) s.bags[id] = nb; else delete s.bags[id];
        });
        return {};
      case "clear": s.names = {}; s.bags = {}; return {};
    }
    return {};
  }

  return {
    MAX_ROW: MAX_ROW, NAME_MAX: NAME_MAX, FLIGHT_MAX: FLIGHT_MAX,
    parsePattern: parsePattern, patternString: patternString, lettersOf: lettersOf,
    countSeats: countSeats, validGroups: validGroups, seatSorter: seatSorter,
    cleanName: cleanName, cleanFlight: cleanFlight, isSeat: isSeat, rowOf: rowOf,
    defaultState: defaultState, normalizeState: normalizeState,
    LEGS: LEGS, defaultRoom: defaultRoom, normalizeRoom: normalizeRoom,
    sanitizeOp: sanitizeOp, applyOp: applyOp, applyLegOp: applyLegOp
  };
});
