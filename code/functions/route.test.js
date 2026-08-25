/**
 * route.js 유닛 테스트 — **에뮬레이터도 npm install도 필요 없다.**
 *
 * 실행: cd functions && npm test   (Node 22 내장 node:test)
 *
 * route.js가 firebase를 임포트하지 않기 때문에 **권한·하루 상한까지** 여기서 검증된다
 * (midpoint.test.js가 지켜온 성질). 계획은 docs/route.md §4-1.
 *
 * 여기서 못 박는 것 넷:
 *   ① 남의 방 동선을 못 뽑는다        — roomId만 알면 뚫리면 안 된다
 *   ② 캐시가 맞으면 콜도 상한도 0     — 전원 경로 설계의 성립 조건
 *   ③ 동시 호출을 5개로 묶는다        — 8명 방이 429로 통째로 실패하는 것을 막는다
 *   ④ 못 가는 사람만 빠진다           — 한 명 때문에 전체가 비면 안 된다
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAdhocRoutesCore, getRoutesCore, DAILY_CALL_LIMIT } from './route.js';
import { ADHOC_DAILY_CALL_LIMIT } from './midpoint.js';
import { CONCURRENCY } from './batch.js';

const MIDPOINT = { lat: 37.5445, lng: 127.0557 };

/** 좌표가 있는 참여자. */
function member(uid, { lat = 37.4979, lng = 127.0276, transportMode = 'publicTransit' } = {}) {
  return { uid, lat, lng, transportMode };
}

/** 성공 응답 하나. leg는 모양만 맞춘다 — 파싱은 travel_time.test.js가 본다. */
function routeResult(durationSec = 2100) {
  return {
    ok: true,
    durationSec,
    distanceM: 16972,
    transfers: 2,
    fareValue: 2350,
    legs: [{ mode: 'subway', durationSec, points: [{ lat: 37.5, lng: 127.0 }] }],
  };
}

/**
 * 가짜 의존성. 호출 기록을 남겨 **콜이 몇 번 나갔는지**를 볼 수 있게 한다.
 *
 * @param cached 캐시가 돌려줄 값들(요청 순서). 기본은 전부 미스.
 */
function fakeDeps({
  members = [member('alice'), member('bob')],
  memberUids = ['alice', 'bob'],
  cached = null,
  routeImpl = null,
  usedCount = 1,
} = {}) {
  const calls = { route: [], charge: 0, adhocCharge: 0, written: [], concurrent: 0, maxConcurrent: 0 };

  return {
    calls,
    readRoom: async () => ({ memberUids }),
    readParticipants: async () => members,
    chargeCall: async () => {
      calls.charge += 1;
      return usedCount;
    },
    chargeAdhocCall: async () => {
      calls.adhocCharge += 1;
      return usedCount;
    },
    cache: {
      readMany: async (requests) => cached ?? requests.map(() => null),
      writeMany: async (entries) => {
        calls.written.push(...entries);
      },
    },
    route: async (from, to, options) => {
      calls.route.push({ from, to, options });

      // 동시 실행 최대치를 관찰한다 — inBatches가 실제로 묶는지 보려면 필요하다.
      calls.concurrent += 1;
      calls.maxConcurrent = Math.max(calls.maxConcurrent, calls.concurrent);
      await Promise.resolve();
      calls.concurrent -= 1;

      if (routeImpl) return routeImpl(from, to, options);
      return routeResult();
    },
  };
}

const base = { roomId: 'room1', callerUid: 'alice', to: MIDPOINT, uids: ['alice', 'bob'] };

// ── 권한·인자 ─────────────────────────────────────────────────────

test('방 멤버면 전원 경로가 나온다', async () => {
  const deps = fakeDeps();

  const { routes, excluded } = await getRoutesCore(base, deps);

  assert.deepEqual(
    routes.map((r) => r.uid),
    ['alice', 'bob'],
  );
  assert.deepEqual(excluded, []);
});

test('🔴 방 멤버가 아니면 permission-denied다', async () => {
  // 이 검사가 없으면 roomId만 알면 남의 방 참여자들의 동선을 뽑아낼 수 있다.
  const deps = fakeDeps({ memberUids: ['bob'] });

  await assert.rejects(() => getRoutesCore(base, deps), { code: 'permission-denied' });
});

