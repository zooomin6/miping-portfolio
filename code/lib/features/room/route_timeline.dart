import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../theme/app_colors.dart';
import '../../theme/app_spacing.dart';
import '../../theme/app_typography.dart';
import 'arrival_models.dart';
import 'route_colors.dart';
import 'route_labels.dart';
import 'route_models.dart';

/// 한 사람의 경로를 **위에서 아래로** 펼친 타임라인 (docs/next-steps.md §5의 사진).
///
/// `경로 자세히`를 펼쳤을 때 나오는 것이고, 접힌 요약(칩·아이콘 줄)은
/// [CandidateRouteDetail]이 그린다 — 이 위젯은 **펼친 안쪽만** 담당한다.
///
/// 구간·정류장·노선은 지도 경로 응답을 그대로 써 **추가 호출 0**이고(docs/route.md §3-1),
/// 실시간 도착정보만 캐시 없는 `getArrivals`로 따로 받는다. 둘을 섞으면 3시간짜리 경로
/// 캐시에 낡은 도착정보가 남는다(docs/next-steps.md §6-6).
///
/// ⚠️ 사진에 있는 `혼잡 보통`·`여유`는 **공급원이 없어 뺐다**(§6-6 — 있는 척하면 안 된다).
/// `다음 열차 3분 후`는 경로 캐시와 분리된 `getArrivals` 결과다.
class RouteTimeline extends StatelessWidget {
  const RouteTimeline({
    super.key,
    required this.name,
    required this.destinationName,
    required this.route,
    this.arrivals = const AsyncData(RouteArrivals.empty()),
    this.now,
  });

  /// 누구의 길인지. 방 안이면 닉네임, 방 밖이면 장소 이름이다.
  final String name;

  /// 도착지 — 지금 보고 있는 후보의 이름.
  final String destinationName;

  final MemberRoute route;

  /// 탈것 구간별 실시간 도착정보. 경로의 3시간 캐시와 별도 요청이다.
  final AsyncValue<RouteArrivals> arrivals;

  /// 도착 시각 계산의 기준. 테스트에서 시계를 고정하려고 받는다.
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    // 대중교통에는 출발 시각 파라미터가 아예 없어 **항상 "지금 기준"** 이다
    // (docs/travel_time.md §3-2). 그래서 도착 시각도 지금부터 센다.
    final start = now ?? DateTime.now();
    final legs = route.legs;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _NodeRow(
          label: name,
          time: '${formatClock(start)} 출발',
          color: AppColors.selectedOutline,
          icon: Icons.trip_origin,
        ),
        for (final (index, leg) in legs.indexed) _legRow(legs, index, leg),
        _NodeRow(
          label: destinationName,
          time:
              '${formatClock(start.add(Duration(seconds: route.durationSec)))} 도착',
          color: AppColors.selectedOutline,
          icon: Icons.place,
        ),
      ],
    );
  }

  /// 구간 한 줄.
  ///
  /// 🔴 **가운데 도보는 환승이다.** 사진의 `선정릉역 / 환승 도보 5분`이 그 구간이다 —
  /// 첫·마지막 도보(출발지 → 정류장)와 같은 모양으로 그리면 어디서 갈아타는지 안 보인다.
  Widget _legRow(List<RouteLeg> legs, int index, RouteLeg leg) {
    if (leg.mode != RouteMode.walk) {
      return _VehicleRow(leg: leg, legIndex: index, arrivals: arrivals);
    }
    if (index == 0 || index == legs.length - 1) return _WalkRow(leg: leg);
    return _TransferRow(leg: leg, previous: legs[index - 1]);
  }
}

/// 타임라인의 점 — 출발지 · 환승역 · 도착지.
class _NodeRow extends StatelessWidget {
  const _NodeRow({
    required this.label,
    required this.color,
    required this.icon,
    this.time,
    this.detail,
  });

  final String label;
  final Color color;
  final IconData icon;

  /// `오후 3:11 출발`. 환승역에는 없다 — 중간 시각은 실시간 없이 단정할 수 없다.
  final String? time;

  /// `환승 도보 5분`.
  final String? detail;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: AppSpacing.xs),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: _railWidth,
            child: Icon(icon, size: 18, color: color),
          ),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  label,
                  style: AppTypography.caption.copyWith(
                    color: AppColors.textStrong,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                if (detail != null)
                  Text(
                    detail!,
                    style: AppTypography.caption.copyWith(
                      color: AppColors.unselected,
                    ),
                  ),
              ],
            ),
          ),
          if (time != null)
            Text(
              time!,
              style: AppTypography.caption.copyWith(color: AppColors.textMuted),
            ),
        ],
      ),
    );
  }
}

