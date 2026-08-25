import 'package:flutter/material.dart';

import 'app_colors.dart';

/// 노선 색 — `9호선`은 갈색, `수인분당선`은 노랑. (docs/next-steps.md §5)
///
/// 🔴 **카카오가 색을 주지 않는다.** 응답에 오는 건 노선 **이름**(`2호선`·`5714`)과
/// 등급(`급행`·`간선`)뿐이라, 색은 우리가 표로 가지고 있어야 한다.
///
/// [AppColors]와 따로 둔 이유는 성격이 다르기 때문이다 — 저쪽은 앱의 색 토큰(배경·텍스트·
/// 브랜드)이고 여기는 **바깥 세상의 사실**(운영사가 정한 노선 색)이다. 브랜드 색을 바꿔도
/// 2호선은 초록이다.
///
/// ⚠️ **이름으로 찾는 것은 임시다.** 표기가 흔들린다(`3호선` vs `수도권 3호선`). 실시간
/// 도착정보를 붙이면 서울시 API가 `subwayId`(1001~1009·1075…)를 주므로, 그때 키를 ID로
/// 옮기는 편이 안전하다(docs/next-steps.md §5). 지금은 카카오 이름밖에 없다.

/// 노선 이름 → 색. **긴 이름이 먼저다** — `인천1호선`이 `1호선`보다 뒤에 있으면
/// `contains`가 먼저 걸려 인천 1호선이 서울 1호선 색으로 칠해진다.
///
/// ⚠️ **여기 값은 임시다.** 운영사 공식 색을 옮겨 적은 것이고, **팀에서 확정 팔레트를
/// 받으면 이 목록만 갈아끼운다**(2026-08-21 협의). 찾는 규칙·회색 폴백·테스트는 그대로
/// 두고 색 값만 바꾸면 되도록 표와 로직을 나눠 뒀다.
const _lineColors = <(String, Color)>[
  // 수도권 광역·경전철 (숫자 호선보다 먼저 — `인천1호선`·`용인에버라인`)
  ('인천1호선', Color(0xFF7CA8D5)),
  ('인천2호선', Color(0xFFF5A200)),
  ('신분당', Color(0xFFD4003B)),
  ('수인분당', Color(0xFFFABE00)),
  ('분당', Color(0xFFFABE00)), // 옛 표기(`분당선`)
  ('경의중앙', Color(0xFF77C4A3)),
  ('공항철도', Color(0xFF0090D2)),
  ('경춘', Color(0xFF0C8E72)),
  ('경강', Color(0xFF003DA5)),
  ('서해', Color(0xFF8FC31F)),
  ('우이신설', Color(0xFFB0CE18)),
  ('신림', Color(0xFF6789CA)),
  ('김포골드', Color(0xFFA17800)),
  ('의정부', Color(0xFFFDA600)),
  ('에버라인', Color(0xFF56AD2D)),
  ('GTX-A', Color(0xFF9A6292)),
  ('GTX', Color(0xFF9A6292)),
  // 서울 1~9호선
  ('1호선', Color(0xFF0052A4)),
  ('2호선', Color(0xFF00A84D)),
  ('3호선', Color(0xFFEF7C1C)),
  ('4호선', Color(0xFF00A5DE)),
  ('5호선', Color(0xFF996CAC)),
  ('6호선', Color(0xFFCD7C2F)),
  ('7호선', Color(0xFF747F00)),
  ('8호선', Color(0xFFE6186C)),
  ('9호선', Color(0xFFBB8336)),
];

/// 버스 등급(`vehicles[].type`) → 색. 서울시 버스 색 체계를 그대로 쓴다.
const _busColors = <String, Color>{
  '간선': Color(0xFF3D5BAB), // 파랑
  '지선': Color(0xFF5BB025), // 초록
  '마을': Color(0xFF5BB025), // 지선과 같은 초록
  '순환': Color(0xFFF9A800), // 노랑
  '광역': Color(0xFFC8102E), // 빨강
  '직행': Color(0xFFC8102E), // 광역버스와 같은 빨강
  '공항': Color(0xFF00A5DE),
};

/// 모르는 노선. **선을 회색으로라도 그린다** — 색이 없다고 구간을 빼면 경로가 끊긴다
/// (`RouteMode.transit` 폴백과 같은 규율).
const _unknownLine = AppColors.unselected;

/// 지하철·전철 노선 이름의 색. 못 찾으면 회색이다.
Color subwayLineColor(String? name) {
  if (name == null) return _unknownLine;

  // `9호선 급행`·`수도권 3호선`처럼 앞뒤에 말이 붙어 와도 걸리게 contains로 본다.
  final key = name.replaceAll(' ', '');
  for (final (pattern, color) in _lineColors) {
    if (key.contains(pattern)) return color;
  }
  return _unknownLine;
}

/// 버스 등급의 색. 등급을 모르면 회색이다.
Color busLineColor(String? type) => _busColors[type] ?? _unknownLine;
