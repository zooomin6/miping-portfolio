/**
 * 경로 조회 정책 — 참여자 전원의 출발지에서 한 중간지점까지 (docs/route.md §4-1).
 *
 * **판단은 전부 여기 있다.** 권한·하루 상한·누구를 뺄지·캐시를 쓸지가 이 파일이고,
 * Firestore·카카오 배선은 [route_callable.js](route_callable.js)다.
 *
 * ⚠️ **firebase를 임포트하지 않는다.** 임포트하는 순간 유닛 테스트가 `npm install` 없이는
 * 못 돈다 — midpoint.js가 지켜온 성질이고, 그 덕에 권한·상한까지 에뮬레이터 없이 검증된다.
 *
 * 좌표는 어댑터와 같은 `{ lat, lng }`다.
 */
import { CONCURRENCY, inBatches } from './batch.js';
import {
  ADHOC_DAILY_CALL_LIMIT,
  DAILY_CALL_LIMIT,
  MidpointError,
  normalizeAdhocPlaces,
  onlyRoomMembers,
} from './midpoint.js';

/**
 * 경로 조회도 **계산과 같은 하루 상한을 나눠 쓴다.** 같은 카카오 쿼터(대중교통 일 1,000건)를
 * 쓰기 때문이다(docs/route.md §4-1).
 *
 * ⚠️ **가중치를 두지 않는다** — 경로 조회 1회(참여자 수)와 계산 1회(참여자 × 후보 3)는 실제
 * 콜 수가 3배 다르지만, 정밀 회계는 이 단계에 과하다. 상한은 *"새 조회"* 를 막는 거친 장치이고
 * 실제 방어는 캐시다. 쿼터가 실제로 모자라면 그때 가중치를 넣는다.
 */
export { DAILY_CALL_LIMIT };

/** 제외 사유. 화면이 *"○○님은 …"* 문구를 고르는 데 쓴다(결과 화면 `excluded`와 같은 규약). */
const EXCLUDE_NO_COORDINATES = 'noCoordinates';
const EXCLUDE_NO_ROUTE = 'noRoute';

function isPoint(value) {
  return (
    value != null &&
    typeof value.lat === 'number' &&
    typeof value.lng === 'number' &&
    Number.isFinite(value.lat) &&
    Number.isFinite(value.lng)
  );
}

/**
 * 참여자 전원 → 한 중간지점까지의 경로.
 *
 * @param to 중간지점 좌표. 결과 화면에서 **지금 보고 있는 후보 하나**다 — 후보 셋을 한꺼번에
 *   조회하지 않는다(안 본 후보 몫의 쿼터가 그냥 버려진다, docs/route.md §3의 lazy 조회).
 * @param uids 대상 참여자. 체크는 기기별 로컬 상태라 **클라이언트가 보내야** 서버가 안다.
 *   여기 없는 uid는 무시된다. 방 멤버가 아닌 uid를 섞어 보내도 [onlyRoomMembers]가
 *   걸러내므로 남의 좌표가 새지 않는다.
 *
 * @param deps `readRoom(roomId)` · `readParticipants(roomId)` · `chargeCall(roomId)` ·
 *   `cache` · `route(from, to, {mode, departureTime})`
 *
 * @returns {Promise<{routes: object[], excluded: {uid: string, reason: string}[]}>}
 * @throws {MidpointError}
 */
export async function getRoutesCore(
  { roomId, callerUid, to, uids, departureTime },
  deps,
) {
  if (!callerUid) {
    throw new MidpointError('unauthenticated', '로그인이 필요합니다.');
  }
  if (!roomId) {
    throw new MidpointError('invalid-argument', 'roomId가 필요합니다.');
  }
  if (!isPoint(to)) {
    throw new MidpointError('invalid-argument', '도착 좌표가 필요합니다.');
  }
  // 빈 배열을 "전원"으로 해석하지 않는다 — 클라이언트가 uids를 빠뜨렸을 때 조용히 전원
  // 경로를 조회해 쿼터를 태우는 것보다, 계약이 어긋났다고 알려주는 편이 낫다.
  if (!Array.isArray(uids) || uids.length === 0) {
    throw new MidpointError('invalid-argument', '대상 참여자가 필요합니다.');
  }

  const room = await deps.readRoom(roomId);
  // 지워지는 중인 방은 없는 것으로 본다(계산 쪽과 같은 판단 — functions/leave_room.js가
  // 표식을 남기고 재귀 삭제를 시작한다).
  if (!room || room.deleting === true) {
    throw new MidpointError('not-found', '방을 찾을 수 없습니다.');
  }
  // 🔴 이 검사가 없으면 roomId만 알면 남의 방 참여자들의 동선을 뽑아낼 수 있다
  // (계산 callable과 같은 방어 — docs/midpoint.md §5).
  if (!(room.memberUids ?? []).includes(callerUid)) {
    throw new MidpointError('permission-denied', '이 방의 참여자만 경로를 볼 수 있습니다.');
  }

  // 방 멤버가 아닌 참여자 문서를 먼저 버린다([onlyRoomMembers]) — 클라이언트가 보낸 uids
  // 만으로 거르면, 방에 없는 사람이 심어 둔 문서의 좌표까지 경로를 그려 준다.
  const wanted = new Set(uids);
  const participants = onlyRoomMembers(
    await deps.readParticipants(roomId),
    room,
  ).filter((member) => wanted.has(member.uid));

  const excluded = [];
  const targets = [];
  for (const member of participants) {
    if (isPoint(member)) {
      targets.push(member);
    } else {
      // 연필 팝업에서 검색 결과를 고르지 않아 좌표가 없는 사람.
      excluded.push({ uid: member.uid, reason: EXCLUDE_NO_COORDINATES });
    }
  }

  return measureRoutes(
    {
      targets,
      excluded,
      to,
      departureTime,
      charge: async () => {
        const used = await deps.chargeCall(roomId);
        if (used > DAILY_CALL_LIMIT) {
          throw new MidpointError(
            'resource-exhausted',
            '오늘은 경로를 너무 많이 봤어요. 내일 다시 시도해 주세요.',
          );
        }
      },
    },
    deps,
  );
}

