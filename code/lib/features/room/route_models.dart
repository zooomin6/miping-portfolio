import 'midpoint_models.dart';

/// `getRoutes` Cloud Function이 돌려주는 모양. 서버 계약은 docs/route.md §4-1.
///
/// 지도에 그릴 **선 좌표**와 앱 안에서 보여줄 **길찾기 단계**가 같은 응답에 들어 있다 —
/// 카카오가 둘을 한 번에 주기 때문이고(docs/travel_time.md §3-4 ③), 그래서 상세를
/// 보여주는 데 추가 호출이 없다.
///
/// 🔴 callable 응답은 플랫폼에 따라 `Map<Object?, Object?>`로 온다 — `as Map<String, dynamic>`은
/// **안드로이드에서 그대로 터진다.** [midpoint_models.dart]가 같은 이유로 만든 방어 변환을
/// 재사용한다(`asCallableMap` 계열).

/// 경로선 한 점. 지도 SDK 타입(`LatLng`)을 쓰지 않는다 — 모델이 네이티브 지도에 묶이면
/// 유닛 테스트에서 못 다룬다. 변환은 `route_polylines.dart`가 한다(docs/route.md §4-2).
class RoutePoint {
  const RoutePoint({required this.lat, required this.lng});

  factory RoutePoint.fromMap(Object? raw) {
    final data = asCallableMap(raw);
    return RoutePoint(
      lat: asCallableDouble(data['lat']),
      lng: asCallableDouble(data['lng']),
    );
  }

  final double lat;
  final double lng;

  @override
  bool operator ==(Object other) =>
      other is RoutePoint && other.lat == lat && other.lng == lng;

  @override
  int get hashCode => Object.hash(lat, lng);

  @override
  String toString() => 'RoutePoint($lat, $lng)';
}

/// 이동 수단 한 구간. 대중교통은 단계 수만큼, 자가용은 하나다.
enum RouteMode {
  walk,
  bus,
  subway,
  car,

  /// 카카오가 세부 타입을 추가·변경할 수 있다고 명시한다 — 모르는 값이 와도 **선은 그린다.**
  /// 버리면 경로가 중간에 끊겨 *"여기서 끝인가?"* 로 읽힌다.
  transit;

  static RouteMode fromCode(String? code) => switch (code) {
    'walk' => walk,
    'bus' => bus,
    'subway' => subway,
    'car' => car,
    _ => transit,
  };

  /// 탈것 구간인지. 도보에는 노선·정류장 정보가 없다(서버에서 `vehicles` 키가 안 온다).
  bool get isVehicle => this != walk;
}

/// 한 구간을 지나는 탈것 하나. 같은 정류장·같은 방향에 여러 대가 온다(실측 최대 14대).
class RouteVehicle {
  const RouteVehicle({required this.name, this.type});

  factory RouteVehicle.fromMap(Object? raw) {
    final data = asCallableMap(raw);
    return RouteVehicle(
      name: data['name']?.toString() ?? '',
      type: data['type'] as String?,
    );
  }

  /// 노선 이름(`5714`·`9호선`).
  final String name;

  /// 등급(`지선`·`간선`·`급행`).
  final String? type;
}

/// 경로의 한 구간 — 선 하나와 그 구간의 안내 한 줄.
class RouteLeg {
  const RouteLeg({
    required this.mode,
    required this.durationSec,
    required this.distanceM,
    required this.points,
    this.line,
    this.lineType,
    this.fromStop,
    this.toStop,
    this.stopCount = 0,
    this.stops = const [],
    this.vehicles = const [],
    this.guidance,
  });

  factory RouteLeg.fromMap(Object? raw) {
    final data = asCallableMap(raw);
    return RouteLeg(
      mode: RouteMode.fromCode(data['mode']?.toString()),
      durationSec: asCallableInt(data['durationSec']),
      distanceM: asCallableInt(data['distanceM']),
      points: asCallableList(data['points']).map(RoutePoint.fromMap).toList(),
      line: data['line'] as String?,
      lineType: data['lineType'] as String?,
      fromStop: data['fromStop'] as String?,
      toStop: data['toStop'] as String?,
      stopCount: asCallableInt(data['stopCount']),
      stops: asCallableList(
        data['stops'],
      ).map((stop) => stop?.toString() ?? '').toList(),
      vehicles: asCallableList(
        data['vehicles'],
      ).map(RouteVehicle.fromMap).toList(),
      guidance: data['guidance'] as String?,
    );
  }

  final RouteMode mode;
  final int durationSec;
  final int distanceM;

  /// 지도에 그릴 좌표. 서버가 이미 솎아서 보낸다(leg당 120점 이하).
  final List<RoutePoint> points;

