/// 미핑 여백(간격) 토큰. 4의 배수 스케일로 통일한다.
///
/// `SizedBox(height: AppSpacing.md)`, `EdgeInsets.all(AppSpacing.lg)`처럼 쓴다.
class AppSpacing {
  AppSpacing._();

  static const double xs = 4;
  static const double sm = 8;
  static const double md = 16;
  static const double lg = 24;
  static const double xl = 32;
}