test('🔴 지워지는 중인 방은 경로를 조회하지 않는다', async () => {
  // 계산 쪽과 같은 판단 — leaveRoom 이 표식을 남기고 재귀 삭제를 시작한 방이다.
  const deps = fakeDeps();
  deps.readRoom = async () => ({ memberUids: ['alice', 'bob'], deleting: true });

  await assert.rejects(() => getRoutesCore(base, deps), { code: 'not-found' });
  assert.equal(deps.calls.route.length, 0, '카카오 콜이 나가면 안 된다');
});

test('🔴 방 멤버가 아닌 참여자 문서는 경로를 조회하지 않는다', async () => {
  // 보안 규칙이 participants 생성을 "내 uid인가"로만 보므로, 가입하지 않은 사람이
  // roomId만 알고 좌표가 든 문서를 심을 수 있다. uids로만 걸러내면 그 좌표까지
  // 경로가 그려진다 → memberUids로도 걸러야 한다(midpoint.js의 onlyRoomMembers).
  const deps = fakeDeps({
    members: [member('alice'), member('intruder')],
    memberUids: ['alice', 'bob'],
  });

  const { routes } = await getRoutesCore(
    { ...base, uids: ['alice', 'intruder'] },
    deps,
  );

  assert.deepEqual(
    routes.map((r) => r.uid),
    ['alice'],
  );
  // 침입자 몫의 카카오 콜이 나가지 않았다.
  assert.equal(deps.calls.route.length, 1);
});

test('비멤버는 참여자 목록도 못 읽는다 (거부가 먼저다)', async () => {
  const deps = fakeDeps({ memberUids: ['bob'] });

  await assert.rejects(() => getRoutesCore(base, deps));

  assert.equal(deps.calls.route.length, 0);
});

test('로그인 안 했으면 unauthenticated다', async () => {
  await assert.rejects(() => getRoutesCore({ ...base, callerUid: null }, fakeDeps()), {
    code: 'unauthenticated',
  });
});

test('roomId가 없으면 invalid-argument다', async () => {
  await assert.rejects(() => getRoutesCore({ ...base, roomId: '' }, fakeDeps()), {
    code: 'invalid-argument',
  });
});

test('없는 방이면 not-found다', async () => {
  const deps = fakeDeps();
  deps.readRoom = async () => null;

  await assert.rejects(() => getRoutesCore(base, deps), { code: 'not-found' });
});

test('도착 좌표가 없거나 숫자가 아니면 invalid-argument다', async () => {
  for (const to of [undefined, null, {}, { lat: '37.5', lng: 127 }, { lat: NaN, lng: 127 }]) {
    await assert.rejects(() => getRoutesCore({ ...base, to }, fakeDeps()), {
      code: 'invalid-argument',
    });
  }
});

test('🔴 uids가 비면 "전원"으로 해석하지 않고 거부한다', async () => {
  // 조용히 전원 경로를 조회하면 클라이언트 버그가 쿼터로 나타난다.
  for (const uids of [undefined, [], 'alice']) {
    await assert.rejects(() => getRoutesCore({ ...base, uids }, fakeDeps()), {
      code: 'invalid-argument',
    });
  }
});

test('참여자에 없는 uid를 보내도 무시된다', async () => {
  const deps = fakeDeps();

  const { routes } = await getRoutesCore({ ...base, uids: ['alice', 'ghost'] }, deps);

  assert.deepEqual(
    routes.map((r) => r.uid),
    ['alice'],
  );
});

// ── 캐시·상한 ─────────────────────────────────────────────────────

test('🔴 캐시가 다 맞으면 카카오를 한 콜도 안 부른다', async () => {
  const deps = fakeDeps({ cached: [routeResult(1800), routeResult(2100)] });

  const { routes } = await getRoutesCore(base, deps);

  assert.equal(deps.calls.route.length, 0);
  assert.equal(routes[0].durationSec, 1800);
});

test('🔴 캐시가 맞으면 하루 상한도 안 깎는다', async () => {
  // 콜을 하나도 안 쓴 조회까지 세면 멀쩡한 사용자가 막힌다.
  const deps = fakeDeps({ cached: [routeResult(), routeResult()] });

  await getRoutesCore(base, deps);

  assert.equal(deps.calls.charge, 0);
});

test('한 사람만 캐시 미스면 그 사람만 부른다', async () => {
  const deps = fakeDeps({ cached: [routeResult(1800), null] });

  await getRoutesCore(base, deps);

  assert.equal(deps.calls.route.length, 1);
  assert.deepEqual(deps.calls.route[0].from, { lat: 37.4979, lng: 127.0276 });
});

test('새로 받은 경로는 캐시에 넣는다', async () => {
  const deps = fakeDeps();

  await getRoutesCore(base, deps);

  assert.equal(deps.calls.written.length, 2);
});

