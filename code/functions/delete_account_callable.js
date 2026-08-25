/**
 * `deleteAccount` callable — delete_account.js를 Firebase에 배선한다.
 *
 * **판단은 하나도 여기 없다**(leave_room_callable.js와 같은 구조) — 이 파일은 Firestore
 * 핸들과 계정 삭제 함수를 넘기고 오류를 callable 코드로 옮기는 일만 한다.
 *
 * ⚠️ **카카오 연결 해제는 앱이 한다.** 카카오 토큰은 기기에 있고 서버는 갖고 있지 않다 —
 * 이 함수가 성공한 뒤 앱이 `UserApi.instance.unlink()`를 부른다(settings_page.dart).
 * 순서가 반대면 이 함수를 부를 Firebase 신원이 먼저 사라진다.
 */
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

import { deleteAccountCore, DeleteAccountError } from './delete_account.js';

export const deleteAccount = onCall(
  {
    // 리전을 클라이언트와 맞춰야 호출된다(kakao_auth.dart의 `functionsRegion`).
    region: 'asia-northeast3',
    maxInstances: 3,
    // 방을 여러 개 든 사람은 방마다 재귀 삭제가 돌 수 있다 — 넉넉히 둔다.
    timeoutSeconds: 120,
  },
  async (request) => {
    // getFirestore()를 모듈 최상단에서 부르면 index.js의 initializeApp()보다 먼저 돈다.
    const db = getFirestore();

    try {
      return await deleteAccountCore(
        { callerUid: request.auth?.uid },
        {
          db,
          deleteAuthUser: (uid) => getAuth().deleteUser(uid),
          today: () => kstDateKey(),
        },
      );
    } catch (error) {
      if (error instanceof DeleteAccountError) {
        throw new HttpsError(error.code, error.message);
      }
      // 원인은 로그에만 남긴다. 사용자에게는 다시 시도하라고만 알린다 —
      // 이 함수는 멱등이라 두 번 눌러도 안전하다.
      console.error('[deleteAccount] 실패', error);
      throw new HttpsError(
        'internal',
        '탈퇴를 마치지 못했어요. 잠시 후 다시 시도해 주세요.',
      );
    }
  },
);

/** `2026-08-06` (KST). ⚠️ midpoint_callable.js의 같은 함수와 같은 규칙이어야 한다. */
function kstDateKey(now = new Date()) {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
