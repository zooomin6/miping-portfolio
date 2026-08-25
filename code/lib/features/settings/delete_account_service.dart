import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../auth/kakao_auth.dart' show functionsRegion;
import '../room/midpoint_models.dart' show asCallableMap;

/// 탈퇴 결과. 화면이 *"N개의 모임에서 나왔어요"* 를 적는 데 쓴다.
class DeleteAccountResult {
  const DeleteAccountResult({required this.rooms, required this.resultsCleared});

  /// 정리한 방 수.
  final int rooms;

  /// 내 좌표가 들어 있어 지운 중간지점 결과 수.
  final int resultsCleared;
}

/// 계정 탈퇴 창구. **정리는 서버가 한다**(`deleteAccount` 함수).
///
/// 🔴 클라이언트가 할 수 없는 일이다. 방을 나가면서 남의 문서까지 정리해야 하고
/// (`memberUids`에서 빠지는 순간 그 방을 읽지도 지우지도 못한다), Firebase 계정 삭제는
/// admin 권한이 필요하다. 자세한 이유는
/// [functions/delete_account.js](../../../functions/delete_account.js) 머리말.
///
/// ⚠️ **카카오 연결 해제는 이 함수가 하지 않는다.** 카카오 토큰은 기기에 있고 서버는 갖고
/// 있지 않다 — 이게 성공한 **뒤에** 앱이 `unlinkKakao()`를 부른다. 순서가 반대면 서버를
/// 부를 Firebase 신원이 먼저 사라진다.
class DeleteAccountService {
  DeleteAccountService(this._functions);

  /// ⚠️ 리전을 안 맞추면 "함수를 찾을 수 없다"로만 실패한다 → [functionsRegion] 재사용.
  factory DeleteAccountService.forRegion() =>
      DeleteAccountService(FirebaseFunctions.instanceFor(region: functionsRegion));

  final FirebaseFunctions _functions;

  /// 서버에 남은 내 데이터를 지우고 Firebase 계정을 삭제한다.
  ///
  /// **멱등하다** — 중간에 실패해서 다시 눌러도 남은 것부터 이어서 한다.
  Future<DeleteAccountResult> deleteAccount() async {
    final response = await _functions
        .httpsCallable('deleteAccount')
        .call<Object?>(<String, Object?>{});
    final data = asCallableMap(response.data);

    return DeleteAccountResult(
      rooms: (data['rooms'] as num?)?.toInt() ?? 0,
      resultsCleared: (data['resultsCleared'] as num?)?.toInt() ?? 0,
    );
  }
}

final deleteAccountServiceProvider = Provider<DeleteAccountService>(
  (ref) => DeleteAccountService.forRegion(),
);
