/**
 * 경로선 캐시 — `routeCache/{해시}` (docs/route.md §4-1).
 *
 * 전원 경로를 후보마다 조회하는 설계라 **캐시가 성립 조건**이다. 4명 방에서 후보 셋을 다
 * 훑으면 12콜인데, 대중교통은 일 1,000건이다(§3의 쿼터 표). 되돌아오면 0콜이어야 한다.
 *
 * 🔴 **키와 TTL을 새로 만들지 않는다.** [midpoint_cache.js](midpoint_cache.js)의
 * `travelTimeCacheKey`·`ttlSecFor`를 그대로 쓴다 — 입력이 똑같이 (출발·도착·수단·시각)이고,
 * **컬렉션이 다르므로 키 문자열이 같아도 값이 섞이지 않는다.** 키 규칙을 두 곳에 두면
 * 한쪽만 고쳐지며 조용히 캐시가 빗나간다(docs/midpoint.md §9 함정 5와 같은 종류).
 *
 * ⚠️ 이 파일도 firebase를 임포트하지 않는다. `db`를 인자로 받아 가짜 Firestore로 테스트된다.
 */
import { travelTimeCacheKey, ttlSecFor } from './midpoint_cache.js';

/**
 * **함수 전용** 컬렉션. 보안 규칙에서 클라이언트 접근을 막는다 —
 * 열면 남의 방 참여자들이 어디서 어디로 가는지가 다 보인다(`travelTimeCache`와 같은 이유).
 */
const ROUTE_COLLECTION = 'routeCache';

/** 아직 쓸 수 있는 값인지. `computedAt`은 밀리초 정수다. */
function isFresh(computedAt, ttlSec, nowMs) {
  return typeof computedAt === 'number' && nowMs - computedAt < ttlSec * 1000;
}

/**
 * Firestore를 쓰는 경로 캐시. `deps.cache`로 주입된다.
 *
 * @param db Firestore 인스턴스 (`collection`·`getAll`·`batch`만 쓴다)
 * @param now 테스트에서 TTL 만료를 흉내내기 위한 시계
 */
export function firestoreRouteCache(
  db,
  { now = () => Date.now(), timestampFromMillis } = {},
) {
  /**
   * Firestore TTL이 볼 `expiresAt`. **Timestamp 타입이어야 한다** — 숫자를 넣으면 정책이
   * 그 문서를 무시한다. 이 파일은 firebase를 임포트하지 않으므로 배선이 넣어 준다
   * (route_callable.js). 안 넣으면 필드를 빼고 예전처럼 동작한다 — 테스트용이다.
   */
  const expiresAtFrom = (nowMs, ttlSec) =>
    timestampFromMillis ? { expiresAt: timestampFromMillis(nowMs + ttlSec * 1000) } : {};

  const routes = db.collection(ROUTE_COLLECTION);

  return {
    /**
     * 여러 사람의 경로를 **한 번에** 조회한다. 개별 `get`을 N번 하면 왕복만 N번이다
     * (docs/midpoint.md §9 함정 10).
     *
     * @returns 요청과 같은 순서의 배열. 없거나 만료됐으면 그 자리는 null.
     */
    async readMany(requests) {
      if (requests.length === 0) return [];

      const refs = requests.map((request) => routes.doc(travelTimeCacheKey(request)));
      const snapshots = await db.getAll(...refs);
      const nowMs = now();

      return snapshots.map((snapshot, index) => {
        if (!snapshot.exists) return null;
        const data = snapshot.data();
        if (!isFresh(data.computedAt, ttlSecFor(requests[index]), nowMs)) return null;

        return {
          durationSec: data.durationSec,
          distanceM: data.distanceM ?? null,
          transfers: data.transfers ?? null,
          fareValue: data.fareValue ?? null,
          legs: data.legs ?? [],
        };
      });
    },

    /**
     * 새로 받은 경로를 넣는다. 한 배치로 커밋한다.
     *
     * `legs[].points`는 맵의 배열이라 Firestore에 그대로 들어간다 — 금지된 건 **배열 안의
     * 배열**이고, 여기는 배열 → 맵 → 배열 → 맵이라 걸리지 않는다. 솎은 뒤 크기가
     * 수십 KB라 문서 1MB 제한에도 여유가 있다(docs/route.md §7 마지막 줄).
     */
    async writeMany(entries) {
      if (entries.length === 0) return;

      const batch = db.batch();
      const nowMs = now();
      for (const { request, value } of entries) {
        batch.set(routes.doc(travelTimeCacheKey(request)), {
          durationSec: value.durationSec,
          distanceM: value.distanceM ?? null,
          transfers: value.transfers ?? null,
          fareValue: value.fareValue ?? null,
          legs: value.legs ?? [],
          computedAt: nowMs,
          // 🔴 **논리적 만료와 물리적 삭제는 다르다.** `computedAt` + TTL은 *"이 값을 쓸지"*
          // 만 판정하고 문서는 영원히 남는다. 여기 담긴 것은 **실제 이동 경로 좌표**라
          // (docs/route.md §4-1) 남겨 둘 이유가 없다 → Firestore TTL이 지우게 한다.
          //
          // ⚠️ 필드만 넣으면 안 지워진다. **콘솔/CLI에서 TTL 정책을 켜야 한다**
          //    (docs/account-deletion.md §5). 켜지 않으면 이 필드는 그냥 무시된다.
          ...expiresAtFrom(nowMs, ttlSecFor(request)),
        });
      }
      await batch.commit();
    },
  };
}
