(function () {
  "use strict";
  var S = window.SeatShared;

  /* ================= 접속 정보 ================= */
  /* 방 이름: 주소의 ?room= 값. 없으면 전체 일정(목록)으로 */
  var room = (new URLSearchParams(location.search).get("room") || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  if (!room) { location.replace("./"); return; }
  var B = window.SeatBoards;
  var R = window.SeatRoster;
  var board = null, ended = false;
  var clientId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  /* 서버와 공유되는 상태 */
  var LEG_LABEL = { out: "출국편", ret: "귀국편" };
  var full = S.defaultRoom();
  var leg = (new URLSearchParams(location.search).get("leg") === "ret") ? "ret" : "out";
  var legFromUrl = /[?&]leg=(out|ret)/.test(location.search);
  var state = full[leg];
  var unseen = { out: false, ret: false };   // 다른 사람이 안 보고 있는 편을 수정했는지
  var rev = 0, ready = false;

  /* 동기화 보조: 내가 보낸 op의 콜백, 아직 서버에서 돌아오지 않은 변경, 보내기 대기 중 타이머 */
  var opSeq = 0, pending = {}, inflight = {}, timers = {};

  /* 이 브라우저에만 있는 화면 설정 */
  var ui = {
    compact: store("seat.compact") === "1",
    selecting: false,
    filter: "all",
    pasteDirty: false
  };

  /* 파생 값 & DOM 캐시 */
  var groups = [], LETTERS = [], COLS = [], oursSet = {}, ORDER = [];
  var cells = {}, nameEls = {}, badges = {}, tRows = {};

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function store(k, v) {
    try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; }
  }
  var cabin = $("cabin"), tableHost = $("tableHost");

  /* ================= 상태 헬퍼 ================= */
  function derive() {
    groups = S.parsePattern(state.pattern);
    LETTERS = S.lettersOf(groups);
    COLS = [];
    groups.forEach(function (g, i) { if (i) COLS.push("|"); g.forEach(function (c) { COLS.push(c); }); });
    oursSet = {};
    state.ours.forEach(function (id) { oursSet[id] = true; });
  }
  function bag(id) { return state.bags[id] || { c: 0, h: 0 }; }
  function bagTotal(id) { var b = bag(id); return (b.c | 0) + (b.h | 0); }
  function nameOf(id) { return state.names[id] || ""; }
  function shapeString() { return groups.map(function (g) { return g.length; }).join("-"); }
  function lettersLabel() { return groups.map(function (g) { return g.join(" "); }).join(" · "); }

  function seatNote() {
    var win = [], aisle = [], mid = [];
    groups.forEach(function (g, i) {
      g.forEach(function (c, j) {
        var isWin = (i === 0 && j === 0) || (i === groups.length - 1 && j === g.length - 1);
        var isAisle = (i > 0 && j === 0) || (i < groups.length - 1 && j === g.length - 1);
        (isWin ? win : isAisle ? aisle : mid).push(c);
      });
    });
    var bits = [];
    if (win.length) bits.push("창측 " + win.join("·"));
    if (aisle.length) bits.push("통로 " + aisle.join("·"));
    if (mid.length) bits.push("가운데 " + mid.join("·"));
    return bits.join(" · ");
  }

  /* ================= 서버 통신 ================= */
  function keyOf(op) {
    if (op.t === "name" || op.t === "bag") return op.leg + ":" + op.t + ":" + op.id;
    if (op.t === "flight") return op.leg + ":flight";
    return null;
  }
  /* 아직 서버에 확정되지 않은 내 변경이 있는 칸인지 */
  function held(key) { return !!(key && (inflight[key] || timers[key])); }

  /* ---------- Supabase ---------- */
  var CFG = window.SEAT_CONFIG || {};
  var sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, {
    auth: { persistSession: false },
    realtime: { params: { eventsPerSecond: 30 } }
  });

  var sendChain = Promise.resolve();
  function send(op, onApplied) {
    if (!op.leg) op.leg = leg;
    var opId = clientId + ":" + (++opSeq);
    if (onApplied) pending[opId] = onApplied;
    var key = keyOf(op);
    if (key) inflight[key] = (inflight[key] || 0) + 1;
    /* 보낸 순서대로 서버에 도착하도록 한 번에 하나씩 전송 (빠르게 + 두 번 눌러도 2가 되게) */
    sendChain = sendChain.then(function () {
      return sb.rpc("push_op", { p_room: room, p_op: op, p_by: clientId, p_op_id: opId });
    }).then(function (res) {
      if (res.error) throw res.error;
    }).catch(function (err) {
      delete pending[opId];
      if (/room closed/.test(String(err && err.message))) { showEnded(); return; }
      toast("저장하지 못했습니다 · 다시 연결합니다");
      reconnect();
    });
  }
  function sendLater(op, ms) {
    var key = keyOf(op);
    clearTimeout(timers[key]);
    timers[key] = setTimeout(function () { delete timers[key]; send(op); }, ms);
  }

  /* 실시간 수신: room_ops 에 새 행이 생기면 rev 순서대로 적용.
     순서가 비면(gap) DB에서 빠진 변경을 가져와 채운다 */
  var channel = null, synced = false, buffer = {}, gapFetching = false, retryTimer = null;
  var snapRev = 0, snapTimer = null;

  function connect() {
    if (ended) return;
    clearTimeout(retryTimer);
    synced = false; buffer = {};
    setConn(ready ? "reconnecting" : "connecting");
    if (channel) { var old = channel; channel = null; sb.removeChannel(old); }
    var ch = sb.channel("seatmap:" + room, { config: { presence: { key: clientId } } });
    channel = ch;
    ch.on("postgres_changes", { event: "INSERT", schema: "public", table: "room_ops", filter: "room=eq." + room },
      function (p) { if (channel === ch) onRow(p.new); })
      .on("postgres_changes", { event: "*", schema: "public", table: "boards", filter: "id=eq." + room },
        function (p) { if (channel === ch && p.new && p.new.id) setBoard(p.new); })
      .on("presence", { event: "sync" }, function () {
        if (channel === ch) setPresence(Object.keys(ch.presenceState()).length);
      })
      .subscribe(function (status) {
        if (channel !== ch) return;
        if (status === "SUBSCRIBED") {
          ch.track({ at: Date.now() });
          loadInitial().catch(function () { setConn("reconnecting"); retryTimer = setTimeout(connect, 3000); });
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          synced = false;
          setConn("reconnecting");
          clearTimeout(retryTimer);
          retryTimer = setTimeout(connect, 3000);
        }
      });
  }
  function reconnect() { connect(); }

  /* ---------- 방 정보 (팀 · 기간) ---------- */
  function setBoard(b) {
    if (!B.isActive(b)) { showEnded(); return; }
    board = b;
    var st = B.status(b);
    $("slotBadge").textContent = b.slot + "/" + B.SLOTS;
    $("teamName").textContent = b.team;
    $("artistTag").textContent = b.artist || "";
    $("artistTag").hidden = !b.artist;
    $("periodLabel").textContent = B.period(b) + " · " + B.fmt(B.lastViewDay(b)) + "까지 열람";
    var pill = $("statusPill");
    pill.textContent = st.label;
    pill.className = "status s-" + st.key;
    renderTabs();
    if (pickId) renderPicker();
    document.title = b.team + " · " + LEG_LABEL[leg] + (state.flight ? " " + state.flight : "") + " · 좌배도";
  }

  function showEnded() {
    if (ended) return;
    ended = true;
    clearTimeout(retryTimer);
    if (channel) { var old = channel; channel = null; sb.removeChannel(old); }
    if (picker.open) picker.close();
    $("roomView").hidden = true;
    $("netbar").hidden = true;
    document.body.classList.remove("is-loading", "is-offline");
    $("endedView").hidden = false;
    document.title = "열 수 없는 방 · 좌배도";
  }

  /* 목록에서 이 방을 종료하면 바로 알림 받기 */
  sb.channel(B.LOBBY_CHANNEL).on("broadcast", { event: "changed" }, function (m) {
    if (m.payload && m.payload.closed === room) showEnded();
  }).subscribe();

  /* 휴대폰: 화면이 꺼졌다 켜지거나 다른 앱에 다녀오면 연결이 끊겨 있을 수 있으니 다시 동기화 */
  var hiddenAt = 0;
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (!ended && ready && hiddenAt && Date.now() - hiddenAt > 20000) connect();
    hiddenAt = 0;
  });
  window.addEventListener("online", function () { if (!ended && ready) connect(); });

  /* 날짜가 지나 기간이 끝났는지 1분마다 확인 */
  setInterval(function () {
    if (ended || !board) return;
    if (!B.isActive(board)) { showEnded(); return; }
    setBoard(board);
  }, 60000);

  async function fetchOps(afterRev) {
    var out = [], from = afterRev;
    for (;;) {
      var res = await sb.from("room_ops").select("rev,op,by,op_id").eq("room", room)
        .gt("rev", from).order("rev", { ascending: true }).limit(1000);
      if (res.error) throw res.error;
      out = out.concat(res.data);
      if (res.data.length < 1000) return out;
      from = res.data[res.data.length - 1].rev;
    }
  }

  async function loadInitial() {
    var bres = await sb.from("boards").select("id,slot,team,artist,flight,flight_ret,start_date,end_date,closed_at").eq("id", room).maybeSingle();
    if (bres.error) throw bres.error;
    if (!bres.data || !B.isActive(bres.data)) { showEnded(); return; }
    setBoard(bres.data);
    var res = await sb.from("rooms").select("state,snap_rev").eq("id", room).maybeSingle();
    if (res.error) throw res.error;
    var base = res.data ? S.normalizeRoom(res.data.state) : S.defaultRoom();
    var baseRev = res.data ? Number(res.data.snap_rev) : 0;
    var ops = await fetchOps(baseRev);

    full = base; state = full[leg]; rev = baseRev; snapRev = baseRev;
    inflight = {};   // 대기 중 타이머(timers)는 그대로 두어 곧 전송되게 한다
    ops.forEach(function (row) { replayRow(row); });
    synced = true;
    drain(true);

    var first = !ready;
    ready = true;
    if (first && !legFromUrl && board && B.diffDays(B.kstToday(), board.start_date) < 0) {
      leg = "ret"; state = full[leg];   // 출국일이 지났으면 귀국편부터 보여주기
    }
    document.body.classList.remove("is-loading");
    setConn("online");
    renderAll();
    if (first && state.ours.length) $("settingsFold").open = false;
    maybeSnapshot();
  }

  /* 화면 갱신 없이 상태에만 적용 (처음 불러올 때) */
  function replayRow(row) {
    var r = Number(row.rev);
    if (r <= rev) return;
    rev = r;
    var op = S.sanitizeOp(row.op);
    if (op) S.applyOp(full, op);
  }

  function onRow(row) {
    if (!row || row.rev == null) return;
    buffer[Number(row.rev)] = row;
    if (synced) drain(false);
  }

  function drain(quiet) {
    while (buffer[rev + 1]) {
      var row = buffer[rev + 1];
      delete buffer[rev + 1];
      if (quiet) replayRow(row);
      else applyRow(row);
    }
    Object.keys(buffer).forEach(function (k) { if (+k <= rev) delete buffer[k]; });
    if (Object.keys(buffer).length && !gapFetching) {
      gapFetching = true;
      fetchOps(rev).then(function (rows) {
        rows.forEach(function (r) { if (Number(r.rev) > rev) buffer[Number(r.rev)] = r; });
      }).catch(function () {}).then(function () {
        gapFetching = false;
        if (synced) drain(false);
      });
    }
  }

  function applyRow(row) {
    var r = Number(row.rev);
    var op = S.sanitizeOp(row.op);
    if (!op) { rev = r; return; }
    onOp({ rev: r, op: op, by: row.by, opId: row.op_id });
    maybeSnapshot();
  }

  /* 25개 변경마다 전체 상태를 스냅샷으로 저장 → 다음 접속이 빨라짐.
     내 변경이 아직 확정 전이면 상태가 서버 순서와 다를 수 있으니 미룬다 */
  function maybeSnapshot() {
    if (rev - snapRev < 25 || snapTimer) return;
    snapTimer = setTimeout(function () {
      snapTimer = null;
      if (Object.keys(inflight).length || Object.keys(timers).length) { maybeSnapshot(); return; }
      var r = rev;
      sb.rpc("save_snapshot", { p_room: room, p_rev: r, p_state: full }).then(function (res) {
        if (!res.error) snapRev = Math.max(snapRev, r);
      });
    }, 1500 + Math.random() * 2000);
  }

  function onOp(m) {
    if (m.rev <= rev) return;
    rev = m.rev;
    var op = m.op, mine = m.by === clientId, key = keyOf(op);

    if (key && mine) {
      inflight[key]--;
      if (inflight[key] <= 0) delete inflight[key];
    }
    /* 내가 아직 보내는 중인 칸이면 무시: 내 변경이 서버에서 이 op보다 뒤에 오므로 최종값은 내 것 */
    if (held(key)) return;

    var info = S.applyOp(full, op);

    if (op.leg !== leg) {
      if (!mine) unseen[op.leg] = true;
      renderTabs();
      if (mine && pending[m.opId]) { var cb0 = pending[m.opId]; delete pending[m.opId]; cb0(info); }
      else if (!mine && ["layout", "range", "mark", "unmark", "bulk", "clear"].indexOf(op.t) !== -1) {
        toast("다른 사람이 " + LEG_LABEL[op.leg] + "을 수정했습니다", true);
      }
      return;
    }

    switch (op.t) {
      case "name":
        paintName(op.id); tally();
        if (!mine) pulse(op.id);
        break;
      case "bag":
        paintBag(op.id); tally();
        if (!mine) pulse(op.id);
        break;
      case "flight":
        setIfIdle($("flightNo"), state.flight);
        syncHeader(); renderTabs();
        break;
      case "bulk":
        state.ours.forEach(function (id) { paintBag(id); });
        tally();
        break;
      default:
        renderAll();
        if (op.t === "toggle" && !mine) pulse(op.id);
    }

    if (mine && pending[m.opId]) { var cb = pending[m.opId]; delete pending[m.opId]; cb(info); }
    else if (!mine) announceRemote(op, info);
    if (pickId) renderPicker();
  }

  function announceRemote(op, info) {
    var who = "다른 사람이 " + LEG_LABEL[op.leg] + " ";
    var msg = {
      layout: who + "좌석 배열을 " + shapeString() + "로 바꿨습니다",
      range: who + "열 범위를 " + state.from + "–" + state.to + "열로 바꿨습니다",
      mark: who + "우리 좌석을 " + state.ours.length + "석으로 다시 표시했습니다",
      unmark: who + "우리 좌석 표시를 해제했습니다",
      bulk: who + "수하물 수량을 일괄 변경했습니다",
      clear: who + "이름과 수하물을 모두 지웠습니다"
    }[op.t];
    if (msg) toast(msg, true);
  }

  /* ================= 연결 표시 ================= */
  var presence = 0;
  function setPresence(n) { presence = n; if (synced) setConn("online"); }
  function setConn(s) {
    var live = $("live");
    var bar = $("netbar");
    if (s === "online") {
      live.dataset.state = "online";
      $("liveText").textContent = presence > 1 ? "실시간 · " + presence + "명 접속 중" : "실시간 · 나만 접속";
      live.title = "방: " + room;
      bar.hidden = true;
      document.body.classList.remove("is-offline");
    } else if (s === "connecting") {
      live.dataset.state = "connecting";
      $("liveText").textContent = "연결 중…";
    } else {
      live.dataset.state = "offline";
      $("liveText").textContent = "연결 끊김";
      if (ready) {
        bar.hidden = false;
        document.body.classList.add("is-offline");
      }
    }
  }

  /* ================= 렌더링 ================= */
  function setIfIdle(input, v) {
    v = String(v);
    if (document.activeElement !== input && input.value !== v) input.value = v;
  }

  function renderAll() {
    /* 다시 그려도 입력 중이던 칸의 포커스·커서를 유지 */
    var a = document.activeElement, aid = a && a.id, sel = null;
    if (a && a.tagName === "INPUT" && a.type === "text") { try { sel = [a.selectionStart, a.selectionEnd]; } catch (e) {} }

    derive();
    syncControls();
    buildMap();
    buildTable();
    syncHeader();
    tally();
    renderTabs();
    if (pickId) renderPicker();

    if (aid && !document.body.contains(a)) {
      var n = $(aid);
      if (n) {
        n.focus({ preventScroll: true });
        if (sel) { try { n.setSelectionRange(sel[0], sel[1]); } catch (e) {} }
      }
    }
  }

  function syncControls() {
    setIfIdle($("flightNo"), state.flight);
    setIfIdle($("pattern"), state.pattern);
    var known = Array.prototype.some.call($("preset").options, function (o) { return o.value === state.pattern; });
    if (document.activeElement !== $("preset")) $("preset").value = known ? state.pattern : "__custom";
    setIfIdle($("rowFrom"), state.from);
    setIfIdle($("rowTo"), state.to);
    if (!ui.pasteDirty) setIfIdle($("seatPaste"), state.ours.join(" "));
    setPatNote(shapeString() + " 배열 · 한 열에 " + LETTERS.length + "석", false);
    setParseMsg(state.ours.length ? state.ours.length + "석 표시됨" : "아직 표시된 좌석이 없습니다", false);
    $("resetBtn").disabled = !state.ours.length;
    $("compactToggle").checked = ui.compact;
    $("selectToggle").checked = ui.selecting;
  }

  function syncHeader() {
    $("h1Leg").textContent = LEG_LABEL[leg];
    $("h1Flight").textContent = state.flight || "편명 미입력";
    $("h1Flight").classList.toggle("unset", !state.flight);
    document.title = (board ? board.team + " · " : "") + LEG_LABEL[leg] + (state.flight ? " " + state.flight : "") + " · 좌배도";
    var ll = $("layoutLabel");
    ll.textContent = "";
    ll.appendChild(el("b", null, shapeString()));
    ll.appendChild(document.createTextNode(" · " + lettersLabel()));
    $("mapMeta").textContent = shapeString() + " · " + state.from + "–" + state.to + "열";
    $("rangeLabel").textContent = state.from + "열 – " + state.to + "열";
    $("cellLabel").textContent = (state.to - state.from + 1) * LETTERS.length + "칸";
    $("settingsMeta").textContent = (state.flight || "—") + " · " + shapeString() + (state.ours.length ? " · " + state.ours.length + "석" : "");
    $("seatNote").textContent = seatNote() +
      " · 위탁 = 카운터에서 부치는 수하물, 핸드캐리 = 기내 반입. 좌석 칸 오른쪽 위 숫자는 그 사람의 수하물 합계입니다.";
  }

  function setPatNote(msg, bad) {
    var n = $("patNote");
    n.textContent = msg;
    n.classList.toggle("bad", !!bad);
  }
  function setParseMsg(text, kind) {
    var n = $("parseMsg");
    n.textContent = text;
    n.classList.toggle("warn", kind === "warn");
    n.classList.toggle("ok", kind === "ok");
  }

  /* ---------- 좌석도 ---------- */
  function buildMap() {
    cabin.textContent = "";
    cells = {}; nameEls = {}; badges = {}; ORDER = [];
    cabin.classList.toggle("selecting", ui.selecting);
    cabin.classList.toggle("has-ours", state.ours.length > 0);

    var hd = el("div", "colhead");
    hd.appendChild(el("div", "rowlab"));
    COLS.forEach(function (c) {
      hd.appendChild(c === "|" ? el("div", "aisle", "·") : el("div", "ch", c));
    });
    cabin.appendChild(hd);

    var compact = ui.compact && state.ours.length > 0;
    var skipped = 0;
    function gap() {
      if (!skipped) return;
      cabin.appendChild(el("div", "gaprow", skipped + "열 생략"));
      skipped = 0;
    }

    for (var r = state.from; r <= state.to; r++) {
      var any = LETTERS.some(function (c) { return oursSet[r + c]; });
      if (compact && !any) { skipped++; continue; }
      gap();
      var row = el("div", "seatrow" + (any ? " has-ours" : ""));
      row.appendChild(el("div", "rowlab", String(r)));
      COLS.forEach(function (c) {
        if (c === "|") row.appendChild(el("div", "aisle"));
        else makeSeat(row, r + c);
      });
      cabin.appendChild(row);
    }
    gap();

    var outside = state.ours.filter(function (id) { var n = S.rowOf(id); return n < state.from || n > state.to; });
    var hint = $("mapHint");
    hint.textContent = "";
    if (ui.selecting) {
      hint.innerHTML = "<b>좌석 선택 모드</b> — 좌석을 누르면 우리 좌석에 추가·해제됩니다. 탑승자를 고르려면 모드를 끄세요.";
    } else if (!state.ours.length) {
      hint.textContent = "위 설정에 좌석 번호를 붙여넣거나, ‘좌석 선택 모드’를 켜고 좌석을 눌러 우리 좌석을 표시하세요.";
    } else if (!state.ours.some(function (sid) { return nameOf(sid); })) {
      hint.textContent = "좌석을 누르면 아티스트 멤버·팀원 중에서 앉을 사람을 고를 수 있어요.";
    } else if (outside.length) {
      hint.textContent = "현재 열 범위 밖 좌석 " + outside.length + "석(" + outside.slice(0, 4).join(", ") + (outside.length > 4 ? "…" : "") + ")은 좌석도에 보이지 않습니다.";
    }
  }

  function makeSeat(row, id) {
    var ours = !!oursSet[id];
    var cell = el("div", "seat" + (ours ? " ours" : "") + (nameOf(id).trim() ? " filled" : ""));
    cell.title = id + (nameOf(id) ? " · " + nameOf(id) : "");

    var code = el("div", "code");
    code.appendChild(el("span", null, id));
    var badge = el("span", "bag");
    code.appendChild(badge);

    var nm = el("span", "nm", nameOf(id));
    cell.id = "seat-" + id;
    cell.tabIndex = 0;
    cell.setAttribute("role", "button");

    if (ui.selecting) {
      cell.setAttribute("aria-pressed", ours ? "true" : "false");
      cell.setAttribute("aria-label", id + (ours ? " 우리 좌석에서 빼기" : " 우리 좌석에 추가"));
      cell.addEventListener("click", function () { send({ t: "toggle", id: id }); });
      cell.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); send({ t: "toggle", id: id }); }
      });
    } else {
      seatLabel(cell, id);
      cell.addEventListener("click", function () { openPicker(id); });
      cell.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPicker(id); }
      });
    }

    cell.appendChild(code);
    cell.appendChild(nm);
    row.appendChild(cell);
    cells[id] = cell; nameEls[id] = nm; badges[id] = badge;
    ORDER.push(id);
    paintBadge(id);
  }

  function paintBadge(id) {
    if (!badges[id]) return;
    var t = bagTotal(id);
    badges[id].textContent = t > 0 ? String(t) : "";
  }

  function seatLabel(cell, id) {
    var v = nameOf(id);
    cell.setAttribute("aria-label", id + " · " + (v || "탑승자 미지정") + " · 눌러서 탑승자 고르기");
  }
  function paintName(id) {
    var v = nameOf(id);
    if (nameEls[id]) nameEls[id].textContent = v;
    if (cells[id]) {
      cells[id].classList.toggle("filled", v.trim().length > 0);
      cells[id].title = id + (v ? " · " + v : "");
      if (!ui.selecting) seatLabel(cells[id], id);
    }
    var t = tRows[id];
    if (t) paintNameBtn(t.name, id);
  }
  function paintNameBtn(btn, id) {
    var v = nameOf(id);
    btn.textContent = v || "탑승자 선택";
    btn.classList.toggle("unset", !v);
    btn.setAttribute("aria-label", id + " 탑승자: " + (v || "미지정") + " · 눌러서 고르기");
  }

  function paintBag(id) {
    paintBadge(id);
    var t = tRows[id];
    if (!t) return;
    var b = bag(id);
    [["c", t.ck], ["h", t.hc]].forEach(function (p) {
      var v = b[p[0]] | 0;
      p[1].out.value = String(v);
      p[1].out.textContent = String(v);
      p[1].wrap.classList.toggle("set", v > 0);
      p[1].minus.disabled = v <= 0;
      p[1].plus.disabled = v >= 99;
    });
    var tot = bagTotal(id);
    t.tot.textContent = tot > 0 ? String(tot) : "–";
    t.tr.classList.toggle("has-bag", tot > 0);
  }

  function pulse(id) {
    [cells[id], tRows[id] && tRows[id].tr].forEach(function (n) {
      if (!n) return;
      n.classList.remove("pulse");
      void n.offsetWidth;
      n.classList.add("pulse");
      setTimeout(function () { n.classList.remove("pulse"); }, 1500);
    });
  }

  /* ---------- 수하물 표 ---------- */
  function buildTable() {
    tableHost.textContent = "";
    tRows = {};
    $("tableMeta").textContent = state.ours.length + "명";

    if (!state.ours.length) {
      var e = el("div", "empty");
      e.innerHTML = "아직 우리 좌석이 없습니다.<br>좌석 번호를 붙여넣고 <b>우리 좌석 표시</b>를 누르거나, 좌석도에서 <b>좌석 선택 모드</b>로 고르면<br>그 좌석들이 여기에 인원별 수하물 표로 나옵니다.";
      tableHost.appendChild(e);
      return;
    }

    var list = state.ours.filter(function (id) {
      return ui.filter !== "todo" || !nameOf(id).trim();
    });
    if (!list.length) {
      tableHost.appendChild(el("div", "empty", "모든 좌석에 탑승자가 지정되었습니다."));
      return;
    }

    var scroll = el("div", "table-scroll");
    var tbl = el("table");
    var thead = el("thead"), hr = el("tr");
    [["좌석", ""], ["탑승자", ""], ["위탁", "num"], ["핸드캐리", "num"], ["합계", "num"]].forEach(function (h) {
      var th = el("th", h[1], h[0]);
      th.scope = "col";
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    tbl.appendChild(thead);

    var tbody = el("tbody");
    list.forEach(function (id) {
      var tr = el("tr");

      var tdS = el("td", "seatcode");
      var jump = el("button", null, id);
      jump.type = "button";
      jump.title = "좌석도에서 " + id + " 보기";
      jump.addEventListener("click", function () { jumpTo(id); });
      tdS.appendChild(jump);
      tr.appendChild(tdS);

      var tdN = el("td");
      var ni = el("button", "namebtn");
      ni.type = "button"; ni.id = "tname-" + id;
      paintNameBtn(ni, id);
      ni.addEventListener("click", function () { openPicker(id); });
      tdN.appendChild(ni);
      tr.appendChild(tdN);

      var ck = stepper(id, "c", "위탁");
      var hc = stepper(id, "h", "핸드캐리");
      tr.appendChild(ck.td);
      tr.appendChild(hc.td);

      var tdT = el("td", "total");
      tdT.setAttribute("data-label", "합계");
      tr.appendChild(tdT);

      tbody.appendChild(tr);
      tRows[id] = { tr: tr, name: ni, ck: ck, hc: hc, tot: tdT };
      paintBag(id);
    });
    tbl.appendChild(tbody);

    var tfoot = el("tfoot"), fr = el("tr");
    var f1 = el("td", "flab", ui.filter === "todo" ? "합계 (전체 인원 기준)" : "합계");
    f1.colSpan = 2;
    fr.appendChild(f1);
    ["footCk", "footHc", "footTot"].forEach(function (fid) { var td = el("td"); td.id = fid; fr.appendChild(td); });
    tfoot.appendChild(fr);
    tbl.appendChild(tfoot);

    scroll.appendChild(tbl);
    tableHost.appendChild(scroll);
  }

  function stepper(id, key, label) {
    var td = el("td", "num");
    td.setAttribute("data-label", label);
    var wrap = el("div", "stepper");
    var minus = el("button", null, "−");
    var out = el("output");
    var plus = el("button", null, "+");
    minus.type = plus.type = "button";
    minus.id = "st-" + key + "-m-" + id;
    plus.id = "st-" + key + "-p-" + id;
    minus.setAttribute("aria-label", id + " " + label + " 하나 빼기");
    plus.setAttribute("aria-label", id + " " + label + " 하나 더하기");
    out.setAttribute("aria-label", id + " " + label + " 개수");
    minus.addEventListener("click", function () { setBag(id, key, (bag(id)[key] | 0) - 1); });
    plus.addEventListener("click", function () { setBag(id, key, (bag(id)[key] | 0) + 1); });
    wrap.appendChild(minus); wrap.appendChild(out); wrap.appendChild(plus);
    td.appendChild(wrap);
    return { td: td, wrap: wrap, out: out, minus: minus, plus: plus };
  }

  function jumpTo(id) {
    var c = cells[id];
    if (!c) {
      toast(id + "은(는) 지금 좌석도에 보이지 않습니다 (열 범위 확인)");
      return;
    }
    c.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center", inline: "center" });
    pulse(id);
    c.focus({ preventScroll: true });
  }

  function tally() {
    var done = 0, ck = 0, hc = 0, n = state.ours.length;
    state.ours.forEach(function (id) {
      if (nameOf(id).trim()) done++;
      var b = bag(id);
      ck += (b.c | 0); hc += (b.h | 0);
    });
    $("paxN").textContent = n;
    $("doneN").textContent = done;
    $("doneOf").textContent = "/" + n;
    $("doneBar").style.width = n ? (done / n * 100) + "%" : "0";
    $("ckN").textContent = ck;
    $("hcN").textContent = hc;
    $("fAll").textContent = n;
    $("fTodo").textContent = n - done;
    var f;
    if ((f = $("footCk"))) f.textContent = ck;
    if ((f = $("footHc"))) f.textContent = hc;
    if ((f = $("footTot"))) f.textContent = ck + hc;
    $("settingsMeta").textContent = LEG_LABEL[leg] + " · " + (state.flight || "편명 미입력") + " · " + shapeString() + (n ? " · " + n + "석" : "");
    renderTabs();
  }

  /* ================= 출국편 / 귀국편 탭 ================= */
  function legSummary(l) {
    var st = full[l], done = 0, bags = 0;
    st.ours.forEach(function (id) {
      if ((st.names[id] || "").trim()) done++;
      var b = st.bags[id];
      if (b) bags += (b.c | 0) + (b.h | 0);
    });
    return { pax: st.ours.length, done: done, bags: bags };
  }
  function renderTabs() {
    ["out", "ret"].forEach(function (l) {
      var t = $("tab-" + l);
      if (!t) return;
      var st = full[l], sum = legSummary(l);
      var date = board ? B.fmt(l === "out" ? board.start_date : board.end_date) : "";
      t.setAttribute("aria-selected", l === leg ? "true" : "false");
      t.tabIndex = l === leg ? 0 : -1;
      t.querySelector(".tab-date").textContent = date;
      t.querySelector(".tab-flight").textContent = st.flight || "편명 미입력";
      t.querySelector(".tab-flight").classList.toggle("unset", !st.flight);
      t.querySelector(".tab-sum").textContent = sum.pax
        ? sum.pax + "명 · 이름 " + sum.done + "/" + sum.pax + " · 수하물 " + sum.bags + "개"
        : "좌석 미표시";
      t.classList.toggle("has-news", !!unseen[l] && l !== leg);
    });
  }
  function switchLeg(l) {
    if (l === leg) return;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    leg = l;
    state = full[leg];
    unseen[l] = false;
    ui.pasteDirty = false;
    var p = new URLSearchParams(location.search);
    p.set("leg", l);
    history.replaceState(null, "", location.pathname + "?" + p.toString());
    renderAll();
    $("settingsFold").open = !state.ours.length;
  }
  ["out", "ret"].forEach(function (l) {
    $("tab-" + l).addEventListener("click", function () { switchLeg(l); });
    $("tab-" + l).addEventListener("keydown", function (e) {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        var other = l === "out" ? "ret" : "out";
        switchLeg(other);
        $("tab-" + other).focus();
      }
    });
  });

  /* ================= 사용자 입력 → 변경 ================= */
  function setName(id, v) {
    var op = { t: "name", leg: leg, id: id, v: S.cleanName(v).trim() };
    var key = keyOf(op);
    clearTimeout(timers[key]); delete timers[key];
    S.applyOp(full, op);       // 내 화면엔 즉시 반영
    paintName(id);
    tally();
    send(op);
  }

  /* ================= 탑승자 고르기 ================= */
  var picker = $("picker"), pickId = null;

  /* 이 편에서 그 이름이 앉아 있는 다른 좌석들 */
  function seatsOf(person, except) {
    return Object.keys(state.names).filter(function (k) { return k !== except && state.names[k] === person; })
      .sort(function (a, b) { return S.rowOf(a) - S.rowOf(b) || (a < b ? -1 : 1); });
  }

  function openPicker(id) {
    if (ended || ui.selecting) return;
    pickId = id;
    $("pkInput").value = "";
    renderPicker();
    if (typeof picker.showModal === "function") picker.showModal(); else picker.setAttribute("open", "");
    var here = picker.querySelector(".pchip.is-here");
    if (here) here.focus(); else $("pkClose").focus();
    var body = $("pkBody");
    body.scrollTop = 0;
    if (here) here.scrollIntoView({ block: "nearest" });
  }
  function closePicker() { if (picker.open) picker.close(); else pickId = null; }
  picker.addEventListener("close", function () { pickId = null; });
  picker.addEventListener("click", function (e) { if (e.target === picker) closePicker(); });
  $("pkClose").addEventListener("click", closePicker);

  function renderPicker() {
    var id = pickId;
    if (!id) return;
    var cur = nameOf(id);
    $("pkTitle").textContent = id + " 좌석";
    $("pkSub").textContent = (board ? board.team + " · " : "") + LEG_LABEL[leg] + (state.flight ? " " + state.flight : "") +
      (oursSet[id] ? " · 누가 앉나요?" : " · 우리 좌석이 아니에요. 고르면 우리 좌석에도 추가됩니다");

    var body = $("pkBody"), top = body.scrollTop;
    body.textContent = "";
    var listed = {};
    var artist = board && R.artist(board.artist);

    /* 귀국편: 출국편에 탔던 사람은 또렷하게(출국 좌석 표시), 안 탔던 사람은 흐리게 */
    var outSeat = {}, outCount = 0;
    if (leg === "ret") {
      Object.keys(full.out.names).forEach(function (k) {
        var v = full.out.names[k];
        if (v && !outSeat[v]) { outSeat[v] = k; outCount++; }
      });
    }
    var compare = outCount > 0;
    if (compare) {
      var lg = el("p", "pk-legend");
      lg.appendChild(el("span", "lg-on", "출국편 탑승 " + outCount + "명"));
      lg.appendChild(document.createTextNode("은 또렷하게, 출국편에 없던 사람은 흐리게 보여요"));
      body.appendChild(lg);
    }
    var team = board && R.team(board.team);

    function section(title, kind, members, emptyText) {
      var sec = el("section", "pk-sec");
      var h = el("h3");
      h.appendChild(el("b", null, title));
      var seated = members.filter(function (m) { return seatsOf(m).length; }).length;
      var wentN = members.filter(function (m) { return outSeat[m]; }).length;
      h.appendChild(el("span", null, kind + (members.length ? " · " + seated + "/" + members.length + "명 배정" : "") +
        (compare && members.length ? " · 출국 " + wentN + "명" : "")));
      sec.appendChild(h);
      if (!members.length) { sec.appendChild(el("p", "pk-empty", emptyText)); body.appendChild(sec); return; }
      var grid = el("div", "pk-grid");
      members.forEach(function (m) {
        listed[m] = true;
        var b = el("button", "pchip");
        b.type = "button";
        b.appendChild(el("span", "pn", m));
        var at = seatsOf(m, id);
        if (m === cur) {
          b.classList.add("is-here");
          b.setAttribute("aria-pressed", "true");
          b.appendChild(el("span", "ps", "여기"));
        } else if (at.length) {
          b.classList.add("is-taken");
          b.appendChild(el("span", "ps", at[0]));
          b.title = m + " · 지금 " + at.join(", ") + " · 누르면 " + id + "로 옮깁니다";
        } else if (compare && outSeat[m]) {
          b.appendChild(el("span", "ps ps-out", "출국 " + outSeat[m]));
          b.title = m + " · 출국편 " + outSeat[m] + " 탑승 · 귀국편 아직 미지정";
        }
        if (compare) {
          b.classList.add(outSeat[m] ? "went-out" : "no-out");
          if (!outSeat[m] && m !== cur) b.title = m + " · 출국편에는 없던 사람" + (at.length ? " · 지금 " + at.join(", ") : "");
        }
        b.addEventListener("click", function () { assign(id, m, true); });
        grid.appendChild(b);
      });
      sec.appendChild(grid);
      body.appendChild(sec);
    }

    if (artist) section(artist.name, "아티스트", artist.members);
    else if (board && board.artist) section(board.artist, "아티스트", [], "등록된 멤버 명단이 없어요 · 아래에 직접 입력하세요");
    if (team) section(team.name, "팀원", team.members, "아직 등록된 팀원이 없어요 · 아래에 직접 입력하세요");
    else if (board) section(board.team, "팀원", [], "등록된 팀원 명단이 없어요 · 아래에 직접 입력하세요");

    /* 직접 입력해서 이 편에 앉아 있는 사람 (매니저 등) — 다른 좌석으로 옮길 때 쓰기 좋게 */
    var extra = [];
    function addExtra(names) {
      Object.keys(names).forEach(function (k) {
        var v = names[k];
        if (v && !listed[v] && extra.indexOf(v) === -1) extra.push(v);
      });
    }
    addExtra(state.names);
    if (compare) addExtra(full.out.names);   // 출국편에만 직접 입력한 사람(매니저 등)도 귀국편에서 바로 고르게
    if (extra.length) section("직접 입력한 사람", compare ? "출국·귀국편" : "이 편", extra);

    body.scrollTop = top;
    $("pkNow").textContent = cur ? "지금 " + cur : "비어 있는 자리";
    $("pkClear").hidden = !cur;
  }

  /* move: 명단에서 고른 사람이 다른 자리에 이미 있으면 그 자리는 비우고 이리로 옮김 */
  function assign(id, person, move) {
    person = S.cleanName(person).trim();
    if (!person) return;
    if (nameOf(id) === person) { closePicker(); return; }
    var from = move ? seatsOf(person, id) : [];
    if (!oursSet[id]) send({ t: "toggle", id: id });
    from.forEach(function (k) { setName(k, ""); });
    setName(id, person);
    closePicker();
    toast(from.length ? person + " · " + from[0] + " → " + id + " 로 옮겼습니다" : id + " · " + person);
  }

  R.ROLES.forEach(function (role) {
    var b = el("button", "small", role);
    b.type = "button";
    b.addEventListener("click", function () {
      var inp = $("pkInput");
      var rest = inp.value.replace(new RegExp("^(" + R.ROLES.join("|") + ")\\s*"), "");
      inp.value = role + " " + rest;
      inp.focus();
      try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (e) {}
    });
    $("pkRoles").appendChild(b);
  });
  $("pkFree").addEventListener("submit", function (e) {
    e.preventDefault();
    var v = $("pkInput").value.trim();
    if (!v) { $("pkInput").focus(); return; }
    assign(pickId, v, false);
  });
  $("pkClear").addEventListener("click", function () {
    var id = pickId;
    if (!id) return;
    var was = nameOf(id);
    setName(id, "");
    closePicker();
    toast(id + " 자리를 비웠습니다" + (was ? " (" + was + ")" : ""));
  });

  function setBag(id, key, v) {
    v = Math.max(0, Math.min(99, v | 0));
    var b = bag(id);
    var op = { t: "bag", leg: leg, id: id, c: key === "c" ? v : (b.c | 0), h: key === "h" ? v : (b.h | 0) };
    S.applyOp(full, op);
    paintBag(id);
    tally();
    send(op);
  }

  $("flightNo").addEventListener("input", function () {
    var op = { t: "flight", leg: leg, v: S.cleanFlight($("flightNo").value) };
    S.applyOp(full, op);
    syncHeader(); tally();
    sendLater(op, 300);
  });

  function applyLayout(str) {
    var g = S.parsePattern(str);
    if (!S.validGroups(g)) {
      setPatNote("좌석 문자를 2개 이상, 통로는 | 로 구분해서 적어주세요. 예: AC|DEFG|HK", true);
      return;
    }
    var p = S.patternString(g);
    if (p === state.pattern) { $("pattern").value = p; return; }
    send({ t: "layout", pattern: p }, function (info) {
      $("pattern").value = state.pattern;
      if (info.dropped) toast(shapeString() + "로 변경 · 이 배열에 없는 " + info.dropped + "석은 표시 해제");
      else toast(shapeString() + " 배열로 바꿨습니다");
    });
  }

  $("preset").addEventListener("change", function () {
    var v = $("preset").value;
    if (v === "__custom") { $("pattern").focus(); $("pattern").select(); return; }
    applyLayout(v);
  });
  $("pattern").addEventListener("change", function () { applyLayout($("pattern").value); });
  $("pattern").addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); applyLayout($("pattern").value); }
  });

  function applyRange() {
    var a = parseInt($("rowFrom").value, 10), b = parseInt($("rowTo").value, 10);
    if (!(a >= 1)) a = 1;
    if (!(b >= 1)) b = a;
    a = Math.min(a, 99); b = Math.min(b, 99);
    if (b < a) { var t = a; a = b; b = t; }
    $("rowFrom").value = a; $("rowTo").value = b;
    if (a === state.from && b === state.to) return;
    send({ t: "range", from: a, to: b }, function () {
      toast(state.from + "–" + state.to + "열로 적용했습니다");
    });
  }
  $("rebuildBtn").addEventListener("click", applyRange);
  ["rowFrom", "rowTo"].forEach(function (fid) {
    $(fid).addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); applyRange(); } });
  });

  $("seatPaste").addEventListener("input", function () { ui.pasteDirty = true; });
  $("seatPaste").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); markSeats(); }
  });
  $("applyBtn").addEventListener("click", markSeats);

  function markSeats() {
    var raw = $("seatPaste").value.toUpperCase();
    var found = raw.match(/\d{1,2}\s*[A-Z]/g) || [];
    var seen = {}, list = [], bad = [];
    found.forEach(function (tok) {
      var id = tok.replace(/\s+/g, "").replace(/^0+/, "");
      if (seen[id]) return;
      seen[id] = true;
      if (S.isSeat(id) && LETTERS.indexOf(id.slice(-1)) !== -1) list.push(id); else bad.push(id);
    });
    if (!list.length) {
      setParseMsg(bad.length ? "이 배열에 없는 좌석: " + bad.join(", ") : "좌석 번호를 찾지 못했습니다 (예: 28D)", "warn");
      return;
    }
    ui.pasteDirty = false;
    send({ t: "mark", ids: list }, function (info) {
      var msg = info.marked + "석 표시 완료";
      if (info.grew) msg += " · " + state.from + "–" + state.to + "열로 확장";
      if (bad.length) setParseMsg(msg + " · 이 배열에 없음: " + bad.join(", "), "warn");
      else setParseMsg(msg, "ok");
      toast(info.marked + "석을 우리 좌석으로 표시했습니다");
    });
  }

  $("resetBtn").addEventListener("click", function () {
    if (!state.ours.length) return;
    if (!confirm("우리 좌석 " + state.ours.length + "석 표시를 해제합니다.\n접속한 모든 사람의 화면에서 해제됩니다. (입력한 이름·수하물은 남아 있습니다)")) return;
    ui.pasteDirty = false;
    send({ t: "unmark" }, function () { toast("좌석 표시를 해제했습니다"); });
  });

  function bulk(key, val, msg) {
    if (!state.ours.length) { toast("먼저 우리 좌석을 표시해 주세요"); return; }
    send({ t: "bulk", key: key, val: val }, function () { toast(msg); });
  }
  $("bulkCk").addEventListener("click", function () { bulk("c", 1, "위탁을 모두 1개로 맞췄습니다"); });
  $("bulkHc").addEventListener("click", function () { bulk("h", 1, "핸드캐리를 모두 1개로 맞췄습니다"); });
  $("bulkZero").addEventListener("click", function () {
    if (!confirm("모든 인원의 수하물을 0개로 바꿉니다. 계속할까요?")) return;
    bulk("both", 0, "수하물을 모두 0으로 맞췄습니다");
  });

  $("clearBtn").addEventListener("click", function () {
    if (!confirm("입력한 이름과 수하물 수량을 모두 지웁니다.\n접속한 모든 사람의 화면에서 지워지며 되돌릴 수 없습니다. 계속할까요?")) return;
    send({ t: "clear" }, function () { toast("모두 지웠습니다"); });
  });

  /* 화면 설정 (이 브라우저에만 적용) */
  $("compactToggle").addEventListener("change", function () {
    ui.compact = $("compactToggle").checked;
    store("seat.compact", ui.compact ? "1" : "0");
    if (ui.compact && !state.ours.length) toast("우리 좌석을 표시하면 그 열만 보여드립니다");
    buildMap();
  });
  $("selectToggle").addEventListener("change", function () {
    ui.selecting = $("selectToggle").checked;
    buildMap();
  });
  Array.prototype.forEach.call(document.querySelectorAll(".seg button"), function (b) {
    b.addEventListener("click", function () {
      ui.filter = b.dataset.filter;
      Array.prototype.forEach.call(document.querySelectorAll(".seg button"), function (x) {
        x.setAttribute("aria-pressed", x === b ? "true" : "false");
      });
      buildTable(); tally();
    });
  });

  /* ================= 복사 ================= */
  function copy(text, ok) {
    function fallback() {
      var ta = el("textarea");
      ta.value = text;
      ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var done = false;
      try { done = document.execCommand("copy"); } catch (e) {}
      ta.remove();
      toast(done ? ok : "복사하지 못했습니다");
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { toast(ok); }, fallback);
    } else fallback();   // http://192.168.x.x 처럼 보안 컨텍스트가 아닐 때
  }

  $("copyBtn").addEventListener("click", function () {
    if (!state.ours.length) { toast("먼저 우리 좌석을 표시해 주세요"); return; }
    var ck = 0, hc = 0;
    var lines = [(board ? board.team + " " : "") + LEG_LABEL[leg] + " " + (state.flight || "") + " 좌석 · 수하물 (" + state.ours.length + "명, " + shapeString() + ")", ""];
    state.ours.forEach(function (id) {
      var b = bag(id);
      ck += (b.c | 0); hc += (b.h | 0);
      var nm = nameOf(id).trim() || "—";
      var bagtxt = (!(b.c | 0) && !(b.h | 0)) ? "" : "  위탁 " + (b.c | 0) + " / 기내 " + (b.h | 0);
      lines.push(id + "  " + nm + bagtxt);
    });
    lines.push("");
    lines.push("합계: 인원 " + state.ours.length + "명 · 위탁 " + ck + "개 · 핸드캐리 " + hc + "개 (총 " + (ck + hc) + "개)");
    copy(lines.join("\n"), "명단을 복사했습니다");
  });

  $("copyTsvBtn").addEventListener("click", function () {
    if (!state.ours.length) { toast("먼저 우리 좌석을 표시해 주세요"); return; }
    var rows = ["팀\t" + (board ? board.team : ""), "구분\t" + LEG_LABEL[leg], "편명\t" + (state.flight || ""), "배열\t" + shapeString(), "", "좌석\t이름\t위탁\t핸드캐리\t합계"];
    var ck = 0, hc = 0;
    state.ours.forEach(function (id) {
      var b = bag(id);
      ck += (b.c | 0); hc += (b.h | 0);
      rows.push(id + "\t" + nameOf(id).trim() + "\t" + (b.c | 0) + "\t" + (b.h | 0) + "\t" + bagTotal(id));
    });
    rows.push("합계\t" + state.ours.length + "명\t" + ck + "\t" + hc + "\t" + (ck + hc));
    copy(rows.join("\n"), "엑셀에 바로 붙여넣을 수 있습니다");
  });

  $("shareBtn").addEventListener("click", function () {
    copy(location.href, "링크를 복사했습니다 · 이 주소로 들어온 사람과 함께 편집됩니다");
  });

  /* ================= 테마 ================= */
  var THEMES = [["auto", "◐ 자동"], ["light", "☀ 라이트"], ["dark", "☾ 다크"]];
  function applyTheme(t) {
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
    else document.documentElement.removeAttribute("data-theme");
    var lab = THEMES.filter(function (x) { return x[0] === t; })[0] || THEMES[0];
    $("themeBtn").textContent = lab[1];
  }
  var theme = store("seat.theme") || "auto";
  applyTheme(theme);
  $("themeBtn").addEventListener("click", function () {
    var i = THEMES.map(function (x) { return x[0]; }).indexOf(theme);
    theme = THEMES[(i + 1) % THEMES.length][0];
    store("seat.theme", theme);
    applyTheme(theme);
  });

  /* ================= 토스트 ================= */
  function toast(msg, remote) {
    var t = $("toast");
    t.textContent = msg;
    t.classList.toggle("remote", !!remote);
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove("show"); }, remote ? 3200 : 2200);
  }

  /* 태블릿 가로·PC: 좌석도 칸을 요약 바로 아래에 고정하려고 요약 높이를 CSS에 알려줌 */
  (function () {
    var st = $("stats");
    function setH() { document.documentElement.style.setProperty("--stats-h", st.offsetHeight + "px"); }
    setH();
    if (window.ResizeObserver) new ResizeObserver(setH).observe(st);
    else window.addEventListener("resize", setH);
  })();

  /* ================= 시작 ================= */
  derive();
  renderAll();
  connect();
})();
