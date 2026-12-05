# 좌배도 메이커 (실시간 공동 편집)

링크를 받은 사람은 각자 와이파이·데이터 어디서든 접속해 좌석·이름·수하물을 **실시간으로 함께** 편집합니다.

## 구조

| 역할 | 서비스 | 비고 |
|---|---|---|
| 화면 (HTML/JS) | **GitHub Pages** — `docs/` 폴더 | 정적 파일이라 잠들지 않음 |
| 저장 + 실시간 전송 | **Supabase** (`seat-map` 프로젝트, 서울 리전) | 무료 요금제 |
| 잠들기 방지 | **GitHub Actions** `keepalive.yml` | 매일 1회 DB에 요청 → 7일 미사용 일시정지 방지 |

별도 서버(Node)가 없어서, 서버가 꺼지거나 잠드는 문제가 없습니다.

`keepalive.yml`은 GitHub의 "60일간 커밋 없으면 예약 작업 중지" 규칙도 막기 위해, 마지막 커밋이 30일을 넘으면
`.github/heartbeat.txt`를 자동 커밋합니다. 그래서 이 PC에서 코드를 고쳐 올리기 전에는 먼저 `git pull`을 해주세요.

## 쓰는 법

- 첫 화면(**전체 일정**)에 방 5자리가 보입니다. 빈 자리를 눌러 **팀 이름·시작일·종료일**만 넣으면 방이 만들어집니다.
- 방 하나에 **출국편 / 귀국편** 탭이 있어, 오고 가는 비행기의 좌석·수하물을 각각 관리합니다 (편명도 탭마다 입력).
- 방마다 `1/5 재팬팀`, `2/5 중국 사업팀`처럼 자리 번호가 붙고, 출발 D-day / 진행 중 n일차가 표시됩니다.
- 방 안에서 **링크 복사** → 그 팀 사람에게 보내면 같은 좌배도를 함께 편집합니다.
- 방은 **종료일 다음 날(한국 시간)까지** 열려 있고, 그 뒤 목록과 링크에서 사라지며 자리가 비워집니다.
  데이터는 Supabase에만 남고 사이트에서는 읽거나 쓸 수 없습니다 (DB 보안 규칙으로 차단).
- **종료** 버튼으로 기간 전에 방을 내릴 수도 있습니다 (자리 즉시 반환, 데이터 보관).
- 사이트 주소를 아는 사람은 누구나 방을 만들고 편집할 수 있으니 함께 쓸 사람에게만 공유하세요.

### 지난 방 데이터 보기 (관리자)

Supabase 대시보드 → SQL Editor:
```sql
select b.team, b.start_date, b.end_date, b.closed_at, r.state
from boards b join rooms r on r.id = b.id order by b.created_at desc;
```

## 데이터베이스 (Supabase)

- `rooms` — 좌배도별 최신 상태 스냅샷
- `room_ops` — 변경 기록 (순서 번호 `rev`). 모든 화면이 이 순서대로 적용해 같은 결과를 봄
- 쓰기는 `push_op`, `save_snapshot` 함수로만 가능 (테이블 직접 수정·삭제는 막혀 있음)
- 접속 정보: `docs/config.js` (publishable 키는 브라우저 공개용이라 올려도 됨)

## 로컬 미리보기

```
node server.js
```
→ http://localhost:3000 (데이터는 실제 Supabase에 저장됩니다)

## 파일

| 파일 | 역할 |
|---|---|
| `docs/index.html`, `lobby.js` | 전체 일정 (방 5자리 목록) |
| `docs/room.html`, `room.js`, `style.css` | 좌배도 화면 (방 하나) |
| `docs/boards.js` | 기간·D-day·만료 계산 (한국 시간) |
| `docs/shared.js` | 변경 규칙 (모든 화면이 같은 순서로 적용) |
| `docs/config.js` | Supabase 주소·키 |
| `.github/workflows/keepalive.yml` | Supabase 잠들기 방지 |
| `server.js` | 로컬 미리보기용 정적 서버 |
