// 테스트용 방·참여자 시드.
//
// 🔴 **예전에는 `RoomRepository.create()`/`join()`/`setMeeting()`이 이 역할을 겸했다.**
// 그 셋이 Cloud Function으로 옮겨가면서(functions/room_write.js) 클라이언트에는 방을
// 만드는 코드가 아예 없어졌다 — 규칙이 `where`의 필드를 못 봐서 '코드로 입장'을 위해
// 열어 둔 `limit == 1` 특례가 임의 필드 쿼리를 통과시켰기 때문이다.
//
// 그래서 **테스트가 직접 문서를 심는다.** 여기서 만드는 모양은 서버가 쓰는 것과 같아야
// 한다(functions/room_write.js의 `createRoomCore`·`joinRoomByCodeCore`·`setMeetingCore`)
// — 갈리면 테스트는 초록인데 실제 데이터는 다른 모양이 된다.
//
// ⚠️ 죽은 필드 `ready`는 넣지 않는다. 서버도 안 쓴다(옛 문서에만 남아 있다).

import 'package:cloud_firestore/cloud_firestore.dart';

import 'package:miping/features/room/room_models.dart';
import 'package:miping/features/room/room_repository.dart';

/// 방 하나와 방장 참여자 문서를 심는다. 초대코드 예약 문서도 함께 만든다.
///
/// 돌려주는 [Room]에는 방장만 담긴다 — 참여자를 더 넣으려면 [seedJoin].
Future<Room> seedRoom(
  FirebaseFirestore db, {
  String name = '캡스톤',
  String hostUid = 'kakao_host',
  String hostNickname = '방장',
  String inviteCode = 'ABC234',
  int maxParticipants = RoomRepository.maxParticipants,
}) async {
  final roomRef = db.collection('rooms').doc();
  final roomName = name.trim();

  await roomRef.set({
    'name': roomName,
    'hostUid': hostUid,
    'inviteCode': inviteCode,
    'status': 'WAITING',
    'maxParticipants': maxParticipants,
    'memberUids': [hostUid],
    'createdAt': FieldValue.serverTimestamp(),
  });
  await db.collection('roomInviteCodes').doc(inviteCode).set({
    'roomId': roomRef.id,
    'createdAt': FieldValue.serverTimestamp(),
  });
  await _participant(db, roomRef.id, hostUid).set(_newParticipant(hostNickname));

  return Room(
    id: roomRef.id,
    code: inviteCode,
    name: roomName,
    memberUids: [hostUid],
    members: [RoomMember(uid: hostUid, name: hostNickname.trim(), checked: false)],
  );
}

/// 참여자 한 명을 방에 넣는다. `memberUids`도 함께 갱신한다 —
/// 둘이 어긋나면 규칙도 서버도 그 사람을 방 멤버로 보지 않는다([Room.memberUids]).
Future<void> seedJoin(
  FirebaseFirestore db, {
  required String roomId,
  required String uid,
  String nickname = '참여자',
}) async {
  await db.collection('rooms').doc(roomId).update({
    'memberUids': FieldValue.arrayUnion([uid]),
  });
  await _participant(db, roomId, uid).set(_newParticipant(nickname));
}

/// 현재 약속을 심고 참여자 전원을 미참석으로 되돌린다(서버와 같은 동작).
Future<void> seedMeeting(
  FirebaseFirestore db, {
  required String roomId,
  String name = '금요일 저녁',
  DateTime? startsAt,
  String meetingId = 'meeting-1',
}) async {
  final roomRef = db.collection('rooms').doc(roomId);
  await roomRef.update({
    'meetingName': name.trim(),
    'meetingAt': Timestamp.fromDate(
      startsAt ?? DateTime.now().add(const Duration(days: 1)),
    ),
    'meetingUpdatedAt': FieldValue.serverTimestamp(),
    // 약속마다 서버가 새로 발급하는 식별자. 결과가 어느 약속의 것인지 가른다
    // (midpoint_basis.dart의 `isMidpointForCurrentMeeting`).
    'meetingId': meetingId,
    'status': 'WAITING',
  });

  final participants = await roomRef.collection('participants').get();
  for (final participant in participants.docs) {
    await participant.reference.update({'checked': false});
  }
}

/// 참석을 켠다. 위치가 없으면 계산 대상이 안 되므로 좌표도 함께 넣는다.
Future<void> seedChecked(
  FirebaseFirestore db, {
  required String roomId,
  required String uid,
  double lat = 37.4979,
  double lng = 127.0276,
  String address = '강남역',
}) async {
  await _participant(db, roomId, uid).update({
    'startAddress': address,
    'startLat': lat,
    'startLng': lng,
    'checked': true,
  });
}

DocumentReference<Map<String, dynamic>> _participant(
  FirebaseFirestore db,
  String roomId,
  String uid,
) => db.collection('rooms').doc(roomId).collection('participants').doc(uid);

Map<String, dynamic> _newParticipant(String nickname) => {
  'nickname': nickname.trim(),
  'startAddress': null,
  'startLat': null,
  'startLng': null,
  'transportMode': 'publicTransit',
  // 방에 들어오는 것과 현재 약속 참석은 다른 선택이다 → false로 시작한다.
  'checked': false,
  'joinedAt': FieldValue.serverTimestamp(),
};
