import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';

import 'app_colors.dart';

/// 앱 전역 테마. `main.dart`의 `MaterialApp`에 연결한다.
///
/// 색은 [AppColors], 텍스트 스타일은 `app_typography.dart`의 `AppTypography`를 기준으로 쓴다.
final ThemeData appTheme = ThemeData(
  useMaterial3: true,
  // 모든 Scaffold의 기본 배경색 → 화면마다 backgroundColor를 지정할 필요가 없다.
  scaffoldBackgroundColor: AppColors.background,
  colorScheme: ColorScheme.fromSeed(
    seedColor: AppColors.brandLine,
    surface: AppColors.background,
  ),
);

/// Flutter는 기본적으로 터치/스타일러스만 드래그로 스크롤을 허용한다.
/// 웹·데스크톱에서 마우스로도 리스트/바텀시트를 끌 수 있게 마우스를 추가한다.
class AppScrollBehavior extends MaterialScrollBehavior {
  @override
  Set<PointerDeviceKind> get dragDevices => {
    ...super.dragDevices,
    PointerDeviceKind.mouse,
  };
}