test('🔴 캐시에서 온 값은 다시 쓰지 않는다', async () => {
  const deps = fakeDeps({ cached: [routeResult(), routeResult()] });

  await getRoutesCore(base, deps);

  assert.equal(deps.calls.written.length, 0);
});

test('🔴 하루 상한을 넘으면 resource-exhausted다', async () => {
  const deps = fakeDeps({ usedCount: DAILY_CALL_LIMIT + 1 });

  await assert.rejects(() => getRoutesCore(base, deps), { code: 'resource-exhausted' });
});

test('상한 직전까지는 통과한다', async () => {
  const deps = fakeDeps({ usedCount: DAILY_CALL_LIMIT });

  const { routes } = await getRoutesCore(base, deps);

  assert.equal(routes.length, 2);
});

// ── 동시성 ────────────────────────────────────────────────────────

test(`🔴 동시 호출은 ${CONCURRENCY}개까지만 (전원 경로라 8명이면 8콜이 한꺼번에 나간다)`, async () => {
  // 카카오는 한꺼번에 받으면 429로 거부하고, 어댑터가 throw하므로 조회 전체가 실패한다.
  const many = Array.from({ length: 8 }, (_, i) => member(`u${i}`));
  const deps = fakeDeps({
    members: many,
    memberUids: many.map((m) => m.uid),
  });

  // 호출자도 그 방 멤버여야 한다 — alice를 그대로 두면 permission-denied에 걸린다.
  await getRoutesCore(
    { ...base, callerUid: 'u0', uids: many.map((m) => m.uid) },
    deps,
  );

  assert.equal(deps.calls.route.length, 8);
  assert.ok(
    deps.calls.maxConcurrent <= CONCURRENCY,
    `동시 ${deps.calls.maxConcurrent}개가 나갔다`,
  );
});

// ── 제외 ──────────────────────────────────────────────────────────

test('좌표가 없는 사람은 사유와 함께 빠지고, 콜도 안 나간다', async () => {
  const deps = fakeDeps({
    members: [member('alice'), { uid: 'bob', lat: null, lng: null }],
  });

  const { routes, excluded } = await getRoutesCore(base, deps);

  assert.deepEqual(
    routes.map((r) => r.uid),
    ['alice'],
  );
  assert.deepEqual(excluded, [{ uid: 'bob', reason: 'noCoordinates' }]);
  assert.equal(deps.calls.route.length, 1);
});

test('대상이 아무도 없으면 콜 없이 빈 결과다', async () => {
  const deps = fakeDeps({
    members: [{ uid: 'alice', lat: null, lng: null }],
    memberUids: ['alice'],
  });

  const { routes, excluded } = await getRoutesCore({ ...base, uids: ['alice'] }, deps);

  assert.deepEqual(routes, []);
  assert.equal(excluded.length, 1);
  assert.equal(deps.calls.route.length, 0);
  assert.equal(deps.calls.charge, 0);
});

test('🔴 경로가 없는 사람만 빠진다 (나머지 선은 그대로 그린다)', async () => {
  const deps = fakeDeps({
    routeImpl: async (from) =>
      from.lat === 37.4979 ? { ok: false, reason: 'noRoute' } : routeResult(),
  });
  deps.readParticipants = async () => [member('alice'), member('bob', { lat: 37.6 })];

  const { routes, excluded } = await getRoutesCore(base, deps);

  assert.deepEqual(
    routes.map((r) => r.uid),
    ['bob'],
  );
  assert.deepEqual(excluded, [{ uid: 'alice', reason: 'noRoute' }]);
});

test('실패한 칸은 캐시에 넣지 않는다 (일시 장애를 TTL 내내 물고 있게 된다)', async () => {
  const deps = fakeDeps({ routeImpl: async () => ({ ok: false, reason: 'noRoute' }) });

  await getRoutesCore(base, deps);

  assert.equal(deps.calls.written.length, 0);
});

test('🔴 쿼터 소진은 그대로 올린다 (한 사람만 빠지면 원인을 못 찾는다)', async () => {
  const deps = fakeDeps({
    routeImpl: async () => {
      throw Object.assign(new Error('limit'), { kind: 'limitExceeded' });
    },
  });

  await assert.rejects(() => getRoutesCore(base, deps), { kind: 'limitExceeded' });
});

