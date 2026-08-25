import 'package:flutter_test/flutter_test.dart';

import 'package:miping/features/room/arrival_models.dart';
import 'package:miping/features/room/route_models.dart';

void main() {
  test('🔴 Android callable 모양(Map<Object?, Object?>)에서 도착정보를 읽는다', () {
    final result = LegArrivals.fromMap(<Object?, Object?>{
      'ok': true,
      'arrivals': <Object?>[
        <Object?, Object?>{
          'line': '9호선',
          'lineId': '1009',
          'etaSec': 227,
          'stopsAway': 2,
        },
      ],
    });

    expect(result.ok, isTrue);
    expect(result.next?.lineId, '1009');
    expect(result.next?.etaSec, 227);
    expect(result.next?.stopsAway, 2);
  });

  test("227초 열차를 '다음 열차 3분 후'로 표시한다", () {
    const result = LegArrivals(ok: true, arrivals: [ArrivalItem(etaSec: 227)]);
    expect(arrivalChipLabel(RouteMode.subway, result), '다음 열차 3분 후');
  });

  test('버스와 열차 문구를 가른다', () {
    const result = LegArrivals(ok: true, arrivals: [ArrivalItem(etaSec: 180)]);
    expect(arrivalChipLabel(RouteMode.bus, result), '다음 버스 3분 후');
    expect(arrivalChipLabel(RouteMode.subway, result), '다음 열차 3분 후');
  });

  test('1분 미만은 곧 도착이다', () {
    const result = LegArrivals(ok: true, arrivals: [ArrivalItem(etaSec: 59)]);
    expect(arrivalChipLabel(RouteMode.subway, result), '다음 열차 곧 도착');
  });

  test('공급자가 곧 도착이라 하면 112초여도 그 상태를 우선한다', () {
    const result = LegArrivals(
      ok: true,
      arrivals: [ArrivalItem(etaSec: 112, message: '곧 도착')],
    );
    expect(arrivalChipLabel(RouteMode.bus, result), '다음 버스 곧 도착');
  });

  test('초가 없으면 공급자 문장을 그대로 쓰고 시간을 만들지 않는다', () {
    const result = LegArrivals(
      ok: true,
      arrivals: [ArrivalItem(message: '출발대기')],
    );
    expect(arrivalChipLabel(RouteMode.bus, result), '출발대기');
  });

  test('빈 결과는 실시간 정보 없음이다', () {
    expect(
      arrivalChipLabel(RouteMode.bus, const LegArrivals.unavailable()),
      '실시간 정보 없음',
    );
  });
}
