import 'package:flutter_test/flutter_test.dart';

import 'package:miping/features/room/arrival_repository.dart';
import 'package:miping/features/room/route_models.dart';

void main() {
  test('한 경로의 탈것 구간을 한 callable 요청 목록으로 만든다', () {
    final requests = arrivalRequestsOf(_route());

    expect(requests, hasLength(2));
    expect(requests.map((item) => item.legIndex), [1, 2]);
    expect(requests[0].payload, {
      'mode': 'subway',
      'stopName': '신논현',
      'lines': ['9호선'],
    });
    expect(requests[1].payload, {
      'mode': 'bus',
      'stopName': '당산역',
      'lines': ['5714', '603'],
      'lat': 37.534,
      'lng': 126.902,
    });
  });

  test('🔴 버스는 leg 첫 좌표를 승차 정류소 매핑 좌표로 보낸다', () {
    final request = arrivalRequestsOf(_route())[1];
    expect(request.payload['lat'], 37.534);
    expect(request.payload['lng'], 126.902);
  });

  test('🔴 좌표가 없는 구버전 버스 캐시는 요청에서 빼고 있는 척하지 않는다', () {
    final route = MemberRoute(
      uid: 'u',
      mode: RouteMode.transit,
      durationSec: 1,
      distanceM: 1,
      legs: const [
        RouteLeg(
          mode: RouteMode.bus,
          durationSec: 1,
          distanceM: 1,
          points: [],
          fromStop: '강남역',
          line: '146',
        ),
      ],
    );
    expect(arrivalRequestsOf(route), isEmpty);
  });

  test('도보·자가용과 승차역/노선 이름이 없는 구간은 요청하지 않는다', () {
    final route = MemberRoute(
      uid: 'u',
      mode: RouteMode.transit,
      durationSec: 1,
      distanceM: 1,
      legs: const [
        RouteLeg(
          mode: RouteMode.walk,
          durationSec: 1,
          distanceM: 1,
          points: [],
        ),
        RouteLeg(
          mode: RouteMode.subway,
          durationSec: 1,
          distanceM: 1,
          points: [],
          line: '2호선',
        ),
        RouteLeg(
          mode: RouteMode.subway,
          durationSec: 1,
          distanceM: 1,
          points: [],
          fromStop: '강남',
        ),
      ],
    );
    expect(arrivalRequestsOf(route), isEmpty);
  });
}

MemberRoute _route() => MemberRoute(
  uid: 'u',
  mode: RouteMode.transit,
  durationSec: 1800,
  distanceM: 10000,
  legs: const [
    RouteLeg(
      mode: RouteMode.walk,
      durationSec: 180,
      distanceM: 200,
      points: [],
    ),
    RouteLeg(
      mode: RouteMode.subway,
      durationSec: 900,
      distanceM: 6000,
      points: [],
      fromStop: '신논현',
      line: '9호선',
      vehicles: [RouteVehicle(name: '9호선')],
    ),
    RouteLeg(
      mode: RouteMode.bus,
      durationSec: 600,
      distanceM: 3500,
      points: [RoutePoint(lat: 37.534, lng: 126.902)],
      fromStop: '당산역',
      line: '5714',
      vehicles: [
        RouteVehicle(name: '5714'),
        RouteVehicle(name: '603'),
      ],
    ),
  ],
);
