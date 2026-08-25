/**
 * 방 쓰기 정책 — **만들기 · 코드로 입장 · 약속 정하기**를 서버로 옮긴 것.
 * (설계 근거: docs/firebase-handoff.md §3)
 *
 * 🔴 **왜 옮기나.** 보안 규칙은 `where`의 *필드*를 볼 수 없다. '코드로 입장'이
 * `where('inviteCode', ...)`로 방을 찾아야 해서 `allow list`에 `limit == 1` 특례를 열어
 * 뒀는데, 규칙이 필드를 못 보므로 **임의 필드 쿼리가 전부 통과한다** —
 * `where('name', isEqualTo: '캡스톤').limit(1)`로 남의 방 문서를 하나씩 훑을 수 있고,
 * 그 문서에는 `inviteCode`가 들어 있다. 게다가 `isJoining()`은 **초대코드를 검사하지
 * 않아서** roomId만 알면 코드 없이도 가입된다. 판단을 서버로 옮기면 클라이언트의 방
 * 조회·수정 권한을 통째로 닫을 수 있다.
 *
 * ⚠️ 이 파일은 **firebase를 임포트하지 않는다.** `db`와 타임스탬프 만드는 함수를 인자로
 * 받아 가짜 Firestore로 통째로 테스트된다(leave_room.js와 같은 구조). 배선은
 * room_write_callable.js.
 */

/**
 * 거부 이유. `code`는 Firebase callable 오류 코드와 같은 문자열이라
 * room_write_callable.js가 그대로 `HttpsError`로 옮긴다.
 *
 * @property {'unauthenticated'|'invalid-argument'|'not-found'|'permission-denied'|'aborted'} code
 */
export class RoomWriteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RoomWriteError';
    this.code = code;
  }
}

/**
 * 방 정원 기본값.
 *
 * ⚠️ `RoomRepository.maxParticipants`와 firestore.rules의 `get('maxParticipants', 6)`과
 * **셋이 같은 값이어야 한다.** 방을 만들 때 문서에 박아 저장하므로 여기를 바꿔도
 * **이미 만들어진 방의 정원은 안 바뀐다**(2026-08-13 이전 방은 8명 그대로).
 */
export const MAX_PARTICIPANTS = 6;

/**
 * 글자 수 상한. 🔴 **클라이언트에는 없던 제한이다** — 만들기·입장 팝업이 "비어 있지
 * 않은지"만 봤다(create_room_dialog.dart · join_room_dialog.dart). 앱을 거치지 않는
 * 호출로 수천 자를 넣으면 목록 화면이 통째로 망가지므로 서버가 막는다.
 */
export const MAX_ROOM_NAME = 20;
export const MAX_NICKNAME = 20;

/**
 * 약속 이름 상한. ⚠️ firestore.rules의 `isSettingMeeting()`과 **같은 값이어야 한다.**
 */
export const MAX_MEETING_NAME = 40;

/**
 * 초대코드 글자 집합·길이. ⚠️ 앱의 `invite_code.dart`와 **같아야 한다** — 다르면 앱이
 * 만든 코드를 서버가 거부하거나 그 반대가 된다. 헷갈리는 글자(0/O, 1/I/L)가 빠져 있다.
 */
const INVITE_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const INVITE_CODE_LENGTH = 6;

/**
 * 코드가 겹쳤을 때 다시 뽑는 횟수. 8.9억 공간에서 방이 수천 개면 충돌 확률이 극히
 * 낮지만, **겹치면 조용히 엉뚱한 방으로 입장하는** 것이 예전 동작이었다
 * (docs/code-review-2026-08-03.md). 예약 문서로 막고, 겹치면 다시 뽑는다.
 */
const CODE_ATTEMPTS = 5;

/** 초대코드 → roomId 예약. **이 문서가 코드의 유일성을 보장한다.** */
const INVITE_CODES = 'roomInviteCodes';

/**
 * 방을 만든다. 방 문서 · 방장 참여자 문서 · 초대코드 예약을 **한 트랜잭션**으로 만든다.
 *
 * @param deps `db` · `serverTimestamp()` · `randomCode()` (테스트에서 코드를 고정한다)
 * @returns {Promise<{roomId: string, inviteCode: string}>}
 * @throws {RoomWriteError}
 */
