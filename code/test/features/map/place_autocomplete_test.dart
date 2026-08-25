// 연관 장소 자동완성 로직(PlaceSuggestions) 유닛 테스트.
//
// 연필 팝업과 홈 '장소 추가' 칸이 이 하나를 함께 쓴다. 좌표는 목록에서 골랐을
// 때만 생기므로, "언제 요청하고 언제 안 하는지"가 두 화면의 공통 계약이다.
//
// 카카오 REST API는 가짜 http 클라이언트로 대체한다(실제 키·네트워크 불필요).

import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:miping/features/map/map_service.dart';
import 'package:miping/features/map/place_autocomplete.dart';

/// 키워드 검색은 [places], 주소 검색은 빈 결과를 주는 가짜 서비스.
/// [requestedQueries]에 실제로 나간 검색어가 쌓인다.
MapService _fakeService({
  List<Map<String, String>> places = const [],
  List<String>? requestedQueries,
  int statusCode = 200,
  String? errorMessage,
  Future<void>? hold,
}) {
  return MapService(
    restApiKey: 'test-key',
    client: MockClient((request) async {
      requestedQueries?.add(request.url.queryParameters['query'] ?? '');
      if (hold != null) await hold;

      if (statusCode != 200) {
        return http.Response(
          jsonEncode({'message': errorMessage}),
          statusCode,
          headers: {'content-type': 'application/json; charset=utf-8'},
        );
      }

      final isKeyword = request.url.path.contains('keyword');
      return http.Response(
        jsonEncode({'documents': isKeyword ? places : []}),
        200,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );
    }),
  );
}

Map<String, String> _place(String name) => {
  'place_name': name,
  'address_name': '$name 주소',
  'road_address_name': '$name 도로명',
  'x': '127.0',
  'y': '37.5',
};

void main() {
  PlaceSuggestions build(MapService service) {
    final suggestions = PlaceSuggestions(service);
    addTearDown(suggestions.dispose);
    return suggestions;
  }

  test('처음에는 아무것도 없는 상태다', () {
    final suggestions = build(_fakeService());

    expect(suggestions.isIdle, isTrue);
    expect(suggestions.results, isEmpty);
    expect(suggestions.hasSearched, isFalse);
    expect(suggestions.error, isNull);
  });

  test('두 글자 미만은 요청하지 않는다', () async {
    final queries = <String>[];
    final suggestions = build(_fakeService(requestedQueries: queries));

    await suggestions.searchNow('강');

    expect(queries, isEmpty);
    expect(suggestions.isIdle, isTrue);
  });

  test('두 글자 이상이면 검색해서 결과를 담는다', () async {
    final suggestions = build(
      _fakeService(places: [_place('강남역'), _place('강남대학교')]),
    );

    await suggestions.searchNow('강남');

    expect(suggestions.results.map((p) => p.name), ['강남역', '강남대학교']);
    expect(suggestions.hasSearched, isTrue);
    expect(suggestions.isSearching, isFalse);
    expect(suggestions.error, isNull);
  });

  test('결과가 없으면 검색은 끝났고 목록은 빈 상태다', () async {
    final suggestions = build(_fakeService());

    await suggestions.searchNow('없는장소');

    // 화면은 hasSearched로 "결과 없음" 안내를 띄운다.
    expect(suggestions.results, isEmpty);
    expect(suggestions.hasSearched, isTrue);
    expect(suggestions.isIdle, isFalse);
  });

  test('실패하면 오류 메시지를 담고 목록을 비운다', () async {
    final suggestions = build(
      _fakeService(statusCode: 401, errorMessage: '키가 잘못됐습니다.'),
    );

    await suggestions.searchNow('강남');

    expect(suggestions.error, '키가 잘못됐습니다.');
    expect(suggestions.results, isEmpty);
    expect(suggestions.isSearching, isFalse);
  });

  test('reset하면 목록·오류가 비고 처음 상태로 돌아간다', () async {
    final suggestions = build(_fakeService(places: [_place('강남역')]));
    await suggestions.searchNow('강남');
    expect(suggestions.results, isNotEmpty);

    suggestions.reset();

    expect(suggestions.isIdle, isTrue);
    expect(suggestions.results, isEmpty);
  });

  test('글자가 두 글자 미만으로 줄면 목록을 지운다', () async {
    final suggestions = build(_fakeService(places: [_place('강남역')]));
    await suggestions.searchNow('강남');

    suggestions.onQueryChanged('강');

    expect(suggestions.isIdle, isTrue);
  });

  test('낡은 응답은 버린다 — 늦게 온 앞선 검색이 새 결과를 덮지 않는다', () async {
    // 첫 요청을 붙잡아 두고, 그 사이 새 검색어로 다시 검색한다.
    final gate = Completer<void>();
    final slow = _fakeService(places: [_place('느린결과')], hold: gate.future);
    final suggestions = build(slow);

    final first = suggestions.search('강남');
    final second = suggestions.search('홍대'); // 새 검색어가 기준이 된다
    gate.complete();
    await Future.wait([first, second]);

    // 두 요청 모두 같은 가짜 응답을 주지만, 기준 검색어가 '홍대'라
    // '강남'의 응답은 버려지고 상태는 한 번만 반영된다.
    expect(suggestions.results.map((p) => p.name), ['느린결과']);
    expect(suggestions.isSearching, isFalse);
  });

  test('dispose 뒤에 응답이 와도 터지지 않는다', () async {
    final gate = Completer<void>();
    final suggestions = PlaceSuggestions(
      _fakeService(places: [_place('강남역')], hold: gate.future),
    );

    final pending = suggestions.search('강남');
    suggestions.dispose();
    gate.complete();

    // dispose된 ChangeNotifier에 notifyListeners를 부르면 예외가 난다.
    await expectLater(pending, completes);
  });
}
