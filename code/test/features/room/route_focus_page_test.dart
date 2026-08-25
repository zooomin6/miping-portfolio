import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:miping/features/map/map_page.dart';
import 'package:miping/features/map/map_service.dart';
import 'package:miping/features/room/route_colors.dart';
import 'package:miping/features/room/route_focus_page.dart';
import 'package:miping/features/room/route_models.dart';

const _route = MemberRoute(
  uid: 'me',
  mode: RouteMode.transit,
  durationSec: 3720,
  distanceM: 12000,
  transfers: 1,
  fareValue: 1950,
  legs: [
    RouteLeg(
      mode: RouteMode.walk,
      durationSec: 240,
      distanceM: 320,
      points: [
        RoutePoint(lat: 37.50, lng: 127.02),
        RoutePoint(lat: 37.51, lng: 127.03),
      ],
    ),
    RouteLeg(
      mode: RouteMode.subway,
      durationSec: 1260,
      distanceM: 8000,
      points: [
        RoutePoint(lat: 37.51, lng: 127.03),
        RoutePoint(lat: 37.54, lng: 127.04),
      ],
      line: '수인분당선',
    ),
  ],
);

void main() {
  testWidgets('경로 집중 화면은 본인 핀·중간지점·본인 경로만 지도에 넘긴다', (tester) async {
    const origin = PlaceSearchResult(
      id: 'me',
      name: '내 위치',
      address: '강남구',
      roadAddress: '',
      latitude: 37.50,
      longitude: 127.02,
    );
    const destination = PlaceSearchResult(
      id: 'midpoint_0',
      name: '성수동2가',
      address: '성동구',
      roadAddress: '',
      latitude: 37.54,
      longitude: 127.04,
    );

    await tester.pumpWidget(
      const ProviderScope(
        child: MaterialApp(
          home: RouteFocusPage(
            origin: origin,
            originPaletteSlot: 3,
            destination: destination,
            destinationRank: 0,
            route: _route,
          ),
        ),
      ),
    );

    final map = tester.widget<MapView>(find.byType(MapView));
    expect(map.placesController!.places, hasLength(1));
    expect(map.placesController!.places.single.id, 'me');
    expect(map.placesController!.paletteSlotOf(0), 3);
    expect(map.midpoint!.id, 'midpoint_0');
    expect(map.midpointRadiusM, isNull);
    // 도보 1겹 + 지하철의 본인색 후광·노선색 2겹.
    expect(map.routes, hasLength(3));
    expect(map.routes.first.dashed, isTrue); // 첫 구간은 도보 점 경로
    expect(map.routes[1].glow, isTrue);
    expect(map.routes[2].color, routeLegColor(_route.legs[1]));

    expect(find.text('내 가는 길'), findsOneWidget);
    expect(find.text('1시간 2분 · 환승 1회 · 1950원'), findsOneWidget);
    expect(find.text('길안내 시작'), findsNothing);
  });
}