/**
 * 방 없이 좌표 목록만으로 경로를 뽑는다 — 장소검색 탭의 중간지점 결과.
 *
 * [getRoutesCore]와 **조회·캐시·제외 규칙은 완전히 같은 코드**를 쓴다([measureRoutes]).
 * 다른 것은 입구뿐이다: 출발지가 참여자 문서가 아니라 요청 본문에서 오고, 권한 검사가 없으며
 * (로그인이 없는 경로다), 하루 상한이 방별이 아니라 **전역**이다.
 *
 * 계산 쪽과 같은 판단이라 근거도 그쪽에 있다 — midpoint.js의 `ADHOC_DAILY_CALL_LIMIT`.
 *
 * @param origins 출발지 목록. 계산이 돌려준 후보의 `basedOnUids`에 해당하는 것들만 온다.
 * @param deps `chargeAdhocCall()` · `cache` · `route(from, to, {mode, departureTime})`
 * @throws {MidpointError}
 */
export async function getAdhocRoutesCore({ origins, to, departureTime }, deps) {
  if (!isPoint(to)) {
    throw new MidpointError('invalid-argument', '도착 좌표가 필요합니다.');
  }
  // 한 명분만 있어도 "가는 길"은 성립한다 — 계산과 달리 비교 대상이 필요 없다.
  const targets = normalizeAdhocPlaces(origins, { min: 1 });

  return measureRoutes(
    {
      targets,
      excluded: [],
      to,
      departureTime,
      charge: async () => {
        const used = await deps.chargeAdhocCall();
        if (used > ADHOC_DAILY_CALL_LIMIT) {
          throw new MidpointError(
            'resource-exhausted',
            '오늘은 경로를 너무 많이 봤어요. 내일 다시 시도해 주세요.',
          );
        }
      },
    },
    deps,
  );
}

/**
 * 출발지들 → 한 도착지까지의 경로. **여기가 카카오를 부르는 유일한 곳**이다.
 *
 * 방 안이든 방 밖이든 이 아래는 완전히 같다 — 다른 것은 *"누가 물어볼 자격이 있고, 하루에 몇
 * 번까지인가"* 뿐이라 그 둘만 위에서 정해 [charge]로 넘긴다(상한을 넘으면 던진다).
 *
 * @param excluded 이미 빠진 사람들(좌표 없음). 여기서 `noRoute`를 덧붙인다.
 */
async function measureRoutes({ targets, excluded, to, departureTime, charge }, deps) {
  if (targets.length === 0) return { routes: [], excluded };

  const requests = targets.map((member) => ({
    from: { lat: member.lat, lng: member.lng },
    to,
    mode: member.transportMode ?? 'publicTransit',
    departureTime,
  }));

  const cached = await deps.cache.readMany(requests);
  const missingIndexes = requests
    .map((_, index) => index)
    .filter((index) => cached[index] == null);

  // 🔴 캐시가 다 맞으면 상한을 깎지 않는다. 카카오 콜을 하나도 안 쓴 조회까지 세면
  // 멀쩡한 사용자가 막힌다(docs/midpoint.md §8 Stage 4의 같은 판단).
  if (missingIndexes.length > 0) await charge();

  // 🔴 동시 호출을 CONCURRENCY로 묶는다. 전원 경로라 8명 방이면 8콜이 한꺼번에 나가고,
  // 카카오는 그걸 429로 거부해 **조회 전체가 실패**한다(docs/midpoint.md §9 함정 1).
  const fetched = await inBatches(missingIndexes, CONCURRENCY, async (index) => {
    const request = requests[index];
    try {
      const result = await deps.route(request.from, request.to, {
        mode: request.mode,
        departureTime: request.departureTime,
      });
      return { index, result };
    } catch (error) {
      // 쿼터·권한은 조회 전체를 세우는 게 맞다 — 한 사람만 조용히 빠지면 원인을 못 찾는다.
      if (error?.kind === 'limitExceeded' || error?.kind === 'auth') throw error;
      // 타임아웃 같은 일시 장애는 그 사람만 경로가 없는 것으로 낮춘다.
      console.warn(`[getRoutes] ${targets[index].uid} 경로 조회 실패: ${error?.message}`);
      return { index, result: { ok: false, reason: 'noRoute' } };
    }
  });

  const toWrite = [];
  const routes = [];
  for (const index of requests.keys()) {
    const value =
      cached[index] ?? fetched.find((entry) => entry.index === index)?.result ?? null;

    if (value == null || value.ok === false) {
      excluded.push({ uid: targets[index].uid, reason: EXCLUDE_NO_ROUTE });
      continue;
    }

    // 실패한 칸은 캐시에 넣지 않는다 — 일시 장애를 TTL 내내 물고 있게 된다.
    if (cached[index] == null) {
      toWrite.push({ request: requests[index], value });
    }

    routes.push({
      uid: targets[index].uid,
      mode: requests[index].mode,
      durationSec: value.durationSec,
      distanceM: value.distanceM ?? null,
      transfers: value.transfers ?? null,
      fareValue: value.fareValue ?? null,
      legs: value.legs ?? [],
    });
  }

  await deps.cache.writeMany(toWrite);

  return { routes, excluded };
}
