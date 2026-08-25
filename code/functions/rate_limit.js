/**
 * uid별 호출 제한 — 방 만들기·코드로 입장에 붙인다.
 *
 * 🔴 **왜 필요한가.** 방 조회를 콜러블로 옮기면 클라이언트의 컬렉션 열거는 막히지만,
 * *"6자리 코드를 계속 넣어 보는"* 대입은 그대로 남는다. 코드 공간이 31⁶ ≈ 8.9억이라
 * 특정 방을 노리는 대입은 현실적이지 않지만, 제한이 없으면 **아무 방이든 하나 걸리는**
 * 시도를 공짜로 무한히 할 수 있다. App Check가 들어오기 전까지 이게 유일한 문턱이다.
 *
 * ⚠️ 이 파일은 **firebase를 임포트하지 않는다** — `db`를 인자로 받아 가짜 Firestore로
 * 테스트된다(leave_room.js·room_write.js와 같은 구조).
 *
 * 창(window)은 **고정 창**이다. 슬라이딩 창이 더 촘촘하지만 문서 하나에 타임스탬프
 * 배열을 쌓아야 하고, 여기서 막으려는 것은 정밀한 초당 제한이 아니라 무한 시도다.
 */

/** 제한을 넘겼을 때. `code`는 callable 오류 코드와 같은 문자열이다. */
export class RateLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RateLimitError';
    this.code = 'resource-exhausted';
  }
}

/**
 * 한 번 쓴다. 창 안에서 [limit]번을 넘기면 [RateLimitError].
 *
 * 🔴 **트랜잭션이어야 한다.** 읽고-쓰기가 갈라지면 동시 호출 둘이 같은 값을 읽어
 * 제한을 함께 통과한다(midpoint_callable.js의 `chargeDaily`와 같은 이유).
 *
 * @param deps `db` — `collection`·`runTransaction`만 쓴다. `now` — 밀리초.
 */
export async function charge(
  { uid, action, limit, windowMs },
  { db, now = () => Date.now() },
) {
  // 문서 ID에 uid를 그대로 쓴다. uid가 `kakao_<회원번호>`라 슬래시가 없다.
  const ref = db.collection('rateLimits').doc(`${uid}__${action}`);
  const nowMs = now();

  const used = await db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const data = snapshot.exists ? snapshot.data() : null;
    const started = typeof data?.windowStart === 'number' ? data.windowStart : null;

    // 창이 없거나(첫 호출) 지났으면 지금부터 새로 센다.
    //
    // ⚠️ 없는 창을 `0`으로 두면 안 된다 — 실제 `Date.now()`가 1.7e12라 `now - 0`이
    // 항상 창보다 커서 **매 호출이 초기화로 판정되고 제한이 영원히 안 걸린다.**
    const fresh = started === null || nowMs - started >= windowMs;
    const count = (fresh ? 0 : (data?.count ?? 0)) + 1;

    tx.set(ref, {
      windowStart: fresh ? nowMs : started,
      count,
      updatedAt: nowMs,
    });
    return count;
  });

  if (used > limit) {
    throw new RateLimitError('요청이 너무 많아요. 잠시 후 다시 시도해 주세요.');
  }
}