/// 첫·마지막 도보 — `도보 320m · 4분`
class _WalkRow extends StatelessWidget {
  const _WalkRow({required this.leg});

  final RouteLeg leg;

  @override
  Widget build(BuildContext context) {
    final distance = leg.distanceM > 0
        ? '${formatDistance(leg.distanceM)} · '
        : '';

    return _RailRow(
      color: AppColors.unselected,
      dashed: true,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.sm),
        child: Text(
          '도보 $distance${formatDuration(leg.durationSec)}',
          style: AppTypography.caption.copyWith(color: AppColors.unselected),
        ),
      ),
    );
  }
}

/// 가운데 도보 = 환승 — `선정릉역 / 환승 도보 5분`
///
/// 역 이름은 도보 구간의 승차 정류장이고, 없으면 앞 구간의 하차 정류장으로 물러난다.
class _TransferRow extends StatelessWidget {
  const _TransferRow({required this.leg, required this.previous});

  final RouteLeg leg;
  final RouteLeg previous;

  @override
  Widget build(BuildContext context) {
    return _NodeRow(
      label: leg.fromStop ?? previous.toStop ?? '환승',
      color: AppColors.unselected,
      icon: Icons.radio_button_unchecked,
      detail: '환승 도보 ${formatDuration(leg.durationSec)}',
    );
  }
}

/// 탈것 구간 — 노선 색 세로선 · 방면 · 정류장 펼치기 · 같은 경로 버스 여러 대.
class _VehicleRow extends StatefulWidget {
  const _VehicleRow({
    required this.leg,
    required this.legIndex,
    required this.arrivals,
  });

  final RouteLeg leg;
  final int legIndex;
  final AsyncValue<RouteArrivals> arrivals;

  @override
  State<_VehicleRow> createState() => _VehicleRowState();
}

class _VehicleRowState extends State<_VehicleRow> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final leg = widget.leg;
    final color = legColor(leg);
    final direction = legDirection(leg);
    final stops = middleStops(leg);
    // 같은 정류장에 오는 다른 버스. 첫 대는 제목에 이미 있다.
    final others = leg.vehicles.length > 1
        ? leg.vehicles.skip(1).map((vehicle) => vehicle.name).join(' · ')
        : null;

    return _RailRow(
      color: color,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: AppSpacing.sm),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    legTitle(leg),
                    style: AppTypography.caption.copyWith(
                      color: color,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                Text(
                  formatDuration(leg.durationSec),
                  style: AppTypography.caption.copyWith(
                    color: AppColors.textStrong,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
            if (leg.mode == RouteMode.bus || leg.mode == RouteMode.subway) ...[
              const SizedBox(height: AppSpacing.xs),
              _ArrivalChip(
                legIndex: widget.legIndex,
                mode: leg.mode,
                arrivals: widget.arrivals,
              ),
            ],
            // `신논현 → 당산 · 5정거장`. 타임라인의 점은 출발지·환승역·도착지뿐이라,
            // **중간에 낀 구간의 승·하차역은 여기 적지 않으면 어디서도 안 보인다.**
            if (legDetail(leg) case final detail?)
              Text(
                detail,
                style: AppTypography.caption.copyWith(
                  color: AppColors.unselected,
                ),
              ),
            if (direction != null)
              Text(
                direction,
                style: AppTypography.caption.copyWith(
                  color: AppColors.unselected,
                ),
              ),
            if (others != null)
              Text(
                '이 정류장에서 $others도 타요',
                style: AppTypography.caption.copyWith(
                  color: AppColors.unselected,
                ),
              ),
            // ⚠️ 배포 직후 3시간은 `stops`가 빈 캐시 문서가 온다(routeCache TTL) →
            // **비어 있으면 펼치기 자체를 감춘다.** 눌러도 아무것도 안 나오는 버튼은
            // 고장으로 읽힌다(docs/route.md §4-1).
            if (stops.isNotEmpty) ...[
              const SizedBox(height: AppSpacing.xs),
              InkWell(
                onTap: () => setState(() => _expanded = !_expanded),
                borderRadius: BorderRadius.circular(6),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 2),
                  child: Row(
                    children: [
                      Text(
                        '${stops.length}개 정류장',
                        style: AppTypography.caption.copyWith(
                          color: AppColors.selected,
                        ),
                      ),
                      Icon(
                        _expanded ? Icons.expand_less : Icons.expand_more,
                        size: 16,
                        color: AppColors.selected,
                      ),
                    ],
                  ),
                ),
              ),
              if (_expanded)
                for (final stop in stops)
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: Text(
                      stop,
                      style: AppTypography.caption.copyWith(
                        color: AppColors.unselected,
                      ),
                    ),
                  ),
            ],
          ],
        ),
      ),
    );
  }
}

