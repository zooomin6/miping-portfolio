# 코드 발췌

MiPing 팀 저장소(비공개)에서 **제가 작성한 파일만** 골라 옮긴 것입니다.
전체 프로젝트가 아니라 발췌본이라 이 상태로는 빌드되지 않습니다.

`firestore.rules`를 뺀 모든 파일은 커밋 이력상 제가 100% 작성했습니다.

| 경로 | 내용 |
| --- | --- |
| `functions/room_write*` | 방 생성·입장·약속 확정을 클라이언트에서 서버로 옮긴 Cloud Functions |
| `functions/arrivals*`, `bus_stops*` | 대중교통 실시간 도착정보 — 공급자별 응답 형식이 달라 어댑터 3종으로 분리 |
| `functions/travel_time*`, `route*` | 카카오 API 기반 이동시간·경로 조회 어댑터, 오류 분류와 재시도 |
| `functions/delete_account*` | 계정 탈퇴와 개인정보 삭제 |
| `functions/rate_limit*`, `route_cache*` | 일일 사용량 제한, 응답 캐시와 TTL 만료 |
| `firestore.rules`, `rules-test/` | Firestore 보안 규칙과 에뮬레이터 기반 규칙 테스트 |
| `lib/features/room/route_*`, `arrival_*` | 경로 타임라인, 개인 경로 화면, 실시간 도착정보 연동 |
| `lib/features/room/` 그 외 | 방 생성, 약속 다이얼로그, 서버 호출 서비스 |
| `lib/features/map/`, `lib/theme/` | 장소 자동완성, 디자인 토큰(색·타이포·여백) |
| `test/` | 위 코드에 대응하는 단위·위젯 테스트 |

`firestore.rules`는 팀원과 공동으로 작성했습니다. 전체 20개 커밋 중 11개가 제 것입니다.

중간지점 계산 알고리즘(`midpoint.js`, `midpoint_cache.js`, `kakao_local.js`, `geo.js`)은
팀 자산이라 제외했습니다. 설계 내용은 최상위
[README](../README.md#3-실제-이동시간-기반-중간지점-알고리즘)에 정리해두었습니다.

그래서 일부 파일은 여기 없는 모듈을 import합니다. 하루 호출 상한, 에러 클래스,
거리 계산 같은 유틸을 가져다 쓰는 부분이며 후보 선정이나 순위 로직은 포함되지 않습니다.

같은 이유로 팀원과 공동 작성한 화면·모델 파일(`room_models.dart`, `map_page.dart` 등)도
빠져 있고, 주석 안의 `docs/...` 링크는 팀 저장소 문서라 여기서는 열리지 않습니다.
