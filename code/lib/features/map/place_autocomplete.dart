import 'dart:async';

import 'package:flutter/material.dart';

import '../../theme/app_colors.dart';
import '../../theme/app_spacing.dart';
import '../../theme/app_typography.dart';
import 'map_service.dart';

/// 주소를 치면 연관 장소를 띄우고, 고른 장소의 **좌표**를 얻는 자동완성.
///
/// 좌표는 검색 결과에서 고를 때만 생긴다. 그래서 참여자 출발 위치(연필 팝업)와
/// 홈 '장소 추가' 칸이 **같은 방식**을 쓴다 — 첫 결과를 자동으로 채택하면
/// "강남"을 쳤을 때 엉뚱한 곳이 잡힌다.
///
/// 검색 로직은 [PlaceSuggestions], 그림은 [PlaceSuggestionList]로 나뉜다.
/// 두 화면의 입력칸 모양이 달라 입력칸은 각자 그리고 이 두 개만 공유한다.
/// (전체화면 검색 `place_search_page.dart`는 UX가 달라 별개다.)

/// 연관 장소 검색의 상태와 로직. 위젯이 아니므로 그림은 쓰는 쪽이 그린다.
class PlaceSuggestions extends ChangeNotifier {
  PlaceSuggestions(this._service);

  /// 글자를 칠 때마다 요청하지 않도록 기다리는 시간.
  static const debounceDuration = Duration(milliseconds: 300);

  /// 이 글자 수부터 요청한다. 한 글자로는 결과가 너무 넓다.
  static const minQueryLength = 2;

  final MapService _service;

  Timer? _debounce;

  /// 마지막으로 보낸 검색어. 낡은 응답을 버리는 기준이다 — 느린 응답이 뒤늦게
  /// 도착해 새 검색어의 결과를 덮어쓰면 안 된다.
  String _lastQuery = '';

  bool _disposed = false;

  List<PlaceSearchResult> _results = const [];
  bool _isSearching = false;
  bool _hasSearched = false;
  String? _error;

  List<PlaceSearchResult> get results => _results;
  bool get isSearching => _isSearching;

  /// 한 번이라도 검색이 끝났는지. "결과 없음"을 언제 보여줄지 가른다.
  bool get hasSearched => _hasSearched;
  String? get error => _error;

  /// 아직 아무것도 검색하지 않은 상태.
  bool get isIdle =>
      !_isSearching && !_hasSearched && _results.isEmpty && _error == null;

  /// 글자가 바뀔 때마다 부른다. 두 글자 미만이면 요청하지 않고 목록을 지운다.
  void onQueryChanged(String value) {
    _debounce?.cancel();

    final query = value.trim();
    if (query.length < minQueryLength) {
      reset();
      return;
    }

    _debounce = Timer(debounceDuration, () => search(query));
  }

  /// 디바운스를 기다리지 않고 지금 검색한다(엔터).
  Future<void> searchNow(String value) {
    _debounce?.cancel();

    final query = value.trim();
    if (query.length < minQueryLength) {
      reset();
      return Future<void>.value();
    }
    return search(query);
  }

  Future<void> search(String query) async {
    _lastQuery = query;
    _isSearching = true;
    _error = null;
    _notify();

    try {
      final found = await _service.searchAll(query: query);
      if (_disposed || _lastQuery != query) return; // 낡은 응답은 버린다

      _results = found;
      _hasSearched = true;
    } on MapServiceException catch (failure) {
      if (_disposed || _lastQuery != query) return;
      _fail(failure.message);
    } catch (_) {
      if (_disposed || _lastQuery != query) return;
      _fail('장소를 검색하지 못했어요. 연결을 확인해주세요.');
    } finally {
      if (!_disposed && _lastQuery == query) {
        _isSearching = false;
        _notify();
      }
    }
  }

  void _fail(String message) {
    _error = message;
    _results = const [];
    _hasSearched = true;
  }

  /// 목록·오류를 비운다. 장소를 고른 뒤와 검색어가 짧아졌을 때 쓴다.
  void reset() {
    _debounce?.cancel();
    _lastQuery = '';
    _results = const [];
    _isSearching = false;
    _hasSearched = false;
    _error = null;
    _notify();
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _debounce?.cancel();
    super.dispose();
  }
}