export async function createRoomCore(
  { name, hostNickname, callerUid },
  { db, serverTimestamp, randomCode = generateInviteCode },
) {
  requireUid(callerUid);
  const roomName = cleanText(name, { field: '모임 이름', max: MAX_ROOM_NAME });
  const nickname = cleanText(hostNickname, { field: '닉네임', max: MAX_NICKNAME });

  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
    const inviteCode = randomCode();
    const roomRef = db.collection('rooms').doc();
    const codeRef = db.collection(INVITE_CODES).doc(inviteCode);

    const taken = await db.runTransaction(async (tx) => {
      // 예약 문서가 이미 있으면 그 코드는 쓸 수 없다 → 다시 뽑는다.
      if ((await tx.get(codeRef)).exists) return true;

      tx.set(codeRef, { roomId: roomRef.id, createdAt: serverTimestamp() });
      tx.set(roomRef, {
        name: roomName,
        hostUid: callerUid,
        inviteCode,
        status: 'WAITING',
        maxParticipants: MAX_PARTICIPANTS,
        memberUids: [callerUid],
        createdAt: serverTimestamp(),
      });
      tx.set(participantRef(db, roomRef.id, callerUid), newParticipant(nickname, serverTimestamp));
      return false;
    });

    if (!taken) return { roomId: roomRef.id, inviteCode };
  }

  // 5번 연속 겹치는 것은 사실상 불가능하다 — 그렇게 됐다면 코드 공간이 아니라 무언가
  // 다른 게 잘못된 것이므로 조용히 넘기지 않는다.
  throw new RoomWriteError('aborted', '방을 만들지 못했어요. 잠시 후 다시 시도해 주세요.');
}

/**
 * 초대코드로 입장한다.
 *
 * 🔴 **결과를 오류가 아니라 값으로 돌려준다**(`roomNotFound`·`alreadyJoined`·`roomFull`).
 * 화면이 이유별 안내 문구를 골라야 해서 `JoinResult` enum과 같은 어휘를 쓴다
 * (docs/firebase-handoff.md §3의 마지막 줄).
 *
 * **이미 들어가 있으면 성공으로 본다** — 원하는 상태가 이미 됐고, 버튼을 두 번 눌러도
 * 안전해야 한다(leaveRoomCore와 같은 판단).
 *
 * @returns {Promise<{result: 'success'|'roomNotFound'|'alreadyJoined'|'roomFull', roomId: string|null}>}
 * @throws {RoomWriteError}
 */
export async function joinRoomByCodeCore(
  { inviteCode, nickname, callerUid },
  { db, serverTimestamp },
) {
  requireUid(callerUid);
  const name = cleanText(nickname, { field: '닉네임', max: MAX_NICKNAME });
  const code = normalizeInviteCode(inviteCode);

  const roomId = await findRoomIdByCode(db, code);
  if (!roomId) return { result: 'roomNotFound', roomId: null };

  return db.runTransaction(async (tx) => {
    const roomRef = db.collection('rooms').doc(roomId);
    const snapshot = await tx.get(roomRef);
    const room = snapshot.exists ? snapshot.data() : null;

    // 🔴 **지워지는 중인 방에는 들어가지 않는다.** 마지막 사람이 나가면 `leaveRoom`이
    // 방을 통째로 지우는데, 그 재귀 삭제는 트랜잭션 밖에서 돈다 — 그 사이에 입장이
    // 성공하면 **새 참여자의 방이 지워진다.** 삭제 쪽이 먼저 표식을 남긴다.
    if (!room || room.deleting === true) {
      return { result: 'roomNotFound', roomId: null };
    }

    const memberUids = Array.isArray(room.memberUids) ? room.memberUids : [];
    if (memberUids.includes(callerUid)) {
      return { result: 'alreadyJoined', roomId };
    }

    // 정원은 방 문서에 박힌 값이 우선이다(옛 방은 8명).
    const limit =
      typeof room.maxParticipants === 'number' ? room.maxParticipants : MAX_PARTICIPANTS;
    if (memberUids.length >= limit) {
      return { result: 'roomFull', roomId };
    }

    // arrayUnion 대신 계산한 배열을 쓴다 — 트랜잭션이 그 사이 변경을 막아주므로 결과가
    // 같고, 이 파일이 firebase의 FieldValue를 몰라도 된다(leave_room.js와 같은 이유).
    tx.update(roomRef, { memberUids: [...memberUids, callerUid] });
    tx.set(participantRef(db, roomId, callerUid), newParticipant(name, serverTimestamp));

    return { result: 'success', roomId };
  });
}