test('일시 장애(timeout)는 그 사람만 경로가 없는 것으로 낮춘다', async () => {
  const deps = fakeDeps({
    routeImpl: async (from) => {
      if (from.lat === 37.4979) throw Object.assign(new Error('slow'), { kind: 'timeout' });
      return routeResult();
    },
  });
  deps.readParticipants = async () => [member('alice'), member('bob', { lat: 37.6 })];

  const { routes, excluded } = await getRoutesCore(base, deps);

  assert.deepEqual(
    routes.map((r) => r.uid),
    ['bob'],
  );
  assert.deepEqual(excluded, [{ uid: 'alice', reason: 'noRoute' }]);
});

// ── 교통수단 ──────────────────────────────────────────────────────

test('🔴 사람마다 자기 교통수단으로 조회한다', async () => {
  // 경로가 참여자별 (좌표 + 수단)에 묶이는 이유다 — 같은 목적지라도 답이 다르다.
  const deps = fakeDeps({
    members: [
      member('alice', { transportMode: 'car' }),
      member('bob', { transportMode: 'publicTransit', lat: 37.6 }),
    ],
  });

  const { routes } = await getRoutesCore(base, deps);

  assert.deepEqual(
    deps.calls.route.map((call) => call.options.mode),
    ['car', 'publicTransit'],
  );
  assert.deepEqual(
    routes.map((r) => r.mode),
    ['car', 'publicTransit'],
  );
});

test('도착 좌표는 전원에게 같다', async () => {
  const deps = fakeDeps();

  await getRoutesCore(base, deps);

  for (const call of deps.calls.route) {
    assert.deepEqual(call.to, MIDPOINT);
  }
});

// ── 방 밖 조회 — getAdhocRoutesCore (장소검색 탭 결과) ─────────────────
//
// 방과 다른 것은 **입구뿐**이다: 출발지가 요청에 실려 오고, 권한 검사가 없고, 상한이
// 전역이다. 조회·캐시·제외 규칙은 위에서 이미 덮인 같은 코드(measureRoutes)를 지난다.

const adhocOrigins = [
  { uid: '0', lat: 37.4979, lng: 127.0276 },
  { uid: '1', lat: 37.5, lng: 127.03, transportMode: 'car' },
];

test('🔴 방도 로그인도 없이 좌표만으로 경로가 나온다', async () => {
  const deps = fakeDeps();

  const { routes } = await getAdhocRoutesCore({ origins: adhocOrigins, to: MIDPOINT }, deps);

  assert.deepEqual(
    routes.map((r) => r.uid),
    ['0', '1'],
  );
  // 보낸 교통수단을 그대로 쓴다 — 방 밖 기본은 대중교통이다.
  assert.deepEqual(
    deps.calls.route.map((call) => call.options.mode),
    ['publicTransit', 'car'],
  );
  // 방 문서는 읽지도 않는다.
  assert.equal(deps.calls.charge, 0);
});

test('🔴 방 밖 조회는 전역 카운터를 깎는다 — 방 상한과 섞이지 않는다', async () => {
  const deps = fakeDeps();

  await getAdhocRoutesCore({ origins: adhocOrigins, to: MIDPOINT }, deps);

  assert.equal(deps.calls.adhocCharge, 1);
  assert.equal(deps.calls.charge, 0);
});

test('🔴 방 밖도 캐시가 다 맞으면 콜도 상한도 0이다', async () => {
  const deps = fakeDeps({ cached: [routeResult(1800), routeResult(2100)] });

  const { routes } = await getAdhocRoutesCore({ origins: adhocOrigins, to: MIDPOINT }, deps);

  assert.equal(routes.length, 2);
  assert.equal(deps.calls.route.length, 0);
  assert.equal(deps.calls.adhocCharge, 0);
});

test('전역 하루 상한을 넘으면 resource-exhausted다', async () => {
  const deps = fakeDeps({ usedCount: ADHOC_DAILY_CALL_LIMIT + 1 });

  await assert.rejects(
    () => getAdhocRoutesCore({ origins: adhocOrigins, to: MIDPOINT }, deps),
    { code: 'resource-exhausted' },
  );
});

test('출발지가 비었거나 좌표가 없으면 invalid-argument다', async () => {
  for (const origins of [[], undefined, [{ uid: '0', lat: '37.5', lng: 127.0 }]]) {
    await assert.rejects(
      () => getAdhocRoutesCore({ origins, to: MIDPOINT }, fakeDeps()),
      { code: 'invalid-argument' },
    );
  }
});

test('방 밖에서도 도착 좌표는 필요하다', async () => {
  await assert.rejects(
    () => getAdhocRoutesCore({ origins: adhocOrigins, to: null }, fakeDeps()),
    { code: 'invalid-argument' },
  );
});
