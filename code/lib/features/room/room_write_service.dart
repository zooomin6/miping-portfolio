import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../auth/kakao_auth.dart' show functionsRegion;
import 'midpoint_models.dart' show asCallableMap;
import 'room_models.dart';

/// '코드로 입장' 결과. 화면은 이걸로 안내 문구를 가른다.
enum JoinResult {
  success, // 입장 성공
  roomNotFound, // 그 코드의 방이 없음
  alreadyJoined, // 이미 그 방의 참여자임(같은 계정)
  roomFull, // 정원(maxParticipants)이 찼음
}

/// 방 만들기·입장·약속 정하기 창구. **전부 Cloud Function이 한다.**
///
/// 🔴 **왜 클라이언트가 직접 쓰지 않는가.** 보안 규칙은 `where`의 *필드*를 볼 수 없다.
/// '코드로 입장'이 `where('inviteCode', ...)`를 써야 해서 `allow list`에 `limit == 1`
/// 특례를 열어 뒀는데, 그 특례로 **임의 필드 쿼리가 전부 통과**했다 —
/// `where('name', isEqualTo: '캡스톤').limit(1)`로 남의 방을 하나씩 훑을 수 있었고,
/// 그 문서에는 `inviteCode`가 들어 있다. 게다가 규칙의 `isJoining()`은 **초대코드를
/// 검사하지 않아서** roomId만 알면 코드 없이 가입됐다.
///
/// 판단이 서버로 오면서 클라이언트의 방 조회·생성·수정 권한이 전부 닫혔다.
/// 정책은 [functions/room_write.js](../../../functions/room_write.js), 근거는
/// docs/firebase-handoff.md §3.
///
/// 읽기는 여전히 [RoomRepository]가 Firestore를 직접 구독한다 — 실시간 반영이 필요하고,
/// 내가 멤버인 방은 규칙이 열어 준다.
class RoomWriteService {
  RoomWriteService(this._functions);

  /// ⚠️ 리전을 안 맞추면 "함수를 찾을 수 없다"로만 실패한다 → [functionsRegion] 재사용.
  factory RoomWriteService.forRegion() =>
      RoomWriteService(FirebaseFunctions.instanceFor(region: functionsRegion));

  final FirebaseFunctions _functions;

  /// 방을 만들고 만든 사람을 방장 참여자로 넣는다.
  ///
  /// 초대코드는 **서버가 만든다** — 앱의 `Random()`은 예측 가능하고, 코드 중복 검사도
  /// 서버의 예약 문서(`roomInviteCodes`)에서만 할 수 있다.
  ///
  /// 돌려주는 [Room]에는 참여자가 담기지 않는다. 방에 들어가면 실시간 구독이 채운다
  /// (호출부가 쓰는 것은 `id`·`code`·`name`뿐이다 — room_list_tab.dart).
  Future<Room> create({required String name, required String hostNickname}) async {
    final response = await _functions.httpsCallable('createRoom').call<Object?>({
      'name': name,
      'hostNickname': hostNickname,
    });
    final data = asCallableMap(response.data);

    return Room(
      id: data['roomId'] as String,
      code: data['inviteCode'] as String,
      name: name.trim(),
    );
  }

  /// 초대코드로 방에 들어간다. 성공하면 들어간 방의 ID를 함께 돌려준다.
  ///
  /// **이미 들어가 있으면 성공으로 본다**([JoinResult.alreadyJoined]) — 원하는 상태가
  /// 이미 됐고, 버튼을 두 번 눌러도 안전해야 한다.
  Future<(JoinResult, String?)> joinByCode({
    required String inviteCode,
    required String nickname,
  }) async {
    final response = await _functions
        .httpsCallable('joinRoomByCode')
        .call<Object?>({'inviteCode': inviteCode, 'nickname': nickname});
    final data = asCallableMap(response.data);

    return (joinResultOf(data['result']), data['roomId'] as String?);
  }

  /// 현재 약속을 정하고 모든 참여자를 미참석 상태로 되돌린다.
  ///
  /// 🔴 초기화가 **서버에서** 일어나야 한다. 참여자 문서를 본인만 고치도록 규칙을 좁히면
  /// 이 쓰기가 실패하고, 반대로 "멤버는 남의 checked를 false로 쓸 수 있다"를 열어 두면
  /// **아무 멤버나 남을 임의로 불참 처리**할 수 있다.
  Future<void> setMeeting({
    required String roomId,
    required String name,
    required DateTime startsAt,
  }) async {
    await _functions.httpsCallable('setMeeting').call<Object?>({
      'roomId': roomId,
      'name': name,
      // 시각은 밀리초로 넘긴다 — 서버가 Timestamp로 바꾸고 미래인지도 서버 시각으로 본다.
      'startsAtMillis': startsAt.millisecondsSinceEpoch,
    });
  }
}

/// 서버가 준 문자열 → [JoinResult].
///
/// 서버는 넷 중 하나만 보낸다(functions/room_write.js). 모르는 값이 오면
/// [JoinResult.roomNotFound]로 본다 — 안내 문구가 하나는 나와야 하고, "없는 방"이
/// 사용자를 잘못된 방에 넣지 않는 쪽으로 안전하다.
JoinResult joinResultOf(Object? value) => switch (value) {
  'success' => JoinResult.success,
  'alreadyJoined' => JoinResult.alreadyJoined,
  'roomFull' => JoinResult.roomFull,
  _ => JoinResult.roomNotFound,
};

final roomWriteServiceProvider = Provider<RoomWriteService>(
  (ref) => RoomWriteService.forRegion(),
);
