import 'route_models.dart';

/// 경로를 사람이 읽는 문장으로 바꾼다. (docs/route.md §3-1 — 앱 안 길찾기)
///
/// **위젯 밖 순수 함수다.** 화면에 나가는 문장은 유닛 테스트로 고정한다 — 정거장 수를
/// 하나 더하거나 덜하는 실수는 위젯 테스트로도 눈으로도 잘 안 잡힌다.
///
/// ⚠️ 서버가 주는 `guidance`를 그대로 쓰지 않는다. 카카오가 만든 문장인데
/// `'신논현신논현역 환승'` 처럼 역명이 겹쳐 오는 경우가 있다(docs/travel_time.md §3-4 ⑥).
/// `line`·`fromStop`·`toStop`으로 직접 조립하고, 재료가 없을 때만 `guidance`로 물러난다.

/// 구간 제목 — **무엇을 타는지**. `'9호선 급행'` · `'도보'` · `'자가용'`
String legTitle(RouteLeg leg) {
  switch (leg.mode) {
    case RouteMode.walk:
      return '도보';
    case RouteMode.car:
      return '자가용';
    case RouteMode.bus:
    case RouteMode.subway:
    case RouteMode.transit:
      final line = leg.line;
      if (line == null || line.isEmpty) return leg.guidance ?? '대중교통';

      // `'일반'`은 정보가 없다 — 급행·특급처럼 **다른 등급만** 덧붙인다.
      final grade = leg.lineType;
      final meaningful = grade != null && grade.isNotEmpty && grade != '일반';
      return meaningful ? '$line $grade' : line;
  }
}

/// 구간 부제 — **어디서 어디까지**. 탈것은 `'강남 → 당산 · 5정거장'`, 도보·자가용은 거리.
String? legDetail(RouteLeg leg) {
  if (leg.mode == RouteMode.walk || leg.mode == RouteMode.car) {
    return leg.distanceM > 0 ? formatDistance(leg.distanceM) : null;
  }

  final from = leg.fromStop;
  final to = leg.toStop;
  if (from == null || to == null) return null;

  // 🔴 `stopCount`는 **정차 수**다. 정거장 수는 그보다 하나 적다
  // (강남·신논현 2정차 = 1정거장).
  final stops = leg.stopCount > 1 ? ' · ${leg.stopCount - 1}정거장' : '';
  return '$from → $to$stops';
}

/// 구간의 방면 — `'신도림역 방면'`. 다음 정차역을 붙인다.
///
/// 🔴 **카카오는 방면·종착역을 주지 않는다.** 사진의 `왕십리 방면`은 종착역인데, 우리가
/// 가진 것은 정류장 목록뿐이라 `stops[1]`(= 승차 다음 정차역)으로 방향을 말한다 —
/// 같은 역에서 양방향을 가리는 데는 이것으로 충분하다(docs/next-steps.md §5).
///
/// 정류장 목록이 짧으면(승·하차 둘뿐) null이다 — 다음 역이 곧 하차역이라 정보가 없다.
String? legDirection(RouteLeg leg) {
  if (leg.stops.length < 3) return null;
  return '${leg.stops[1]} 방면';
}

/// 지나치는 중간 정류장 — `'6개 정류장 ⌄'` 을 펼치면 나오는 목록.
///
/// 양 끝(승차·하차)을 뺀 나머지다. **개수와 목록이 같은 곳에서 나와야 한다** —
/// `'6개 정류장'`을 눌러 5개가 펼쳐지면 그건 버그로 읽힌다.
List<String> middleStops(RouteLeg leg) {
  if (leg.stops.length < 3) return const [];
  return leg.stops.sublist(1, leg.stops.length - 1);
}

/// `'오후 3:11'`. 24시간제로 적으면 저녁 약속에서 한 번씩 잘못 읽힌다.
String formatClock(DateTime at) {
  final hour = at.hour % 12 == 0 ? 12 : at.hour % 12;
  return '${at.hour < 12 ? '오전' : '오후'} $hour:${at.minute.toString().padLeft(2, '0')}';
}

/// 경로 한 줄 요약. `'34분 · 환승 2회 · 2,350원'`
///
/// 없는 값은 아예 안 적는다 — 자가용은 환승이 없고(null), 통행료가 0인 경로도 흔하다.
/// `'환승 0회'`나 `'0원'`은 정보가 아니라 잡음이다.
String routeSummary(MemberRoute route) {
  final parts = <String>[formatDuration(route.durationSec)];

  final transfers = route.transfers;
  if (transfers != null && transfers > 0) parts.add('환승 $transfers회');

  if (route.distanceM > 0 && route.mode == RouteMode.car) {
    parts.add(formatDistance(route.distanceM));
  }

  final fare = route.fareValue;
  if (fare != null && fare > 0) parts.add(formatWon(fare));

  return parts.join(' · ');
}

/// 초 → *"34분"* · *"1시간 5분"*. 화면에 나가는 숫자는 전부 실측값이다.
///
/// `formatDistance`·`formatWon`과 같은 가족이라 여기 있다. 원래는 결과 화면
/// (midpoint_result_page.dart)에 있었는데, 그러면 이 파일이 위젯 파일을 가져와야 해서
/// **import가 순환**한다.
String formatDuration(int seconds) {
  final minutes = (seconds / 60).round();
  if (minutes < 60) return '$minutes분';
  final remainder = minutes % 60;
  return remainder == 0
      ? '${minutes ~/ 60}시간'
      : '${minutes ~/ 60}시간 $remainder분';
}

/// `280m` · `12.5km`. 1km부터는 km로 바꾼다 — `12500m`는 읽는 데 시간이 걸린다.
String formatDistance(int meters) {
  if (meters < 1000) return '${meters}m';
  return '${(meters / 1000).toStringAsFixed(1)}km';
}

/// `2,350원`. 천 단위 구분이 없으면 요금인지 거리인지 한눈에 안 갈린다.
///
/// `intl` 패키지를 새로 넣지 않는다 — 이 한 곳에만 필요하다.
String formatWon(int value) {
  final digits = value.abs().toString();
  final buffer = StringBuffer(value < 0 ? '-' : '');

  for (var i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 == 0) buffer.write(',');
    buffer.write(digits[i]);
  }
  return '$buffer원';
}
