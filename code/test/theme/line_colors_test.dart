// 노선 색 표 유닛 테스트.
//
// 🔴 여기서 못 박는 것은 **긴 이름이 먼저 걸리는가**다. `인천1호선`이 `1호선`보다 뒤에
// 있으면 contains가 먼저 걸려 인천 1호선이 서울 1호선 색으로 칠해지는데, 색만 다른 버그는
// 화면을 봐도 잘 모른다.
//
// 색 값 자체는 운영사가 정한 사실이라 테스트로 고정하지 않는다 — 표기 흔들림에 견디는지만 본다.

import 'package:flutter_test/flutter_test.dart';

import 'package:miping/theme/line_colors.dart';

void main() {
  group('subwayLineColor', () {
    test('1~9호선은 서로 다른 색이다', () {
      final colors = {
        for (var line = 1; line <= 9; line++) subwayLineColor('$line호선'),
      };
      expect(colors, hasLength(9));
    });

    test('🔴 인천 1·2호선이 서울 1·2호선 색을 훔치지 않는다', () {
      expect(
        subwayLineColor('인천1호선'),
        isNot(subwayLineColor('1호선')),
      );
      expect(
        subwayLineColor('인천2호선'),
        isNot(subwayLineColor('2호선')),
      );
    });

    test('앞뒤에 말이 붙어도 같은 색이다 (표기가 흔들린다)', () {
      // `3호선` vs `수도권 3호선` — 공급자마다 다르게 적는다(docs/next-steps.md §5).
      expect(subwayLineColor('수도권 3호선'), subwayLineColor('3호선'));
      expect(subwayLineColor('9호선 급행'), subwayLineColor('9호선'));
    });

    test('수인분당·경의중앙 같은 광역 노선도 색이 있다', () {
      final grey = subwayLineColor('없는노선');
      for (final line in ['수인분당선', '경의중앙선', '신분당선', '공항철도', '경춘선', 'GTX-A']) {
        expect(subwayLineColor(line), isNot(grey), reason: line);
      }
    });

    test('옛 표기(분당선)도 수인분당선과 같은 색이다', () {
      expect(subwayLineColor('분당선'), subwayLineColor('수인분당선'));
    });

    test('모르는 노선·null은 회색이다 (선을 아예 안 그리지는 않는다)', () {
      expect(subwayLineColor(null), subwayLineColor('처음보는선'));
    });
  });

  group('busLineColor', () {
    test('간선·지선·광역이 서로 다른 색이다', () {
      expect(busLineColor('간선'), isNot(busLineColor('지선')));
      expect(busLineColor('간선'), isNot(busLineColor('광역')));
    });

    test('마을버스는 지선과 같은 초록이다', () {
      expect(busLineColor('마을'), busLineColor('지선'));
    });

    test('등급을 모르면 회색이다', () {
      expect(busLineColor(null), busLineColor('처음보는등급'));
    });
  });
}