/// 경로 응답과 분리된 실시간 칩. 네 상태가 같은 자리를 써서 로딩 중 레이아웃이 뛰지 않는다.
class _ArrivalChip extends StatelessWidget {
  const _ArrivalChip({
    required this.legIndex,
    required this.mode,
    required this.arrivals,
  });

  final int legIndex;
  final RouteMode mode;
  final AsyncValue<RouteArrivals> arrivals;

  @override
  Widget build(BuildContext context) {
    final (label, loading) = arrivals.when(
      data: (value) => (arrivalChipLabel(mode, value.forLeg(legIndex)), false),
      error: (_, _) => ('도착정보 없음', false),
      loading: () => ('도착정보 확인 중', true),
    );

    return Container(
      key: ValueKey('arrival-$legIndex'),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: AppColors.outline),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (loading) ...[
            const SizedBox(
              width: 10,
              height: 10,
              child: CircularProgressIndicator(strokeWidth: 1.5),
            ),
            const SizedBox(width: 5),
          ],
          Text(
            label,
            style: AppTypography.caption.copyWith(
              fontSize: 11,
              color: AppColors.selected,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}

/// 왼쪽 세로선 + 내용. 선이 내용 높이만큼 늘어나야 해서 [IntrinsicHeight]를 쓴다.
class _RailRow extends StatelessWidget {
  const _RailRow({
    required this.color,
    required this.child,
    this.dashed = false,
  });

  final Color color;
  final Widget child;
  final bool dashed;

  @override
  Widget build(BuildContext context) {
    return IntrinsicHeight(
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          // 🔴 **자식을 두지 않는다.** `SizedBox(height: double.infinity)`를 자식으로 주면
          // [IntrinsicHeight]가 행 높이를 재려고 자식의 고유 높이를 묻는데 무한이 돌아와
          // 그대로 터진다. 자식이 없으면 부모가 준 제약(stretch로 확정된 행 높이)을
          // 그대로 채운다.
          SizedBox(
            width: _railWidth,
            child: CustomPaint(
              painter: _LinePainter(color: color, dashed: dashed),
            ),
          ),
          Expanded(child: child),
        ],
      ),
    );
  }
}

/// 노드 아이콘과 세로선이 **같은 축에 놓이도록** 둘이 나눠 쓰는 폭.
const _railWidth = 26.0;

/// 세로 실선/점선 하나. 도보는 점선, 탈것은 노선 색 실선이다.
class _LinePainter extends CustomPainter {
  const _LinePainter({required this.color, required this.dashed});

  final Color color;
  final bool dashed;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..strokeWidth = 4
      ..strokeCap = StrokeCap.round;

    final x = size.width / 2;
    if (!dashed) {
      canvas.drawLine(Offset(x, 0), Offset(x, size.height), paint);
      return;
    }

    const step = 7.0;
    for (var start = 0.0; start < size.height; start += step) {
      canvas.drawLine(
        Offset(x, start),
        Offset(x, (start + 3).clamp(0, size.height)),
        paint,
      );
    }
  }

  @override
  bool shouldRepaint(_LinePainter old) =>
      old.color != color || old.dashed != dashed;
}

/// 구간의 색 — 지하철은 노선 색, 버스는 등급 색, 도보·자가용은 회색.
///
/// ⚠️ **아이콘 줄(`_LegStrip`)은 이 색을 쓰지 않는다.** 거기는 도보/탈것만 가르는
/// 중립 색이다 — 이름으로 찾은 색이 틀릴 수 있어서(`3호선` vs `수도권 3호선` 같은 표기
/// 흔들림) **접힌 요약에는 안 쓰고 펼친 타임라인에만** 쓴다. 모르는 노선은 회색으로
/// 물러나므로 틀린 색이 붙지는 않는다(line_colors.dart).
///
/// 일반 다인 지도는 사람별 핀 색으로 "누구의 길인가"를 말한다.
/// 반면 본인 경로 집중 지도는 이 타임라인과 같은 [routeLegColor]를 쓰고,
/// 아래에 본인 핀 색을 엷은 후광으로 깔아 두 의미를 분리한다.
Color legColor(RouteLeg leg) => routeLegColor(leg);

/// 구간 아이콘. 아이콘 줄과 타임라인이 **같은 그림**을 쓴다.
IconData legIcon(RouteMode mode) => switch (mode) {
  RouteMode.walk => Icons.directions_walk,
  RouteMode.bus => Icons.directions_bus,
  RouteMode.subway => Icons.subway,
  RouteMode.car => Icons.directions_car,
  RouteMode.transit => Icons.directions_transit,
};