/// 입력칸 아래에 붙는 연관 장소 영역. 로딩·오류·결과없음까지 함께 다룬다.
///
/// 보여줄 게 없으면 자리를 차지하지 않는다(위쪽 여백도 안 생긴다).
class PlaceSuggestionList extends StatelessWidget {
  const PlaceSuggestionList({
    super.key,
    required this.suggestions,
    required this.onSelected,
    this.maxHeight = 190,
    this.idle,
  });

  final PlaceSuggestions suggestions;
  final ValueChanged<PlaceSearchResult> onSelected;

  /// 목록이 팝업·카드를 밀어내지 않게 제한하는 높이.
  final double maxHeight;

  /// 아직 아무것도 검색하지 않은 동안 그 자리에 대신 보여줄 안내.
  final Widget? idle;

  @override
  Widget build(BuildContext context) {
    final child = _buildContent();
    if (child == null) return const SizedBox.shrink();

    return Padding(
      padding: const EdgeInsets.only(top: AppSpacing.sm),
      child: child,
    );
  }

  Widget? _buildContent() {
    // 결과가 있는데 진행바까지 띄우면 글자마다 깜빡인다 → 첫 검색에만 보여준다.
    if (suggestions.isSearching && suggestions.results.isEmpty) {
      return const ClipRRect(
        borderRadius: BorderRadius.all(Radius.circular(4)),
        child: LinearProgressIndicator(minHeight: 3),
      );
    }

    final error = suggestions.error;
    if (error != null) return _hint(error, isError: true);

    if (suggestions.results.isNotEmpty) return _buildList();

    if (suggestions.hasSearched) return _hint('검색 결과가 없어요. 다르게 입력해보세요.');

    return idle;
  }

  Widget _buildList() {
    return Container(
      constraints: BoxConstraints(maxHeight: maxHeight),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: AppColors.outline),
      ),
      clipBehavior: Clip.antiAlias,
      // ⚠️ 목록에 자기 Material을 준다. [ListTile]은 배경·잉크를 **가장 가까운
      // Material**에 그리는데, 이 목록이 배경색 있는 카드(홈의 EmptyLocationCard)
      // 안에 들어가면 그 카드가 잉크를 가려 assertion이 난다.
      // transparency라 그림은 그대로다.
      child: Material(
        type: MaterialType.transparency,
        child: ListView.separated(
          padding: EdgeInsets.zero,
          shrinkWrap: true,
          itemCount: suggestions.results.length,
          separatorBuilder: (_, _) =>
              const Divider(height: 1, color: AppColors.outline),
          itemBuilder: (context, index) {
            final place = suggestions.results[index];
            return _SuggestionTile(
              place: place,
              onTap: () => onSelected(place),
            );
          },
        ),
      ),
    );
  }

  static Widget _hint(String message, {bool isError = false}) => Text(
    message,
    style: AppTypography.caption.copyWith(
      color: isError ? AppColors.error : AppColors.unselected,
    ),
  );
}

/// 연관 장소 한 줄. 제목은 장소명, 아래는 주소 — 전체화면 검색과 같은 모양이다.
class _SuggestionTile extends StatelessWidget {
  const _SuggestionTile({required this.place, required this.onTap});

  final PlaceSearchResult place;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final address = place.roadAddress.isNotEmpty
        ? place.roadAddress
        : place.address;

    return ListTile(
      dense: true,
      visualDensity: const VisualDensity(vertical: -2),
      leading: const Icon(
        Icons.location_on_outlined,
        size: 18,
        color: AppColors.unselected,
      ),
      minLeadingWidth: 18,
      title: Text(
        place.name.isNotEmpty ? place.name : address,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: AppTypography.body.copyWith(color: AppColors.selected),
      ),
      subtitle: Text(
        address,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: AppTypography.caption.copyWith(color: AppColors.unselected),
      ),
      onTap: onTap,
    );
  }
}

/// 고른 장소를 카드·목록에 적을 이름. 검색 목록의 제목과 같은 문자열이라
/// 고른 것과 저장된 것이 어긋나 보이지 않는다.
String placeLabelOf(PlaceSearchResult place) {
  if (place.name.isNotEmpty) return place.name;
  return place.roadAddress.isNotEmpty ? place.roadAddress : place.address;
}
