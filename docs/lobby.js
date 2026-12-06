(function () {
  "use strict";
  var B = window.SeatBoards;
  var R = window.SeatRoster;
  var CFG = window.SEAT_CONFIG || {};
  var sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, { auth: { persistSession: false } });

  var boards = [];          // 활성 방 목록 (서버가 기간 지난 방은 아예 돌려주지 않음)
  var loaded = false;
  var editing = null;       // 수정 중인 board (없으면 새로 만들기)
  var wantSlot = null;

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
  function roomUrl(id) {
    return new URL("room.html?room=" + encodeURIComponent(id), location.href).href;
  }

  /* ================= 불러오기 ================= */
  var loading = null;
  function load() {
    if (loading) return loading;
    loading = sb.from("boards").select("id,slot,team,artist,flight,flight_ret,start_date,end_date,closed_at").order("slot")
      .then(function (res) {
        loading = null;
        if (res.error) throw res.error;
        boards = res.data.filter(function (b) { return B.isActive(b); });
        loaded = true;
        document.body.classList.remove("is-loading");
        setConn(true);
        render();
      })
      .catch(function () { loading = null; setConn(false); });
    return loading;
  }
  var reloadTimer = null;
  function reloadSoon() { clearTimeout(reloadTimer); reloadTimer = setTimeout(load, 250); }

  /* 다른 사람이 만들거나 바꾸면 바로 반영: DB 변경 알림 + 직접 보내는 신호 */
  var chBoards = sb.channel("boards-db")
    .on("postgres_changes", { event: "*", schema: "public", table: "boards" }, reloadSoon)
    .subscribe(function (s) {
      if (s === "SUBSCRIBED") load();
      else if (s === "CHANNEL_ERROR" || s === "TIMED_OUT") setConn(false);
    });
  var chLobby = sb.channel(B.LOBBY_CHANNEL).on("broadcast", { event: "changed" }, reloadSoon).subscribe();
  function announce(payload) { chLobby.send({ type: "broadcast", event: "changed", payload: payload || {} }); }

  setInterval(load, 60000);   // 날짜가 바뀌는 순간(자정) 등을 위해 1분마다 확인
  document.addEventListener("visibilitychange", function () { if (!document.hidden) load(); });
  load();

  function setConn(ok) {
    var live = $("live");
    live.dataset.state = ok ? "online" : "offline";
    $("liveText").textContent = ok ? "실시간" : "연결 끊김";
    $("netbar").hidden = ok || !loaded;
  }

  /* ================= 화면 ================= */
  function render() {
    var today = B.kstToday();
    var used = boards.length;
    var ul = $("usageLabel");
    ul.textContent = "";
    ul.appendChild(el("b", null, String(used)));
    ul.appendChild(document.createTextNode(" / " + B.SLOTS + " 사용 중" + (used >= B.SLOTS ? " · 자리 없음" : "")));
    $("todayLabel").textContent = "오늘 " + B.fmt(today) + " · 한국 시간 기준";

    var bySlot = {};
    boards.forEach(function (b) { bySlot[b.slot] = b; });
    var host = $("slots");
    host.textContent = "";
    for (var s = 1; s <= B.SLOTS; s++) host.appendChild(bySlot[s] ? boardCard(bySlot[s], today) : emptyCard(s));
  }

  function boardCard(b, today) {
    var st = B.status(b, today);
    var card = el("article", "slot is-" + st.key);
    var top = el("div", "slot-top");
    top.appendChild(el("span", "slotbadge", b.slot + "/" + B.SLOTS));
    top.appendChild(el("span", "status s-" + st.key, st.label));
    card.appendChild(top);

    if (b.artist) card.appendChild(el("div", "slot-artist", b.artist));
    var title = el("h2", "team");
    var a = el("a", null, b.team);
    a.href = roomUrl(b.id);
    title.appendChild(a);
    card.appendChild(title);

    card.appendChild(el("div", "slot-meta", B.period(b)));
    var fl = el("div", "slot-flights");
    [["출국", b.flight, b.start_date, "out"], ["귀국", b.flight_ret, b.end_date, "ret"]].forEach(function (x) {
      var a2 = el("a", "flightchip");
      a2.href = roomUrl(b.id) + "&leg=" + x[3];
      a2.title = b.team + " " + x[0] + "편 좌배도 열기";
      a2.appendChild(el("span", "fc-k", x[0] + " " + B.fmt(x[2])));
      a2.appendChild(el("span", "fl" + (x[1] ? "" : " unset"), x[1] || "편명 미입력"));
      fl.appendChild(a2);
    });
    card.appendChild(fl);
    card.appendChild(el("div", "slot-note", B.fmt(B.lastViewDay(b)) + "까지 열람 · 이후 자동 정리"));

    var act = el("div", "slot-actions");
    var open = el("a", "btnlink primary", "열기");
    open.href = roomUrl(b.id);
    act.appendChild(open);
    act.appendChild(button("링크 복사", "", function () { copy(roomUrl(b.id), b.team + " 링크를 복사했습니다"); }));
    act.appendChild(button("수정", "", function () { openDialog(b); }));
    act.appendChild(button("종료", "danger", function () { closeBoard(b); }));
    card.appendChild(act);
    return card;
  }

  function emptyCard(slot) {
    var card = el("button", "slot slot-empty");
    card.type = "button";
    card.appendChild(el("span", "slotbadge", slot + "/" + B.SLOTS));
    card.appendChild(el("span", "plus", "＋"));
    card.appendChild(el("span", "empty-label", "새 좌배도 만들기"));
    card.appendChild(el("span", "empty-sub", "빈 자리"));
    card.addEventListener("click", function () { wantSlot = slot; openDialog(null); });
    return card;
  }

  function button(label, cls, fn) {
    var b = el("button", "small " + (cls || ""), label);
    b.type = "button";
    b.addEventListener("click", fn);
    return b;
  }

  /* ================= 만들기 · 수정 ================= */
  var dlg = $("boardDialog");
  var OTHER = "__other", FREE = "__free";

  /* 팀 · 아티스트 고르기 (라디오 버튼 모양 칩) */
  function chipGroup(host, name, items) {
    host.textContent = "";
    items.forEach(function (it) {
      var lab = el("label", "chip" + (it[0] === OTHER || it[0] === FREE ? " chip-alt" : ""));
      var inp = el("input");
      inp.type = "radio"; inp.name = name; inp.value = it[0];
      lab.appendChild(inp);
      lab.appendChild(el("span", null, it[1]));
      host.appendChild(lab);
    });
  }
  function names(list) { return list.map(function (x) { return [x.name, x.name]; }); }
  chipGroup($("teamChips"), "team", names(R.TEAMS).concat([[OTHER, "그 외 ▾"], [FREE, "자유 기입"]]));
  chipGroup($("otherChips"), "teamOther", names(R.OTHER_TEAMS));
  chipGroup($("artistChips"), "artist", names(R.ARTISTS).concat([[OTHER, "그 외"]]));

  function radioVal(name) {
    var r = dlg.querySelector('input[name="' + name + '"]:checked');
    return r ? r.value : "";
  }
  function setRadio(name, v) {
    Array.prototype.forEach.call(dlg.querySelectorAll('input[name="' + name + '"]'), function (r) { r.checked = r.value === v; });
  }
  function syncPick() {
    var t = radioVal("team");
    $("otherChips").hidden = t !== OTHER;
    $("fTeam").hidden = t !== FREE;
    $("fArtist").hidden = radioVal("artist") !== OTHER;
  }
  dlg.addEventListener("change", function (e) {
    if (!e.target || e.target.type !== "radio") return;
    syncPick();
    $("fErr").textContent = "";
    if (e.target.name === "team" && e.target.value === FREE) $("fTeam").focus();
    if (e.target.name === "artist" && e.target.value === OTHER) $("fArtist").focus();
  });

  function fillPick(b) {
    setRadio("team", ""); setRadio("teamOther", ""); setRadio("artist", "");
    $("fTeam").value = ""; $("fArtist").value = "";
    if (b) {
      var kind = R.teamKind(b.team);
      if (kind === "preset") setRadio("team", b.team);
      else if (kind === "other") { setRadio("team", OTHER); setRadio("teamOther", b.team); }
      else { setRadio("team", FREE); $("fTeam").value = b.team; }
      if (R.artist(b.artist)) setRadio("artist", b.artist);
      else if (b.artist) { setRadio("artist", OTHER); $("fArtist").value = b.artist; }
    }
    syncPick();
  }

  function openDialog(b) {
    editing = b;
    var today = B.kstToday();
    $("dlgTitle").textContent = b ? "방 정보 수정" : "새 좌배도 만들기";
    $("dlgSub").textContent = (b ? b.slot : wantSlot) + "/" + B.SLOTS + (b ? " · " : " 자리에 만듭니다 · ") + "편명·좌석·탑승자는 방 안에서 골라요";
    $("dlgSubmit").textContent = b ? "저장" : "만들기";
    fillPick(b);
    $("fStart").value = b ? b.start_date : today;
    $("fEnd").value = b ? b.end_date : B.addDays(today, 3);
    $("fErr").textContent = "";
    updateNote();
    if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", "");
    setTimeout(function () { var c = dlg.querySelector('input[name="team"]:checked') || dlg.querySelector('input[name="team"]'); if (c) c.focus(); }, 30);
  }
  function closeDialog() { if (dlg.open) dlg.close(); editing = null; }

  function updateNote() {
    var s = $("fStart").value, e = $("fEnd").value;
    var note = $("fNote");
    if (!s || !e) { note.textContent = ""; return; }
    if (e < s) { note.textContent = "종료일이 시작일보다 빠릅니다."; note.classList.add("bad"); return; }
    note.classList.remove("bad");
    var days = B.diffDays(s, e) + 1;
    note.textContent = days + "일 일정 · 출국편 " + B.fmt(s) + " / 귀국편 " + B.fmt(e) + ". " + B.fmt(B.lastViewDay({ end_date: e })) + "까지 열람할 수 있고, 그 뒤에는 목록과 링크에서 사라집니다 (데이터는 서버에 보관).";
  }
  ["fStart", "fEnd"].forEach(function (id) { $(id).addEventListener("input", updateNote); });
  $("fStart").addEventListener("change", function () {
    if ($("fEnd").value && $("fEnd").value < $("fStart").value) { $("fEnd").value = $("fStart").value; updateNote(); }
  });
  $("dlgCancel").addEventListener("click", closeDialog);
  dlg.addEventListener("cancel", function () { editing = null; });

  $("boardForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var s = $("fStart").value, e = $("fEnd").value;
    var err = $("fErr");
    var t = radioVal("team"), a = radioVal("artist");
    var team = t === FREE ? $("fTeam").value.trim() : t === OTHER ? radioVal("teamOther") : t;
    var artist = a === OTHER ? $("fArtist").value.trim() : a;
    if (!t) { err.textContent = "팀을 골라 주세요."; return; }
    if (t === OTHER && !team) { err.textContent = "그 외 팀 중 하나를 골라 주세요."; return; }
    if (!team) { err.textContent = "팀 이름을 입력해 주세요."; $("fTeam").focus(); return; }
    if (!a) { err.textContent = "아티스트를 골라 주세요."; return; }
    if (!s || !e) { err.textContent = "시작일과 종료일을 골라 주세요."; return; }
    if (e < s) { err.textContent = "종료일이 시작일보다 빠릅니다."; return; }
    var submit = $("dlgSubmit");
    submit.disabled = true;
    err.textContent = "";

    var req = editing
      ? sb.rpc("update_board", { p_id: editing.id, p_team: team, p_start: s, p_end: e, p_artist: artist })
      : sb.rpc("create_board", { p_team: team, p_flight: "", p_start: s, p_end: e, p_slot: wantSlot, p_artist: artist });
    var wasEdit = !!editing;
    req.then(function (res) {
      submit.disabled = false;
      if (res.error) { err.textContent = B.errorText(res.error); return; }
      closeDialog();
      announce();
      load();
      if (wasEdit) toast("저장했습니다");
      else {
        toast(team + " 방을 " + res.data.slot + "/" + B.SLOTS + " 자리에 만들었습니다");
        setTimeout(function () { location.href = roomUrl(res.data.id); }, 700);
      }
    });
  });

  function closeBoard(b) {
    if (!confirm("‘" + b.team + "’ 방을 종료합니다.\n\n· 목록과 링크에서 바로 사라지고 다시 열 수 없습니다\n· 자리(" + b.slot + "/" + B.SLOTS + ")가 비워집니다\n· 입력한 데이터는 서버에 보관됩니다\n\n계속할까요?")) return;
    sb.rpc("close_board", { p_id: b.id }).then(function (res) {
      if (res.error) { toast(B.errorText(res.error)); load(); return; }
      announce({ closed: b.id });
      toast(b.team + " 방을 종료했습니다");
      load();
    });
  }

  /* ================= 공통 ================= */
  function copy(text, ok) {
    function fallback() {
      var ta = el("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      var done = false;
      try { done = document.execCommand("copy"); } catch (e) {}
      ta.remove();
      toast(done ? ok : "복사하지 못했습니다");
    }
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(function () { toast(ok); }, fallback);
    else fallback();
  }

  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove("show"); }, 2400);
  }

  var THEMES = [["auto", "◐ 자동"], ["light", "☀ 라이트"], ["dark", "☾ 다크"]];
  var theme = store("seat.theme") || "auto";
  function applyTheme(t) {
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
    else document.documentElement.removeAttribute("data-theme");
    $("themeBtn").textContent = (THEMES.filter(function (x) { return x[0] === t; })[0] || THEMES[0])[1];
  }
  applyTheme(theme);
  $("themeBtn").addEventListener("click", function () {
    var i = THEMES.map(function (x) { return x[0]; }).indexOf(theme);
    theme = THEMES[(i + 1) % THEMES.length][0];
    store("seat.theme", theme);
    applyTheme(theme);
  });
})();
