import 'package:flutter/material.dart' show Color;

import '../../theme/app_colors.dart';
import '../../theme/line_colors.dart';
import 'route_models.dart';

/// 교통 구간의 실제 노선 색.
///
/// 집중 지도와 타임라인이 이 함수 하나를 공유해, 같은 3호선이 지도에서는
/// 주황인데 카드에서는 다른 색으로 보이는 어긋남을 막는다.
/// 노선을 확인할 수 없으면 임의로 추측하지 않고 회색으로 물러난다.
Color routeLegColor(RouteLeg leg) => switch (leg.mode) {
  RouteMode.walk || RouteMode.car => AppColors.unselected,
  RouteMode.bus => busLineColor(leg.lineType),
  RouteMode.subway || RouteMode.transit => subwayLineColor(leg.line),
};
