// getRoutes 응답 파서 유닛 테스트.
//
// 🔴 여기서 못 박는 핵심은 **안드로이드 모양에서 안 터지는가**다. callable 응답은 플랫폼에
// 따라 `Map<Object?, Object?>`로 오는데, `as Map<String, dynamic>`으로 캐스트하면 개발
// 중에는 멀쩡하고 **실기기에서만** 터진다. 픽스처를 일부러 그 모양으로 만든다.
//
// 서버 계약은 docs/route.md §4-1, 응답 실측은 docs/travel_time.md §3-4.

import 'package:flutter_test/flutter_test.dart';

import 'package:miping/features/room/midpoint_models.dart';
import 'package:miping/features/room/route_models.dart';

/// 🔴 `Map<Object?, Object?>` — 안드로이드에서 실제로 오는 모양이다.
Map<Object?, Object?> androidShape(Map<String, Object?> data) {
  return data.map((key, value) {
    if (value is Map<String, Object?>) {
      return MapEntry<Object?, Object?>(key, androidShape(value));
    }
    if (value is List) {
      return MapEntry<Object?, Object?>(
        key,
        value
            .map(
              (item) =>
                  item is Map<String, Object?> ? androidShape(item) : item,
            )
            .toList(),
      );
    }
    return MapEntry<Object?, Object?>(key, value);
  });
}

/// 실측 응답(신분당선 → 도보 환승 → 버스)을 줄인 모양.
final transitPayload = <String, Object?>{
  'routes': [
    {
      'uid': 'kakao_1',
      'mode': 'publicTransit',
      'durationSec': 2105,
      'distanceM': 16972,
      'transfers': 2,
      'fareValue': 2350,
      'legs': [
        {
          'mode': 'subway',
          'durationSec': 102,
          'distanceM': 900,
          'line': '신분당선',
          'lineType': '일반',
          'fromStop': '강남',
          'toStop': '신논현',
          'stopCount': 2,
          'stops': ['강남', '신논현'],
          'vehicles': [
            {'name': '신분당선', 'type': '일반'},
          ],
          'guidance': '신분당선 (강남 > 신논현)',
          'points': [
            {'lat': 37.4981, 'lng': 127.0281},
            {'lat': 37.5045, 'lng': 127.0249},
          ],
        },
        {
          // 도보에는 노선 정보가 없다 — 서버에서 line/lineType이 null로 온다.
          'mode': 'walk',
          'durationSec': 220,
          'distanceM': 141,
          'stopCount': 2,
          'stops': ['신논현', '신논현'],
          'guidance': '신논현신논현역 환승',
          'points': [
            {'lat': 37.5045, 'lng': 127.0249},
          ],
        },
        {
          // 🔴 같은 정류장에 버스가 여러 대 온다(실측 최대 14대). 중간 정류장도 여기 있다.
          'mode': 'bus',
          'durationSec': 780,
          'distanceM': 3200,
          'line': '5714',
          'lineType': '지선',
          'fromStop': '구로디지털단지역',
          'toStop': '홍대입구역',
          'stopCount': 4,
          'stops': ['구로디지털단지역', '신도림역', '영등포구청역', '홍대입구역'],
          'vehicles': [
            {'name': '5714', 'type': '지선'},
            {'name': '603', 'type': '간선'},
          ],
          'guidance': '5714 (구로디지털단지역 > 홍대입구역)',
          'points': [
            {'lat': 37.5152, 'lng': 126.9012},
            {'lat': 37.5563, 'lng': 126.9236},
          ],
        },
      ],
    },
  ],
  'excluded': [
    {'uid': 'kakao_2', 'reason': 'noCoordinates'},
  ],
};