  /// 노선 이름(`9호선`·`121`). 도보·자가용은 null.
  final String? line;

  /// 등급(`일반`·`급행`). 노선이 있을 때만 의미가 있다.
  final String? lineType;

  final String? fromStop;
  final String? toStop;

  /// 정차 수. `fromStop`부터 `toStop`까지 몇 정거장인지 세는 데 쓴다.
  ///
  /// 서버가 [stops]에서 세므로 **`stops.length`와 항상 같다** — 어긋나면 *"6개 정류장"* 을
  /// 눌렀을 때 5개가 펼쳐진다.
  final int stopCount;

  /// 지나는 정류장·역 이름 전체(승차 → 하차, 양 끝 포함). 도보·자가용은 비어 있다.
  ///
  /// `6개 정류장 ⌄` 펼치기와 `양재역 방면`(= `stops[1]`)이 이걸 쓴다. 빠른 환승 CSV의
  /// 조인 키(`환승이후역명`)도 `stops[1]`이다(docs/next-steps.md §6-4).
  final List<String> stops;

  /// 같은 구간을 지나는 탈것 전부. [line]·[lineType]은 그중 첫 대다.
  ///
  /// 버스는 *"같은 경로 버스 여러 대"* 가 흔하다 — 실측에서 한 정류장에 14대까지 왔다.
  final List<RouteVehicle> vehicles;

  /// 카카오가 만든 안내 문장.
  ///
  /// ⚠️ **폴백으로만 쓴다.** `'신논현신논현역 환승'`처럼 역명이 겹쳐 오는 경우가 있다
  /// (docs/travel_time.md §3-4 ⑥) → 화면은 [line]·[fromStop]·[toStop]으로 직접 조립한다.
  final String? guidance;
}

/// 참여자 한 명의 경로. **경로가 참여자별인 이유는 (출발 좌표 + 교통수단)이 다르기 때문**이다.
class MemberRoute {
  const MemberRoute({
    required this.uid,
    required this.mode,
    required this.durationSec,
    required this.distanceM,
    required this.legs,
    this.transfers,
    this.fareValue,
  });

  factory MemberRoute.fromMap(Object? raw) {
    final data = asCallableMap(raw);
    return MemberRoute(
      uid: data['uid']?.toString() ?? '',
      // 서버는 ERD 표기(`publicTransit`/`car`)를 그대로 준다 — leg의 mode와 다른 어휘다.
      mode: data['mode']?.toString() == 'car'
          ? RouteMode.car
          : RouteMode.transit,
      durationSec: asCallableInt(data['durationSec']),
      distanceM: asCallableInt(data['distanceM']),
      transfers: data['transfers'] is num
          ? (data['transfers']! as num).round()
          : null,
      fareValue: data['fareValue'] is num
          ? (data['fareValue']! as num).round()
          : null,
      legs: asCallableList(data['legs']).map(RouteLeg.fromMap).toList(),
    );
  }

  final String uid;

  /// 이 사람이 고른 교통수단. 자가용은 단계 목록이 없어 화면이 요약 한 줄만 보여준다.
  final RouteMode mode;

  final int durationSec;
  final int distanceM;

  /// 환승 횟수. 자가용은 null.
  final int? transfers;

  /// 요금(원). 대중교통은 교통요금, 자가용은 통행료다.
  final int? fareValue;

  final List<RouteLeg> legs;

  /// 지도에 그릴 좌표 전체. 카메라를 맞출 때 쓴다.
  Iterable<RoutePoint> get allPoints => legs.expand((leg) => leg.points);
}

/// `getRoutes` 한 번의 결과.
class RouteResult {
  const RouteResult({required this.routes, required this.excluded});

  factory RouteResult.fromCallable(Object? raw) {
    final data = asCallableMap(raw);
    return RouteResult(
      routes: asCallableList(data['routes']).map(MemberRoute.fromMap).toList(),
      excluded: asCallableList(
        data['excluded'],
      ).map(ExcludedMember.fromMap).toList(),
    );
  }

  const RouteResult.empty() : routes = const [], excluded = const [];

  final List<MemberRoute> routes;

  /// 경로를 못 그린 사람과 사유. 계산 결과의 `excluded`와 **같은 규약**이라 화면이
  /// 같은 문구 로직을 쓴다(좌표 없음 / 경로 없음).
  final List<ExcludedMember> excluded;

  bool get isEmpty => routes.isEmpty;

  MemberRoute? routeOf(String uid) {
    for (final route in routes) {
      if (route.uid == uid) return route;
    }
    return null;
  }
}
