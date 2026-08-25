// 길찾기 문장 조립 유닛 테스트.
//
// 화면에 나가는 문장을 여기서 고정한다 — **정거장 수를 하나 더하거나 덜하는 실수**는
// 위젯 테스트로도 눈으로도 잘 안 잡힌다.
//
// 실측 응답의 실제 값(신분당선 강남 → 신논현 등)을 그대로 쓴다: docs/travel_time.md §3-4.

import 'package:flutter_test/flutter_test.dart';

import 'package:miping/features/room/route_labels.dart';
import 'package:miping/features/room/route_models.dart';

RouteLeg subway({
  String? line = '9호선',
  String? lineType = '급행',
  String? fromStop = '신논현',
  String? toStop = '당산',
  int stopCount = 6,
  List<String> stops = const [],
  String? guidance,
}) => RouteLeg(
  mode: RouteMode.subway,
  durationSec: 1000,
  distanceM: 12500,
  points: const [],
  line: line,
  lineType: lineType,
  fromStop: fromStop,
  toStop: toStop,
  stopCount: stopCount,
  stops: stops,
  guidance: guidance,
);

RouteLeg walk({int distanceM = 280}) => RouteLeg(
  mode: RouteMode.walk,
  durationSec: 220,
  distanceM: distanceM,
  points: const [],
);