void main() {
  test('🔴 안드로이드 모양(Map<Object?, Object?>)에서 터지지 않는다', () {
    // as Map<String, dynamic> 캐스트가 있으면 여기서 죽는다.
    final result = RouteResult.fromCallable(androidShape(transitPayload));

    expect(result.routes, hasLength(1));
    expect(result.routes.first.uid, 'kakao_1');
  });

  test('경로 요약을 읽는다', () {
    final route = RouteResult.fromCallable(transitPayload).routes.first;

    expect(route.durationSec, 2105);
    expect(route.distanceM, 16972);
    expect(route.transfers, 2);
    expect(route.fareValue, 2350);
  });

  test('🔴 좌표를 lat·lng 그대로 읽는다', () {
    // 서버가 이미 [lng, lat] → {lat, lng}로 바꿔서 준다. 여기서 또 뒤집으면 안 된다.
    final leg = RouteResult.fromCallable(
      transitPayload,
    ).routes.first.legs.first;

    expect(leg.points.first, const RoutePoint(lat: 37.4981, lng: 127.0281));
    expect(leg.points, hasLength(2));
  });

  test('구간마다 노선·정류장을 읽는다 (화면이 문장을 조립할 재료)', () {
    final leg = RouteResult.fromCallable(
      transitPayload,
    ).routes.first.legs.first;

    expect(leg.mode, RouteMode.subway);
    expect(leg.line, '신분당선');
    expect(leg.lineType, '일반');
    expect(leg.fromStop, '강남');
    expect(leg.toStop, '신논현');
    expect(leg.stopCount, 2);
  });

  test('🔴 중간 정류장 목록을 읽는다 (`6개 정류장` 펼치기)', () {
    final legs = RouteResult.fromCallable(transitPayload).routes.first.legs;

    expect(legs[2].stops, ['구로디지털단지역', '신도림역', '영등포구청역', '홍대입구역']);
    // `양재역 방면`과 빠른 환승 CSV의 조인 키가 둘 다 stops[1]이다.
    expect(legs[2].stops[1], '신도림역');
  });

  test('🔴 stopCount와 stops.length가 어긋나지 않는다', () {
    final legs = RouteResult.fromCallable(transitPayload).routes.first.legs;

    for (final leg in legs) {
      expect(leg.stopCount, leg.stops.length);
    }
  });

  test('🔴 같은 구간의 버스를 전부 읽는다 (첫 대만 남기지 않는다)', () {
    final legs = RouteResult.fromCallable(transitPayload).routes.first.legs;

    expect(legs[2].vehicles.map((v) => v.name), ['5714', '603']);
    expect(legs[2].vehicles.map((v) => v.type), ['지선', '간선']);
    // 요약 필드는 여전히 첫 대다.
    expect(legs[2].line, '5714');
  });

  test('🔴 도보 구간에 노선 정보가 없어도 터지지 않는다', () {
    final legs = RouteResult.fromCallable(transitPayload).routes.first.legs;

    expect(legs[1].mode, RouteMode.walk);
    expect(legs[1].line, isNull);
    expect(legs[1].lineType, isNull);
    expect(legs[1].mode.isVehicle, isFalse);
    // 목록은 null이 아니라 빈 배열이다 — 화면이 길이만 보고 접기·펼치기를 정한다.
    expect(legs[1].vehicles, isEmpty);
  });

  test('stops·vehicles 키가 없어도 빈 목록으로 읽는다 (자가용·구버전 캐시)', () {
    // 🔴 routeCache는 3시간짜리라, 배포 직후에는 이 필드가 없는 문서가 그대로 온다.
    final result = RouteResult.fromCallable({
      'routes': [
        {
          'uid': 'kakao_1',
          'legs': [
            {'mode': 'subway', 'line': '9호선', 'stopCount': 6, 'points': []},
          ],
        },
      ],
    });

    final leg = result.routes.first.legs.first;
    expect(leg.stops, isEmpty);
    expect(leg.vehicles, isEmpty);
  });

  test('🔴 모르는 mode는 transit으로 본다 (선을 안 끊는다)', () {
    // 카카오가 세부 타입을 추가·변경할 수 있다고 명시한다.
    final result = RouteResult.fromCallable({
      'routes': [
        {
          'uid': 'kakao_1',
          'legs': [
            {'mode': '트램', 'points': []},
          ],
        },
      ],
    });

    expect(result.routes.first.legs.first.mode, RouteMode.transit);
  });

  test('제외 사유는 계산 결과와 같은 규약이다', () {
    final result = RouteResult.fromCallable(transitPayload);

    expect(result.excluded, hasLength(1));
    expect(result.excluded.first.uid, 'kakao_2');
    expect(result.excluded.first.reason, ExclusionReason.noCoordinates);
  });

  test('경로를 못 찾은 사람은 noRoute로 온다', () {
    final result = RouteResult.fromCallable({
      'routes': [],
      'excluded': [
        {'uid': 'kakao_1', 'reason': 'noRoute'},
      ],
    });

    expect(result.excluded.first.reason, ExclusionReason.noRoute);
    expect(result.isEmpty, isTrue);
  });

  test('필드가 통째로 없어도 빈 결과로 읽는다 (앱이 멈추지 않게)', () {
    for (final raw in <Object?>[null, {}, 'nonsense', 42]) {
      final result = RouteResult.fromCallable(raw);
      expect(result.routes, isEmpty);
      expect(result.excluded, isEmpty);
    }
  });

  test('uid로 한 사람의 경로를 찾는다', () {
    final result = RouteResult.fromCallable(transitPayload);

    expect(result.routeOf('kakao_1')?.durationSec, 2105);
    expect(result.routeOf('없는사람'), isNull);
  });

  test('allPoints는 모든 구간의 좌표를 잇는다 (카메라를 맞출 때 쓴다)', () {
    final route = RouteResult.fromCallable(transitPayload).routes.first;

    // 지하철 2점 + 도보 1점 + 버스 2점.
    expect(route.allPoints, hasLength(5));
  });

  test('자가용은 단계가 하나이고 환승이 없다', () {
    final result = RouteResult.fromCallable({
      'routes': [
        {
          'uid': 'kakao_1',
          'mode': 'car',
          'durationSec': 3069,
          'distanceM': 17117,
          'transfers': null,
          'fareValue': 1200,
          'legs': [
            {
              'mode': 'car',
              'durationSec': 3069,
              'points': [
                {'lat': 37.4979, 'lng': 127.0276},
              ],
            },
          ],
        },
      ],
    });

    final route = result.routes.first;
    expect(route.mode, RouteMode.car);
    expect(route.transfers, isNull);
    expect(route.legs, hasLength(1));
    expect(route.fareValue, 1200); // 통행료
  });
}
