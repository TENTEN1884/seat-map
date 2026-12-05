/* 방(좌배도) 목록 공통: 한국 시간 기준 날짜·기간·상태 계산 */
(function (root) {
  "use strict";
  var SLOTS = 5;
  var DOW = ["일", "월", "화", "수", "목", "금", "토"];

  function kstToday() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  }
  function ms(d) { var p = String(d).split("-"); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
  function diffDays(a, b) { return Math.round((ms(b) - ms(a)) / 86400000); }        // b - a
  function addDays(d, n) { return new Date(ms(d) + n * 86400000).toISOString().slice(0, 10); }
  function fmt(d) { var t = new Date(ms(d)); return (t.getUTCMonth() + 1) + "." + t.getUTCDate() + "(" + DOW[t.getUTCDay()] + ")"; }
  function period(b) { return b.start_date === b.end_date ? fmt(b.start_date) : fmt(b.start_date) + " – " + fmt(b.end_date); }
  function lastViewDay(b) { return addDays(b.end_date, 1); }

  /* soon: 출발 전 · live: 기간 중 · last: 종료일 다음 날(열람만 가능한 마지막 날) */
  function status(b, today) {
    today = today || kstToday();
    var toStart = diffDays(today, b.start_date), toEnd = diffDays(today, b.end_date);
    if (toStart > 0) return { key: "soon", label: toStart === 1 ? "내일 출발" : "출발 D-" + toStart };
    if (toEnd >= 0) return { key: "live", label: "진행 중 · " + (1 - toStart) + "일차" };
    if (toEnd === -1) return { key: "last", label: "기간 종료 · 오늘까지 열람" };
    return { key: "over", label: "종료" };
  }
  function isActive(b, today) {
    return !!b && !b.closed_at && diffDays(today || kstToday(), lastViewDay(b)) >= 0;
  }

  function errorText(err) {
    var m = String((err && err.message) || err || "");
    if (/5 slots/.test(m)) return "5개 자리가 모두 사용 중입니다. 끝난 방을 종료하거나 기간이 지나길 기다려 주세요.";
    if (/already over/.test(m)) return "이미 지난 기간입니다. 종료일을 확인해 주세요.";
    if (/bad dates/.test(m)) return "종료일이 시작일보다 빠릅니다.";
    if (/too long/.test(m)) return "기간은 최대 90일까지 설정할 수 있습니다.";
    if (/team name/.test(m)) return "팀 이름을 1~30자로 입력해 주세요.";
    if (/room closed/.test(m)) return "이미 종료된 방입니다.";
    return "처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";
  }

  root.SeatBoards = {
    SLOTS: SLOTS, kstToday: kstToday, diffDays: diffDays, addDays: addDays,
    fmt: fmt, period: period, lastViewDay: lastViewDay, status: status, isActive: isActive, errorText: errorText,
    LOBBY_CHANNEL: "seatmap-lobby"
  };
})(window);
