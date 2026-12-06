/* 좌배도 선택지 명단
   - 이름을 바꾸거나 사람을 추가하려면 이 파일의 목록만 고치면 됩니다.
   - 팀 이름은 방을 만들 때 고른 이름과 정확히 같아야 그 팀 팀원이 나옵니다 (다른 팀 팀원은 섞이지 않음). */
(function () {
  "use strict";

  /* 아티스트 (방 만들기의 '아티스트' 선택지) */
  var ARTISTS = [
    { name: "ARTMS", members: ["희진", "하슬", "김립", "진솔", "최리"] },
    { name: "tripleS", members: [
      "윤서연", "정혜린", "이지우", "김채연", "김유연", "김수민", "김나경", "공유빈",
      "카에데", "서다현", "코토네", "곽연지", "니엔", "박소현", "신위", "마유",
      "린", "주빈", "정하연", "박시온", "김채원", "설린", "서아", "지연"
    ] },
    { name: "idntt", members: [
      "김도훈", "김희주", "윤선재", "최태인", "이재영", "김주호", "남지운", "이환희",
      "이청명", "토와", "이규혁", "박누리", "김성준", "한예준", "최경빈", "황은수",
      "곽기웅", "이주헌", "양경호", "조은찬", "김은성", "구도형", "박경률", "김지후"
    ] }
  ];

  /* 팀 (방 만들기의 '팀 이름' 선택지) */
  var TEAMS = [
    { name: "재팬팀", members: ["김현나", "김은서", "박인아"] },
    { name: "중국팀", members: ["조한빛", "하유주", "유시우", "증희동"] },
    { name: "공연사업팀", members: ["오필립", "강지혜", "박정민", "최혜규", "김준영"] }
  ];

  /* '그 외'를 고르면 나오는 팀 (팀원은 나중에 채워 넣기) */
  var OTHER_TEAMS = [
    { name: "매니지먼트", members: [] },
    { name: "스타일리스트", members: [] },
    { name: "포토팀", members: [] },
    { name: "콘텐츠팀", members: [] },
    { name: "A&R", members: [] }
  ];

  /* 직접 입력할 때 앞에 붙여 쓰기 쉬운 역할 */
  var ROLES = ["매니저", "스타일리스트"];

  function find(list, name) {
    for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
    return null;
  }

  window.SeatRoster = {
    ARTISTS: ARTISTS,
    TEAMS: TEAMS,
    OTHER_TEAMS: OTHER_TEAMS,
    ROLES: ROLES,
    artist: function (name) { return find(ARTISTS, name); },
    team: function (name) { return find(TEAMS, name) || find(OTHER_TEAMS, name); },
    /* 팀 이름 → 'preset' | 'other' | 'free' */
    teamKind: function (name) {
      if (find(TEAMS, name)) return "preset";
      if (find(OTHER_TEAMS, name)) return "other";
      return "free";
    }
  };
})();
