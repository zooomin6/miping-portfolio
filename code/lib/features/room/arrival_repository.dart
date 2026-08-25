import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../auth/kakao_auth.dart' show functionsRegion;
import 'arrival_models.dart';
import 'midpoint_models.dart';
import 'route_models.dart';

class ArrivalFailure implements Exception {
  const ArrivalFailure(this.message, {this.retryable = true});

  final String message;
  final bool retryable;

  @override
  String toString() => 'ArrivalFailure: $message';
}

/// `getArrivals` callable 한 겹. 경로의 탈것 구간을 묶어 한 번만 호출한다.
class ArrivalFetcher {
  ArrivalFetcher(this._functions);

  factory ArrivalFetcher.forRegion() =>
      ArrivalFetcher(FirebaseFunctions.instanceFor(region: functionsRegion));

  final FirebaseFunctions _functions;

  Future<RouteArrivals> fetch(MemberRoute route) async {
    final queries = arrivalRequestsOf(route);
    if (queries.isEmpty) return const RouteArrivals.empty();

    try {
      final response = await _functions
          .httpsCallable('getArrivals')
          .call<Object?>({
            'items': [for (final query in queries) query.payload],
          });
      final data = asCallableMap(response.data);
      final results = asCallableList(data['results']);
      final byLeg = <int, LegArrivals>{};
      for (final (resultIndex, query) in queries.indexed) {
        byLeg[query.legIndex] = resultIndex < results.length
            ? LegArrivals.fromMap(results[resultIndex])
            : const LegArrivals.unavailable();
      }
      return RouteArrivals(byLeg);
    } on FirebaseFunctionsException catch (error) {
      throw _failureOf(error);
    }
  }

  ArrivalFailure _failureOf(FirebaseFunctionsException error) =>
      switch (error.code) {
        'resource-exhausted' => ArrivalFailure(
          error.message ?? '오늘 실시간 도착정보 사용량을 다 썼어요.',
          retryable: false,
        ),
        'failed-precondition' => const ArrivalFailure(
          '도착정보 서비스 설정에 문제가 있어요.',
          retryable: false,
        ),
        'invalid-argument' => const ArrivalFailure(
          '실시간 도착정보를 불러올 수 없어요.',
          retryable: false,
        ),
        _ => const ArrivalFailure('실시간 도착정보를 불러오지 못했어요.'),
      };
}

/// 서버로 보낼 탈것 구간들. 호출과 무관한 순수 변환이라 좌표 누락까지 단위 테스트한다.
List<({int legIndex, Map<String, Object?> payload})> arrivalRequestsOf(
  MemberRoute route,
) {
  final result = <({int legIndex, Map<String, Object?> payload})>[];
  for (final (index, leg) in route.legs.indexed) {
    if (leg.mode != RouteMode.subway && leg.mode != RouteMode.bus) continue;
    final stopName = leg.fromStop?.trim();
    if (stopName == null || stopName.isEmpty) continue;

    final lines = leg.vehicles.isNotEmpty
        ? leg.vehicles
              .map((vehicle) => vehicle.name)
              .where((name) => name.isNotEmpty)
              .toList()
        : leg.line == null || leg.line!.isEmpty
        ? <String>[]
        : <String>[leg.line!];
    // 어느 노선인지 모르면 환승역의 다른 열차/버스를 현재 leg 도착으로 잘못 붙일 수 있다.
    if (lines.isEmpty) continue;
    final payload = <String, Object?>{
      'mode': leg.mode == RouteMode.bus ? 'bus' : 'subway',
      'stopName': stopName,
      'lines': lines,
    };

    if (leg.mode == RouteMode.bus) {
      // 구버전 캐시에 points가 없으면 좌표→정류소 매핑을 할 수 없다. 그 구간만 정보 없음으로
      // 두고 서버 요청에서 뺀다 — 엉뚱한 좌표나 0,0을 있는 척 보내지 않는다.
      if (leg.points.isEmpty) continue;
      payload['lat'] = leg.points.first.lat;
      payload['lng'] = leg.points.first.lng;
    }
    result.add((legIndex: index, payload: payload));
  }
  return result;
}

final arrivalFetcherProvider = Provider<ArrivalFetcher>(
  (ref) => ArrivalFetcher.forRegion(),
);

/// 상세 타임라인이 펼쳐져 있는 동안만 살아 있다. 접었다 다시 열면 새 실시간 값을 받는다.
final routeArrivalsProvider = FutureProvider.autoDispose
    .family<RouteArrivals, MemberRoute>(
      (ref, route) => ref.watch(arrivalFetcherProvider).fetch(route),
    );
