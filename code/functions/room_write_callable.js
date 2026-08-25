/**
 * `createRoom` · `joinRoomByCode` · `setMeeting` callable — room_write.js를 Firebase에 배선한다.
 *
 * **판단은 하나도 여기 없다**(leave_room_callable.js·midpoint_callable.js와 같은 구조) —
 * 이 파일은 Firestore 핸들과 타임스탬프 만드는 함수를 넘기고, 오류를 callable 코드로
 * 옮기는 일만 한다. 그래서 입장·정원·초대코드 규칙은 에뮬레이터 없이
 * room_write.test.js가 전부 덮는다.
 *
 * 카카오 키를 안 쓰므로 `secrets` 선언이 없다.
 */
import { randomInt, randomUUID } from 'node:crypto';

import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';

import {
  createRoomCore,
  generateInviteCode,
  joinRoomByCodeCore,
  setMeetingCore,
  RoomWriteError,
} from './room_write.js';
import { charge, RateLimitError } from './rate_limit.js';

/** 리전을 클라이언트와 맞춰야 호출된다(kakao_auth.dart의 `functionsRegion`). */
const options = { region: 'asia-northeast3', maxInstances: 3, timeoutSeconds: 30 };

/**
 * uid별 호출 제한.
 *
 * 방 만들기는 드문 동작이라 넉넉히 잡아도 남는다. 입장은 **초대코드 대입**을 막는 쪽이
 * 목적이다 — 10분에 20번이면 하루 최대 2,880번인데 코드 공간이 8.9억이라 사실상 0이고,
 * 사람이 코드를 잘못 입력하는 몇 번은 걸리지 않는다(rate_limit.js 머리말).
 */
const CREATE_LIMIT = { action: 'createRoom', limit: 10, windowMs: 60 * 60 * 1000 };
const JOIN_LIMIT = { action: 'joinRoomByCode', limit: 20, windowMs: 10 * 60 * 1000 };

/** room_write.js가 쓰는 Firestore 조각들. 핸들러 안에서 만든다(아래 주석 참고). */
function deps() {
  // getFirestore()를 모듈 최상단에서 부르면 index.js의 initializeApp()보다 먼저 돈다
  // (ESM 임포트가 먼저 평가된다). 반드시 핸들러 안에서 얻는다.
  return {
    db: getFirestore(),
    serverTimestamp: () => FieldValue.serverTimestamp(),
    timestampFromMillis: (ms) => Timestamp.fromMillis(ms),
    // 앱의 `Random()`과 달리 추측 불가능한 코드를 만든다(generateInviteCode 주석).
    randomCode: () => generateInviteCode((max) => randomInt(max)),
    // 약속 식별자는 사람이 읽지 않으므로 UUID를 그대로 쓴다(room_write.js의 주석 참고).
    newMeetingId: () => randomUUID(),
  };
}

export const createRoom = onCall(options, async (request) => {
  const wired = deps();
  try {
    await charge({ uid: request.auth?.uid, ...CREATE_LIMIT }, wired);
    return await createRoomCore(
      {
        name: request.data?.name,
        hostNickname: request.data?.hostNickname,
        callerUid: request.auth?.uid,
      },
      wired,
    );
  } catch (error) {
    throw toHttpsError('createRoom', '방을 만들지 못했어요.', error);
  }
});

export const joinRoomByCode = onCall(options, async (request) => {
  const wired = deps();
  try {
    await charge({ uid: request.auth?.uid, ...JOIN_LIMIT }, wired);
    return await joinRoomByCodeCore(
      {
        inviteCode: request.data?.inviteCode,
        nickname: request.data?.nickname,
        callerUid: request.auth?.uid,
      },
      wired,
    );
  } catch (error) {
    throw toHttpsError('joinRoomByCode', '방에 들어가지 못했어요.', error);
  }
});

export const setMeeting = onCall(options, async (request) => {
  const wired = deps();
  try {
    await setMeetingCore(
      {
        roomId: request.data?.roomId,
        name: request.data?.name,
        startsAtMillis: request.data?.startsAtMillis,
        callerUid: request.auth?.uid,
      },
      wired,
    );
    return { ok: true };
  } catch (error) {
    throw toHttpsError('setMeeting', '약속을 저장하지 못했어요.', error);
  }
});

/**
 * 오류 → callable 코드.
 *
 * 우리가 만든 오류는 문구를 그대로 보여준다(사용자가 고칠 수 있는 것들이다).
 * 그 밖의 예외는 **원인을 로그에만 남기고** 숨긴다 — 내부 구조가 새어 나가면 안 된다.
 */
function toHttpsError(tag, fallback, error) {
  if (error instanceof RoomWriteError || error instanceof RateLimitError) {
    return new HttpsError(error.code, error.message);
  }
  console.error(`[${tag}] 실패`, error);
  return new HttpsError('internal', `${fallback} 잠시 후 다시 시도해 주세요.`);
}