/**
 * 현재 약속을 정하고 **전원을 미참석으로 되돌린다.**
 *
 * 🔴 **이것도 서버로 와야 했다.** 참여자 문서를 본인만 고치도록 규칙을 좁히면 이 초기화가
 * 실패하고, 반대로 *"멤버는 남의 checked를 false로 쓸 수 있다"* 를 열어 두면 **아무 멤버나
 * 남을 임의로 불참 처리**할 수 있다. 둘 다 피하려면 이 쓰기가 서버여야 한다.
 *
 * 위치는 지우지 않는다 — 다음 약속에서 참석을 켤 때 지난 위치가 미리 채워져 있어야 한다.
 *
 * @param startsAtMillis 약속 시각(epoch ms). 서버 시각 기준으로 미래여야 한다.
 * @param deps `db` · `serverTimestamp()` · `timestampFromMillis(ms)` · `now()` ·
 *   `newMeetingId()` (테스트에서 값을 고정한다)
 * @throws {RoomWriteError}
 */
export async function setMeetingCore(
  { roomId, name, startsAtMillis, callerUid },
  {
    db,
    serverTimestamp,
    timestampFromMillis,
    now = () => Date.now(),
    newMeetingId = () => generateMeetingId(),
  },
) {
  requireUid(callerUid);
  requireRoomId(roomId);
  const meetingName = cleanText(name, { field: '약속 이름', max: MAX_MEETING_NAME });

  if (!Number.isFinite(startsAtMillis) || startsAtMillis <= now()) {
    throw new RoomWriteError('invalid-argument', '약속 시각은 현재 이후여야 합니다.');
  }

  const roomRef = db.collection('rooms').doc(roomId);

  await db.runTransaction(async (tx) => {
    const snapshot = await tx.get(roomRef);
    // 지워지는 중인 방은 없는 것으로 본다(`joinRoomByCode`와 같은 판단) — 곧 사라질 방에
    // 약속을 쓰면 참여자 초기화까지 헛일이 된다.
    if (!snapshot.exists || snapshot.data()?.deleting === true) {
      throw new RoomWriteError('not-found', '방을 찾을 수 없습니다.');
    }
    const memberUids = snapshot.data()?.memberUids ?? [];
    if (!memberUids.includes(callerUid)) {
      throw new RoomWriteError('permission-denied', '이 방의 참여자만 약속을 정할 수 있습니다.');
    }

    // 참여자 목록을 **트랜잭션 안에서** 읽는다. 밖에서 읽으면 그 사이 들어온 사람이
    // 초기화에서 빠져 이전 약속의 참석 상태를 그대로 들고 새 약속에 들어온다.
    const participants = await tx.get(roomRef.collection('participants'));

    tx.update(roomRef, {
      meetingName,
      meetingAt: timestampFromMillis(startsAtMillis),
      meetingUpdatedAt: serverTimestamp(),
      // 🔴 **약속마다 새 식별자를 발급한다**(2026-08-24). 이것이 없을 때는 중간지점 결과가
      // *"참여자·좌표·교통수단"*(basis)만으로 구분됐다 — 같은 사람들이 같은 위치로 다음
      // 약속에 참석하면 basis가 똑같아서 **새 결과가 저장되지 않았고**, 앱은 이전 약속의
      // 결과를 현재 것으로 인정하지 않으므로 하루 1회를 태우고도 화면이 비었다.
      //
      // ⚠️ "참석이 바뀔 때마다 올라가는 번호"를 두면 안 된다 — 그러면 두 사람이 동시에
      //    '찾기'를 눌렀을 때 추천을 지키던 basis 가드가 무너진다(midpoint.js의
      //    `saveIfMeetingOrBasisChanged`).
      meetingId: newMeetingId(),
      // 새 약속은 이전 후보·추천과 다른 판이다. 계산 전 상태로 되돌린다.
      status: 'WAITING',
    });
    for (const participant of participants.docs) {
      tx.update(participant.ref, { checked: false });
    }
  });
}

/**
 * 초대코드로 roomId를 찾는다.
 *
 * 예약 문서([INVITE_CODES])를 먼저 본다. 없으면 **옛 방**이므로 `inviteCode` 쿼리로
 * 돌아간다 — 예약 문서는 이 변경 이후에 만들어진 방에만 있고, 마이그레이션을 기다리는
 * 동안 옛 방이 입장 불가가 되면 안 된다. (admin SDK는 규칙을 우회하므로 서버에서는
 * 이 쿼리가 안전하다 — 클라이언트에게 닫은 것과 별개다)
 */