void main() {
  group('legTitle', () {
    test('노선 이름과 등급을 함께 적는다', () {
      expect(legTitle(subway()), '9호선 급행');
    });

    test("🔴 '일반' 등급은 안 적는다 (정보가 없다)", () {
      // '신분당선 일반'은 어색하고 아무것도 알려주지 않는다.
      expect(legTitle(subway(line: '신분당선', lineType: '일반')), '신분당선');
      expect(legTitle(subway(line: '신분당선', lineType: null)), '신분당선');
      expect(legTitle(subway(line: '신분당선', lineType: '')), '신분당선');
    });

    test('도보·자가용은 노선이 없다', () {
      expect(legTitle(walk()), '도보');
      expect(
        legTitle(
          RouteLeg(
            mode: RouteMode.car,
            durationSec: 3069,
            distanceM: 17117,
            points: const [],
          ),
        ),
        '자가용',
      );
    });

    test('노선을 못 받으면 guidance로 물러난다', () {
      expect(
        legTitle(subway(line: null, guidance: '광역버스 1000번')),
        '광역버스 1000번',
      );
    });

    test('노선도 guidance도 없으면 "대중교통"이다 (빈칸을 두지 않는다)', () {
      expect(legTitle(subway(line: null, guidance: null)), '대중교통');
    });
  });

  group('legDetail', () {
    test('🔴 정거장 수는 정차 수보다 하나 적다', () {
      // 강남·신논현 2정차 = 1정거장. 여기서 하나 틀리면 아무도 못 잡는다.
      expect(
        legDetail(subway(fromStop: '강남', toStop: '신논현', stopCount: 2)),
        '강남 → 신논현 · 1정거장',
      );
      expect(legDetail(subway()), '신논현 → 당산 · 5정거장');
    });

    test('정차가 하나뿐이면 정거장 수를 안 적는다', () {
      expect(legDetail(subway(stopCount: 1)), '신논현 → 당산');
    });

    test('도보는 거리를 적는다', () {
      expect(legDetail(walk()), '280m');
      expect(legDetail(walk(distanceM: 1500)), '1.5km');
    });

    test('거리가 0인 도보는 부제가 없다', () {
      expect(legDetail(walk(distanceM: 0)), isNull);
    });

    test('정류장 이름을 못 받으면 부제가 없다', () {
      expect(legDetail(subway(fromStop: null)), isNull);
      expect(legDetail(subway(toStop: null)), isNull);
    });
  });

  group('legDirection', () {
    test('다음 정차역으로 방향을 말한다', () {
      // 🔴 카카오는 방면·종착역을 주지 않는다 — stops[1]이 우리가 아는 유일한 방향이다.
      expect(
        legDirection(subway(stops: const ['강남', '교대', '서초', '방배'])),
        '교대 방면',
      );
    });

    test('승·하차 둘뿐이면 방면이 없다 (다음 역이 곧 하차역이다)', () {
      expect(legDirection(subway(stops: const ['강남', '신논현'])), isNull);
    });

    test('정류장 목록이 비어도 터지지 않는다 (배포 직후 3시간의 옛 캐시)', () {
      expect(legDirection(subway()), isNull);
    });
  });

  group('middleStops', () {
    test('양 끝을 뺀 중간 정류장만 준다', () {
      expect(
        middleStops(
          subway(stops: const ['구로디지털단지역', '신도림역', '영등포구청역', '홍대입구역']),
        ),
        ['신도림역', '영등포구청역'],
      );
    });

    test('🔴 목록 길이가 곧 화면의 개수다', () {
      // `6개 정류장`을 눌러 5개가 펼쳐지면 그건 버그로 읽힌다 — 둘이 같은 곳에서 나온다.
      final leg = subway(stops: const ['A', 'B', 'C', 'D', 'E']);
      expect(middleStops(leg).length, 3);
    });

    test('중간 정류장이 없으면 빈 목록이다 (펼치기를 감춘다)', () {
      expect(middleStops(subway(stops: const ['강남', '신논현'])), isEmpty);
      expect(middleStops(subway()), isEmpty);
    });
  });

  group('formatClock', () {
    test('오전·오후로 적는다 (24시간제는 저녁에 잘못 읽힌다)', () {
      expect(formatClock(DateTime(2026, 8, 20, 15, 11)), '오후 3:11');
      expect(formatClock(DateTime(2026, 8, 20, 9, 5)), '오전 9:05');
    });

    test('🔴 정오·자정이 0시로 나오지 않는다', () {
      expect(formatClock(DateTime(2026, 8, 20, 12, 0)), '오후 12:00');
      expect(formatClock(DateTime(2026, 8, 20, 0, 30)), '오전 12:30');
    });
  });

  group('routeSummary', () {
    MemberRoute route({
      RouteMode mode = RouteMode.transit,
      int durationSec = 2105,
      int distanceM = 16972,
      int? transfers = 2,
      int? fareValue = 2350,
    }) => MemberRoute(
      uid: 'kakao_1',
      mode: mode,
      durationSec: durationSec,
      distanceM: distanceM,
      transfers: transfers,
      fareValue: fareValue,
      legs: const [],
    );

    test('시간·환승·요금을 잇는다', () {
      expect(routeSummary(route()), '35분 · 환승 2회 · 2,350원');
    });

    test('🔴 환승 0회는 안 적는다 (정보가 아니라 잡음이다)', () {
      expect(routeSummary(route(transfers: 0)), '35분 · 2,350원');
    });

    test('자가용은 환승이 없고 거리를 적는다', () {
      expect(
        routeSummary(
          route(
            mode: RouteMode.car,
            durationSec: 3069,
            distanceM: 17117,
            transfers: null,
            fareValue: 1200,
          ),
        ),
        '51분 · 17.1km · 1,200원',
      );
    });

    test('통행료가 0이면 안 적는다', () {
      expect(
        routeSummary(route(mode: RouteMode.car, transfers: null, fareValue: 0)),
        '35분 · 17.0km',
      );
    });

    test('시간만 있어도 문장이 된다', () {
      expect(
        routeSummary(route(distanceM: 0, transfers: null, fareValue: null)),
        '35분',
      );
    });
  });

  group('formatDistance', () {
    test('1km 미만은 m로', () {
      expect(formatDistance(280), '280m');
      expect(formatDistance(999), '999m');
    });

    test('1km부터는 km로 (12500m는 읽는 데 시간이 걸린다)', () {
      expect(formatDistance(1000), '1.0km');
      expect(formatDistance(12500), '12.5km');
    });
  });

  // 원래 midpoint_result_page.dart에 있었다 — 위젯 파일이라 route_labels가 그걸
  // 가져오면 import가 순환해서 여기로 옮겼다.
  group('formatDuration', () {
    test('한 시간 미만은 분으로만', () {
      expect(formatDuration(2040), '34분');
      expect(formatDuration(0), '0분');
    });

    test('한 시간이 넘으면 시간과 분으로', () {
      expect(formatDuration(3900), '1시간 5분');
      expect(formatDuration(7200), '2시간');
    });
  });

  group('formatWon', () {
    test('천 단위를 끊는다', () {
      expect(formatWon(2350), '2,350원');
      expect(formatWon(1200), '1,200원');
      expect(formatWon(518700), '518,700원');
    });

    test('천 미만은 그대로', () {
      expect(formatWon(0), '0원');
      expect(formatWon(950), '950원');
    });
  });
}
