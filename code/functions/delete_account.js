/**
 * 계정 탈퇴 — **방에서 빠지고, 내가 남긴 개인정보를 지우고, 마지막에 계정을 지운다.**
 *
 * 🔴 **왜 필요한가.** 공개된 개인정보처리방침이 *"앱 내 설정에서 로그아웃 및 계정 연결
 * 해제(탈퇴)를 할 수 있습니다"* 라고 이미 안내하는데 앱에는 로그아웃뿐이었다. Play도
 * 계정을 만드는 앱에 삭제 경로를 요구한다.
 *
 * ⚠️ 이 파일은 **firebase를 임포트하지 않는다** — `db`와 계정 삭제 함수를 인자로 받아
 * 가짜 Firestore로 통째로 테스트된다(leave_room.js·room_write.js와 같은 구조).
 * 배선은 delete_account_callable.js.
 *
 * ## 지우는 것과 안 지우는 것
 *
 * | 대상 | 어떻게 | 왜 |
 * |------|--------|-----|
 * | 내가 든 방의 참여자·추천 문서 | `leaveRoomCore` 재사용 | 나가기와 같은 정리다 |
 * | 마지막 한 명이면 방 전체 | 위와 같음(재귀 삭제 + 초대코드 반납) | |
 * | 남은 사람이 있는 방의 `midpoint/current` | **basis에 내 uid가 있으면 삭제** | 거기에 내 uid와 **출발 좌표**가 그대로 있다 |
 * | 그 방의 오늘 계산 횟수 | 한 번 돌려준다 | 결과를 지웠으니 남은 사람이 다시 찾을 수 있어야 한다 |
 * | Firebase 계정 | **맨 마지막에** | 먼저 지우면 위 정리를 할 권한이 사라진다 |
 *
 * 🔴 **이미 나간 방은 찾을 수 없다.** 접근 권한 기준이 `memberUids` 하나뿐이라(docs/erd.md)
 * 거기서 빠진 방은 역방향 검색이 안 된다. 그 방의 `midpoint/current.basis`에 내 좌표가
 * 남아 있을 수 있다 — **이 함수가 못 지우는 잔여**이고, 없애려면 나가기 시점에 결과를
 * 무효화하거나 사용자별 방 이력을 따로 두어야 한다(별 과제).
 */
import { leaveRoomCore } from './leave_room.js';

/** 거부된 이유. `code`는 callable 오류 코드와 같은 문자열이다. */
export class DeleteAccountError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DeleteAccountError';
    this.code = code;
  }
}

/**
 * 계정을 지운다.
 *
 * 🔴 **멱등하다.** 중간에 실패해도 다시 부르면 남은 것부터 이어서 한다 — 방에서 이미
 * 빠졌으면 `leaveRoomCore`가 조용히 넘어가고, 지운 문서를 또 지워도 오류가 아니다.
 * 그래서 앱이 실패했을 때 다시 눌러도 안전하다.
 *
 * @param deps `db` · `deleteAuthUser(uid)` · `today()` (KST 날짜 키)
 * @returns {Promise<{rooms: number, resultsCleared: number}>} 정리한 방 수와
 *   지운 계산 결과 수. 화면이 *"N개의 모임에서 나왔어요"* 를 적는 데 쓴다.
 * @throws {DeleteAccountError}
 */
export async function deleteAccountCore({ callerUid }, { db, deleteAuthUser, today }) {
  if (!callerUid) {
    throw new DeleteAccountError('unauthenticated', '로그인이 필요합니다.');
  }

  // 내가 멤버인 방 전부. 규칙과 같은 기준이라 앱이 보던 목록과 일치한다.
  const rooms = await db
    .collection('rooms')
    .where('memberUids', 'array-contains', callerUid)
    .get();

  let resultsCleared = 0;

  for (const room of rooms.docs) {
    // 🔴 **나가기보다 먼저 지운다.** 나가면서 마지막 한 명이면 방이 통째로 사라지는데,
    // 그 뒤에 `midpoint/current`를 찾으면 이미 없다. 순서가 반대면 조용히 건너뛴다.
    if (await clearMidpointIfMine(db, room.id, callerUid, today)) {
      resultsCleared += 1;
    }
    await leaveRoomCore({ roomId: room.id, callerUid }, { db });
  }

  // 🔴 **정리가 다 끝난 뒤에 계정을 지운다.** 먼저 지우면 이 함수는 계속 돌지만,
  // 실패해서 다시 부를 때 `request.auth`가 없어 아무것도 못 한다.
  await deleteAuthUser(callerUid);

  return { rooms: rooms.size, resultsCleared };
}

/**
 * 계산 결과에 내 uid가 들어 있으면 그 결과를 통째로 지운다.
 *
 * 🔴 **`basis`에 uid와 출발 좌표가 그대로 들어 있다.** 후보의 `travelTimes[].uid`에도
 * 남는다. 필드만 골라 지우면 `basisSignature` 비교가 어긋나고 후보 안의 uid는 그대로라
 * 반쪽 정리가 된다 → 문서를 지우고 남은 사람이 다시 찾게 한다.
 *
 * 함께 되돌리는 것:
 * - `votes/*` — 표는 사라진 후보의 순번을 가리킨다
 * - `status` → `WAITING` — 후보가 없는데 추천이 열려 있으면 안 된다(규칙의 `isVotingOpen`)
 * - 오늘 계산 횟수 한 번 — 결과를 지웠으니 남은 사람이 다시 찾을 수 있어야 한다
 *
 * @returns {Promise<boolean>} 실제로 지웠으면 true.
 */
async function clearMidpointIfMine(db, roomId, callerUid, today) {
  const roomRef = db.collection('rooms').doc(roomId);
  const midpointRef = roomRef.collection('midpoint').doc('current');

  const snapshot = await midpointRef.get();
  if (!snapshot.exists) return false;

  const basis = snapshot.data()?.basis ?? [];
  if (!basis.some((entry) => entry?.uid === callerUid)) return false;

  const votes = await roomRef.collection('votes').get();
  const usageRef = roomRef.collection('usage').doc(today());
  const usage = await usageRef.get();
  const used = usage.exists ? (usage.data()?.midpointCount ?? 0) : 0;

  const batch = db.batch();
  batch.delete(midpointRef);
  for (const vote of votes.docs) batch.delete(vote.ref);
  batch.update(roomRef, { status: 'WAITING' });
  if (used > 0) {
    batch.set(usageRef, { midpointCount: used - 1 }, { merge: true });
  }
  await batch.commit();

  return true;
}
