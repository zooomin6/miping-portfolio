import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:kakao_map_sdk/kakao_map_sdk.dart' show LatLng;

import '../../theme/app_colors.dart';
import '../../theme/app_spacing.dart';
import '../../theme/app_typography.dart';
import '../map/map_page.dart';
import '../map/map_service.dart';
import 'arrival_repository.dart';
import 'route_models.dart';
import 'route_polylines.dart';
import 'route_timeline.dart';

/// 본인의 출발지에서 선택한 중간지점까지만 보는 경로 집중 화면.
///
/// 이 페이지는 `Room`이나 전체 `RouteOverlay`를 받지 않는다. 호출할 때 고른
/// 본인 핀 하나·도착지 하나·본인 경로 하나만 받아, 다른 참여자의 위치가
/// 이 지도에 넘어올 자리를 없앤다.
class RouteFocusPage extends ConsumerStatefulWidget {
  const RouteFocusPage({
    super.key,
    required this.origin,
    required this.originPaletteSlot,
    required this.destination,
    required this.destinationRank,
    required this.route,
  });

  final PlaceSearchResult origin;
  final int originPaletteSlot;
  final PlaceSearchResult destination;

  /// 0부터. 중간지점 핀의 순위 배지에 쓴다.
  final int destinationRank;
  final MemberRoute route;

  @override
  ConsumerState<RouteFocusPage> createState() => _RouteFocusPageState();
}

class _RouteFocusPageState extends ConsumerState<RouteFocusPage> {
  static const _collapsedExtent = 0.21;
  static const _summaryExtent = 0.52;
  static const _detailExtent = 0.88;

  late final SelectedPlacesController _places;
  final DraggableScrollableController _sheetController =
      DraggableScrollableController();

  double _sheetExtent = _collapsedExtent;
  bool _showTimeline = false;

  @override
  void initState() {
    super.initState();
    _places = SelectedPlacesController(maxCount: 1)
      ..replaceAll([widget.origin], paletteSlots: [widget.originPaletteSlot]);
  }

