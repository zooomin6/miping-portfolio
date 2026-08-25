// '경로 자세히'를 펼쳤을 때 나오는 타임라인 위젯 테스트 (docs/next-steps.md §5의 사진).
//
// 🔴 여기서 못 박는 것 둘이다:
//   ① **가운데 도보가 환승으로 그려지는가** — 첫·마지막 도보와 같은 모양이면 어디서
//      갈아타는지 안 보인다.
//   ② **정류장 목록이 비었을 때 펼치기를 감추는가** — 배포 직후 3시간은 `stops`가 없는
//      캐시 문서가 오므로(routeCache TTL), 눌러도 아무것도 안 나오는 버튼이 실기기에
//      올라간다.
//
// 시계를 고정해 도착 시각을 검증한다 — `DateTime.now()`면 매 실행마다 값이 달라진다.

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:miping/features/room/arrival_models.dart';
import 'package:miping/features/room/route_models.dart';
import 'package:miping/features/room/route_timeline.dart';

/// 사진의 경로 — 도보 4분 → 수인분당선 21분 → 환승 도보 5분 → 1호선 12분.
MemberRoute mockupRoute({
  List<String> subwayStops = const ['강남대학교입구', '한티', '선정릉'],
  List<RouteVehicle> lastVehicles = const [RouteVehicle(name: '1호선')],
}) => MemberRoute(
  uid: 'kakao_1',
  mode: RouteMode.transit,
  durationSec: 2520,
  distanceM: 21000,
  transfers: 2,
  fareValue: 1950,
  legs: [
    const RouteLeg(
      mode: RouteMode.walk,
      durationSec: 240,
      distanceM: 320,
      points: [],
    ),
    RouteLeg(
      mode: RouteMode.subway,
      durationSec: 1260,
      distanceM: 9000,
      points: const [],
      line: '수인분당선',
      lineType: '일반',
      fromStop: subwayStops.isEmpty ? null : subwayStops.first,
      toStop: subwayStops.isEmpty ? null : subwayStops.last,
      stopCount: subwayStops.length,
      stops: subwayStops,
      vehicles: const [RouteVehicle(name: '수인분당선', type: '일반')],
    ),
    const RouteLeg(
      mode: RouteMode.walk,
      durationSec: 300,
      distanceM: 400,
      points: [],
      fromStop: '선정릉역',
      toStop: '선정릉역',
      stopCount: 2,
      stops: ['선정릉역', '선정릉역'],
    ),
    RouteLeg(
      mode: RouteMode.subway,
      durationSec: 720,
      distanceM: 11000,
      points: const [],
      line: '1호선',
      fromStop: '선정릉역',
      toStop: '당정역',
      stopCount: 2,
      stops: const ['선정릉역', '당정역'],
      vehicles: lastVehicles,
    ),
  ],
);

Future<void> pumpTimeline(
  WidgetTester tester, {
  MemberRoute? route,
  AsyncValue<RouteArrivals> arrivals = const AsyncData(RouteArrivals.empty()),
}) {
  return tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          child: RouteTimeline(
            name: '호태',
            destinationName: '당정역',
            route: route ?? mockupRoute(),
            arrivals: arrivals,
            now: DateTime(2026, 8, 21, 15, 11),
          ),
        ),
      ),
    ),
  );
}

void main() {
  testWidgets('출발·도착 점에 시각이 붙는다', (tester) async {
    await pumpTimeline(tester);

    expect(find.text('호태'), findsOne);
    expect(find.text('오후 3:11 출발'), findsOne);
    expect(find.text('당정역'), findsOne);
    expect(find.text('오후 3:53 도착'), findsOne);
  });

  testWidgets('🔴 가운데 도보는 환승으로 그린다', (tester) async {
    await pumpTimeline(tester);

    // 환승역 이름 + 환승 도보 시간. 첫·마지막 도보와 다른 모양이어야 한다.
    expect(find.text('선정릉역'), findsOne);
    expect(find.text('환승 도보 5분'), findsOne);
    // 첫 도보는 거리를 적는다.
    expect(find.text('도보 320m · 4분'), findsOne);
    // 마지막 구간이 지하철이라 '환승 도보'는 하나뿐이다.
    expect(find.textContaining('환승 도보'), findsOne);
  });

  testWidgets('탈것 구간에 노선·소요시간·방면이 있다', (tester) async {
    await pumpTimeline(tester);

    expect(find.text('수인분당선'), findsOne);
    expect(find.text('21분'), findsOne);
    // 방면은 다음 정차역이다 — 카카오가 종착역을 주지 않는다.
    expect(find.text('한티 방면'), findsOne);
  });

  testWidgets('정류장을 눌러 펼친다 (접혀 있을 때는 목록이 없다)', (tester) async {
    await pumpTimeline(tester);

    // 승·하차를 뺀 중간 정류장 1개.
    expect(find.text('1개 정류장'), findsOne);
    expect(find.text('한티'), findsNothing);

    await tester.tap(find.text('1개 정류장'));
    await tester.pump();

    expect(find.text('한티'), findsOne);
  });

  testWidgets('🔴 정류장 목록이 비면 펼치기를 감춘다 (옛 캐시)', (tester) async {
    await pumpTimeline(tester, route: mockupRoute(subwayStops: const []));

    expect(find.textContaining('정류장'), findsNothing);
  });

  testWidgets('같은 정류장에 오는 다른 버스를 함께 적는다', (tester) async {
    await pumpTimeline(
      tester,
      route: mockupRoute(
        lastVehicles: const [
          RouteVehicle(name: '5714', type: '지선'),
          RouteVehicle(name: '603', type: '간선'),
        ],
      ),
    );

    expect(find.text('이 정류장에서 603도 타요'), findsOne);
  });

  testWidgets('한 대뿐이면 다른 버스 줄이 없다', (tester) async {
    await pumpTimeline(tester);

    expect(find.textContaining('도 타요'), findsNothing);
  });

  testWidgets("탈것 줄에 '다음 열차 3분 후' 칩을 붙인다", (tester) async {
    await pumpTimeline(
      tester,
      arrivals: const AsyncData(
        RouteArrivals({
          1: LegArrivals(ok: true, arrivals: [ArrivalItem(etaSec: 227)]),
        }),
      ),
    );

    expect(find.text('다음 열차 3분 후'), findsOneWidget);
    expect(find.byKey(const ValueKey('arrival-1')), findsOneWidget);
  });

  testWidgets('도착정보 로딩·정보 없음 상태도 같은 칩 자리를 쓴다', (tester) async {
    await pumpTimeline(tester, arrivals: const AsyncLoading<RouteArrivals>());

    // mock 경로에는 지하철 구간이 두 개다.
    expect(find.text('도착정보 확인 중'), findsNWidgets(2));

    await pumpTimeline(tester);
    expect(find.text('실시간 정보 없음'), findsNWidgets(2));
  });

  testWidgets('도착정보 호출 실패를 칩에서 밝힌다', (tester) async {
    await pumpTimeline(
      tester,
      arrivals: AsyncError<RouteArrivals>(
        Exception('offline'),
        StackTrace.empty,
      ),
    );

    expect(find.text('도착정보 없음'), findsNWidgets(2));
  });
}
