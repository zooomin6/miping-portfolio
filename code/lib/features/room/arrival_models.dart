import 'midpoint_models.dart';
import 'route_models.dart';

/// `getArrivals`의 도착 한 건. 타임라인 칩은 첫 건을 쓰고, 목록은 다음 단계 확장용으로 보존한다.
class ArrivalItem {
  const ArrivalItem({
    this.line,
    this.lineId,
    this.etaSec,
    this.stopsAway,
    this.message,
  });

  factory ArrivalItem.fromMap(Object? raw) {
    final data = asCallableMap(raw);
    return ArrivalItem(
      line: data['line']?.toString(),
      lineId: data['lineId']?.toString(),
      etaSec: data['etaSec'] is num ? (data['etaSec']! as num).round() : null,
      stopsAway: data['stopsAway'] is num
          ? (data['stopsAway']! as num).round()
          : null,
      message: data['message']?.toString(),
    );
  }

  final String? line;
  final String? lineId;
  final int? etaSec;
  final int? stopsAway;
  final String? message;
}

/// 탈것 구간 하나의 결과. 정보가 없는 것과 호출 실패는 저장소/AsyncValue에서 갈린다.
class LegArrivals {
  const LegArrivals({required this.ok, this.arrivals = const [], this.reason});

  factory LegArrivals.fromMap(Object? raw) {
    final data = asCallableMap(raw);
    return LegArrivals(
      ok: data['ok'] == true,
      arrivals: asCallableList(
        data['arrivals'],
      ).map(ArrivalItem.fromMap).toList(),
      reason: data['reason']?.toString(),
    );
  }

  const LegArrivals.unavailable()
    : ok = false,
      arrivals = const [],
      reason = 'unknownStop';

  final bool ok;
  final List<ArrivalItem> arrivals;
  final String? reason;

  ArrivalItem? get next => arrivals.isEmpty ? null : arrivals.first;
}

/// 경로 leg 인덱스 → 실시간 도착정보. 도보 구간은 맵에 없다.
class RouteArrivals {
  const RouteArrivals(this.byLegIndex);
  const RouteArrivals.empty() : byLegIndex = const {};

  final Map<int, LegArrivals> byLegIndex;

  LegArrivals? forLeg(int index) => byLegIndex[index];
}

/// 타임라인 칩 문구. 초가 없으면 공급자가 준 문장만 쓰고 시간을 만들어내지 않는다.
String arrivalChipLabel(RouteMode mode, LegArrivals? result) {
  if (result == null || !result.ok) return '실시간 정보 없음';
  final arrival = result.next;
  if (arrival == null) return '실시간 정보 없음';

  final etaSec = arrival.etaSec;
  final vehicle = mode == RouteMode.bus ? '버스' : '열차';
  // 서울 버스 실측에서 `곧 도착`은 19초뿐 아니라 112·115초에도 왔다. 앱 임의 문턱보다
  // 공급자의 운행 상태를 우선하되, 시간 숫자는 여전히 traTime만 쓴다.
  if (arrival.message?.trim() == '곧 도착') return '다음 $vehicle 곧 도착';
  if (etaSec != null) {
    if (etaSec < 60) return '다음 $vehicle 곧 도착';
    return '다음 $vehicle ${etaSec ~/ 60}분 후';
  }

  final message = arrival.message?.trim();
  return message == null || message.isEmpty ? '실시간 정보 없음' : message;
}
