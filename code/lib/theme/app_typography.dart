import 'package:flutter/material.dart';

import 'app_colors.dart';

/// 미핑 텍스트 스타일 토큰.
///
/// 화면마다 `TextStyle(...)`을 새로 쓰지 말고 여기서 가져다 쓴다.
/// (지금은 커스텀 폰트가 없어 기본 폰트 + 굵기로 구성. 폰트 확정되면 여기서 반영.)
class AppTypography {
  AppTypography._();

  // 앱 이름 / 큰 제목 (예: "미핑")
  static const display = TextStyle(
    fontSize: 30,
    fontWeight: FontWeight.w800,
    color: AppColors.textStrong,
    letterSpacing: -0.5,
  );

  // 화면 제목
  static const title = TextStyle(
    fontSize: 20,
    fontWeight: FontWeight.w700,
    color: AppColors.textStrong,
  );

  // 본문
  static const body = TextStyle(
    fontSize: 15,
    fontWeight: FontWeight.w400,
    color: AppColors.textStrong,
  );

  // 보조 / 설명 (예: 태그라인)
  static const caption = TextStyle(
    fontSize: 14,
    fontWeight: FontWeight.w400,
    color: AppColors.textMuted,
  );

  // 버튼 라벨 (색은 버튼의 foregroundColor로 지정)
  static const button = TextStyle(
    fontSize: 16,
    fontWeight: FontWeight.w700,
  );
}