async function findRoomIdByCode(db, code) {
  const reserved = await db.collection(INVITE_CODES).doc(code).get();
  if (reserved.exists) {
    const roomId = reserved.data()?.roomId;
    return typeof roomId === 'string' && roomId !== '' ? roomId : null;
  }

  const found = await db.collection('rooms').where('inviteCode', '==', code).limit(1).get();
  return found.empty ? null : found.docs[0].id;
}

/**
 * 6자리 초대코드. ⚠️ 앱의 `generateInviteCode`와 같은 집합·길이를 쓴다.
 *
 * @param pickIndex `[0, max)` 정수를 고르는 함수. 배선이 `crypto.randomInt`를 넣는다 —
 *   앱은 `Random()`(예측 가능한 PRNG)을 썼는데, 코드가 곧 방 접근 수단이므로 서버에서
 *   만드는 값은 추측 가능해서는 안 된다.
 */
export function generateInviteCode(
  pickIndex = (max) => Math.floor(Math.random() * max),
) {
  let code = '';
  for (let index = 0; index < INVITE_CODE_LENGTH; index += 1) {
    code += INVITE_CODE_ALPHABET[pickIndex(INVITE_CODE_ALPHABET.length)];
  }
  return code;
}

/**
 * 사람이 입력한 코드 → 저장된 모양. 대소문자·앞뒤 공백을 무시한다(앱과 같은 규칙).
 *
 * @throws {RoomWriteError} 글자 집합·길이가 어긋나면 `invalid-argument` —
 *   쿼리를 던지기 전에 걸러 대입 시도 한 번의 비용을 0으로 만든다.
 */
export function normalizeInviteCode(value) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  const valid =
    code.length === INVITE_CODE_LENGTH &&
    [...code].every((letter) => INVITE_CODE_ALPHABET.includes(letter));

  if (!valid) {
    throw new RoomWriteError('invalid-argument', '초대코드는 6자리예요.');
  }
  return code;
}

/**
 * 약속 하나를 가리키는 식별자. **계산 결과가 어느 약속의 것인지**를 구분하는 데만 쓴다
 * (functions/midpoint.js의 `saveIfMeetingOrBasisChanged`).
 *
 * 사람이 읽지 않는 값이라 초대코드처럼 헷갈리는 글자를 뺄 이유가 없다. 충돌해도 피해는
 * *"다른 약속을 같은 약속으로 오인해 결과를 덮어쓰지 않는다"* 정도이므로 26자면 충분하다.
 * 배선이 `crypto.randomUUID`를 넣어 준다.
 */
export function generateMeetingId(random = Math.random) {
  return `m${Math.floor(random() * 1e12).toString(36)}${Math.floor(random() * 1e12).toString(36)}`;
}

/** 새 참여자 문서. ⚠️ `RoomRepository._newParticipant`와 같은 모양이어야 한다. */
function newParticipant(nickname, serverTimestamp) {
  return {
    nickname,
    startAddress: null,
    startLat: null,
    startLng: null,
    transportMode: 'publicTransit',
    // 방에 들어오는 것과 현재 약속 참석은 다른 선택이다 → false로 시작한다.
    checked: false,
    joinedAt: serverTimestamp(),
  };
}

function participantRef(db, roomId, uid) {
  return db.collection('rooms').doc(roomId).collection('participants').doc(uid);
}

function requireUid(callerUid) {
  if (!callerUid) {
    throw new RoomWriteError('unauthenticated', '로그인이 필요합니다.');
  }
}

function requireRoomId(roomId) {
  if (typeof roomId !== 'string' || roomId.trim() === '') {
    throw new RoomWriteError('invalid-argument', 'roomId가 필요합니다.');
  }
}

/** 앞뒤 공백을 지우고 길이를 본다. 자료형이 어긋나면 그것도 `invalid-argument`다. */
function cleanText(value, { field, max }) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') {
    throw new RoomWriteError('invalid-argument', `${field}을 입력해 주세요.`);
  }
  if (text.length > max) {
    throw new RoomWriteError('invalid-argument', `${field}은 ${max}자까지예요.`);
  }
  return text;
}