  @override
  void dispose() {
    _sheetController.dispose();
    _places.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final destinationPoint = RoutePoint(
      lat: widget.destination.latitude,
      lng: widget.destination.longitude,
    );
    final routes = routePolylines(
      [widget.route],
      paletteSlots: {widget.route.uid: widget.originPaletteSlot},
      originByUid: {
        widget.route.uid: RoutePoint(
          lat: widget.origin.latitude,
          lng: widget.origin.longitude,
        ),
      },
      destination: destinationPoint,
      useTransitLineColors: true,
    );

    return Scaffold(
      backgroundColor: AppColors.background,
      body: Stack(
        children: [
          Positioned.fill(
            child: MapView(
              initialPosition: LatLng(
                widget.origin.latitude,
                widget.origin.longitude,
              ),
              initialZoomLevel: 15,
              placesController: _places,
              midpoint: widget.destination,
              midpointRank: widget.destinationRank,
              // 경로 화면에서는 음식점 밀도 원이 필요 없다.
              midpointRadiusM: null,
              routes: routes,
              showSelectedChips: false,
              obscuredBottom: () =>
                  MediaQuery.sizeOf(context).height * _sheetExtent,
            ),
          ),
          SafeArea(
            child: Align(
              alignment: Alignment.topRight,
              child: Padding(
                padding: const EdgeInsets.all(AppSpacing.md),
                child: Material(
                  color: AppColors.surface,
                  shape: const CircleBorder(),
                  elevation: 2,
                  child: IconButton(
                    key: const Key('routeFocusClose'),
                    tooltip: '경로 화면 닫기',
                    onPressed: () => Navigator.of(context).pop(),
                    icon: const Icon(Icons.close),
                  ),
                ),
              ),
            ),
          ),
          NotificationListener<DraggableScrollableNotification>(
            onNotification: _onSheetDragged,
            child: DraggableScrollableSheet(
              controller: _sheetController,
              initialChildSize: _collapsedExtent,
              minChildSize: _collapsedExtent,
              maxChildSize: _detailExtent,
              snap: true,
              snapSizes: const [
                _collapsedExtent,
                _summaryExtent,
                _detailExtent,
              ],
              builder: (context, scrollController) {
                return Material(
                  color: AppColors.surface,
                  elevation: 8,
                  borderRadius: const BorderRadius.vertical(
                    top: Radius.circular(24),
                  ),
                  clipBehavior: Clip.antiAlias,
                  child: ListView(
                    controller: scrollController,
                    padding: const EdgeInsets.fromLTRB(
                      AppSpacing.md,
                      AppSpacing.sm,
                      AppSpacing.md,
                      AppSpacing.lg,
                    ),
                    children: [
                      Center(
                        child: Container(
                          width: 38,
                          height: 4,
                          decoration: BoxDecoration(
                            color: AppColors.outline,
                            borderRadius: BorderRadius.circular(2),
                          ),
                        ),
                      ),
                      const SizedBox(height: AppSpacing.sm),
                      InkWell(
                        key: const Key('routeFocusSummary'),
                        onTap: _expandSummary,
                        borderRadius: BorderRadius.circular(12),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 4),
                          child: _RouteFocusSummary(route: widget.route),
                        ),
                      ),
                      if (_showTimeline) ...[
                        const Divider(
                          height: AppSpacing.lg,
                          color: AppColors.outline,
                        ),
                        RouteTimeline(
                          name: '나',
                          destinationName: widget.destination.name,
                          route: widget.route,
                          arrivals: ref.watch(
                            routeArrivalsProvider(widget.route),
                          ),
                        ),
                      ],
                    ],
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }

  bool _onSheetDragged(DraggableScrollableNotification notification) {
    _sheetExtent = notification.extent;
    final showTimeline = notification.extent >= _summaryExtent - 0.02;
    if (showTimeline != _showTimeline && mounted) {
      setState(() => _showTimeline = showTimeline);
    }
    return false;
  }

  Future<void> _expandSummary() async {
    if (!_showTimeline) setState(() => _showTimeline = true);
    await _sheetController.animateTo(
      _summaryExtent,
      duration: const Duration(milliseconds: 280),
      curve: Curves.easeOutCubic,
    );
  }
}

class _RouteFocusSummary extends StatelessWidget {
  const _RouteFocusSummary({required this.route});

  final MemberRoute route;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '내 가는 길',
          style: AppTypography.title.copyWith(
            color: AppColors.textStrong,
            fontWeight: FontWeight.w700,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          _summaryText(route),
          style: AppTypography.caption.copyWith(color: AppColors.textMuted),
        ),
        const SizedBox(height: AppSpacing.sm),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            children: [
              for (final (index, leg) in route.legs.indexed) ...[
                if (index > 0)
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 7),
                    child: Row(
                      children: List.generate(
                        3,
                        (_) => Container(
                          width: 3,
                          height: 3,
                          margin: const EdgeInsets.symmetric(horizontal: 2),
                          decoration: const BoxDecoration(
                            color: AppColors.outline,
                            shape: BoxShape.circle,
                          ),
                        ),
                      ),
                    ),
                  ),
                Icon(
                  _iconOf(leg.mode),
                  size: 19,
                  color: leg.mode == RouteMode.walk
                      ? AppColors.textMuted
                      : AppColors.selected,
                ),
                const SizedBox(width: 3),
                Text(
                  _minutes(leg.durationSec),
                  style: AppTypography.caption.copyWith(
                    color: AppColors.textStrong,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }

  static String _summaryText(MemberRoute route) {
    final parts = <String>[_duration(route.durationSec)];
    final transfers = route.transfers;
    if (transfers != null) parts.add('환승 $transfers회');
    final fare = route.fareValue;
    if (fare != null && fare > 0) parts.add('${fare.toStringAsFixed(0)}원');
    return parts.join(' · ');
  }

  static String _duration(int seconds) {
    final minutes = (seconds / 60).ceil();
    if (minutes < 60) return '$minutes분';
    final hours = minutes ~/ 60;
    final rest = minutes % 60;
    return rest == 0 ? '$hours시간' : '$hours시간 $rest분';
  }

  static String _minutes(int seconds) => '${(seconds / 60).ceil()}분';

  static IconData _iconOf(RouteMode mode) {
    if (mode == RouteMode.walk) return Icons.directions_walk;
    if (mode == RouteMode.subway) return Icons.train;
    if (mode == RouteMode.bus) return Icons.directions_bus;
    if (mode == RouteMode.car) return Icons.directions_car;
    return Icons.directions_transit;
  }
}
