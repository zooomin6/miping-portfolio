# 코드 발췌

미핑 팀 저장소(비공개)에서 **제가 주로 작성한 파일**을 골라 옮긴 것입니다. 전체 프로젝트가 아니라 발췌본이라 이 상태로는 빌드되지 않습니다.

2026.12 추가분은 커밋 이력상 모두 제가 작성했습니다. 2026.08 버전 중 `firestore.rules`·`rules-test/`·`route*`는 팀원과 함께 고쳤습니다.

## 2026.12 추가: 출시 이후 버전

| 경로 | 내용 |
| --- | --- |
| `functions/own_transit*` | 자체 대중교통 엔진. 수도권 노선망 위에서 시간대별 평균 그래프와 다익스트라로 출발지 하나에서 후보 여럿까지의 시간과 경로를 구합니다 |
| `functions/transit_slot*` | 평일, 토요일, 휴일 × 시간대 구분. 하루는 새벽 4시 기준 |
| `functions/tools/own_transit_compare*` | 카카오 실측과 엔진 결과를 비교하는 검증 도구. 엔진보다 먼저 만들었습니다 |
| `functions/place_search*` | 장소·주소 검색을 서버로 옮긴 함수(1.0.2). 같은 도로명이거나 30m 안이면 한 줄로 합칩니다 |
| `functions/usage_events*` | 버튼 사용 기록 수집(1.0.3). 허용 목록 검사, 모임 번호 HMAC 해시 |

## 2026.08 버전

이 표의 파일은 2026.08 시점의 코드입니다. 이후 팀 저장소에서 계속 바뀌었고, 실시간 도착(`arrivals*`, `bus_stops*`, `arrival_*`)은 11월에 지웠습니다.

| 경로 | 내용 |
| --- | --- |
| `functions/room_write*` | 방 생성, 입장, 약속 확정을 클라이언트에서 서버로 옮긴 Cloud Functions |
| `functions/arrivals*`, `bus_stops*` | 대중교통 실시간 도착정보. 공급자별 응답 형식이 달라 어댑터 3종으로 분리했습니다 (11월에 실시간 도착은 카카오맵에 맡기기로 하고 앱에서 뺐습니다) |
| `functions/travel_time*`, `route*` | 카카오 API 기반 이동시간, 경로 조회 어댑터. 오류 분류와 재시도 |
| `functions/delete_account*` | 계정 탈퇴와 개인정보 삭제 |
| `functions/rate_limit*`, `route_cache*` | 하루 사용량 제한, 응답 캐시와 TTL 만료 |
| `firestore.rules`, `rules-test/` | Firestore 보안 규칙과 에뮬레이터 기반 규칙 테스트 |
| `lib/features/room/route_*`, `arrival_*` | 경로 타임라인, 개인 경로 화면, 실시간 도착정보 연동 |
| `lib/features/room/` 그 외 | 방 생성, 약속 다이얼로그, 서버 호출 서비스 |
| `lib/features/map/`, `lib/theme/` | 장소 자동완성, 디자인 토큰(색, 글꼴, 여백) |
| `test/` | 위 코드에 대응하는 단위·위젯 테스트 |

`firestore.rules`는 팀원과 함께 작성했습니다. 이 파일의 커밋 20개 중 11개가 제 것입니다.

## 빠진 것

- 중간지점 후보와 순위를 정하는 파일(`midpoint.js`, `midpoint_cache.js`, `midpoint_callable.js` 등)은 팀원과 함께 고친 팀 자산이라 넣지 않았습니다. 70초 리스도 이 파일에 있습니다. 설계는 최상위 [README](../README.md)에 정리해 두었습니다.
- 그래서 일부 파일은 여기 없는 모듈(`geo.js`, `usage_log.js`, `trunk.js` 같은 유틸)을 import합니다.
- 엔진이 읽는 노선망 데이터(`transit_network.json`, 약 18MB)는 용량 때문에 넣지 않았습니다.
- 주석 안의 `docs/...` 링크는 팀 저장소 문서라 여기서는 열리지 않습니다.
