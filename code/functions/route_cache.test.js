/**
 * route_cache.js 유닛 테스트. 가짜 Firestore를 넣어 서버 없이 돈다.
 *
 * 실행: cd functions && npm test
 *
 * 못 박는 것 셋:
 *   ① 넣은 걸 그대로 읽는다 — legs(중첩 배열)가 온전히 왕복해야 선을 다시 그릴 수 있다
 *   ② TTL이 지나면 null   — 대중교통 3시간·자가용 15분
 *   ③ 🔴 계산 캐시와 섞이지 않는다 — 키가 같아도 **컬렉션이 다르다**
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { firestoreRouteCache } from './route_cache.js';
import { travelTimeCacheKey } from './midpoint_cache.js';

const from = { lat: 37.4979, lng: 127.0276 };
const to = { lat: 37.5445, lng: 127.0557 };

/** `collection().doc()`·`getAll`·`batch`만 흉내내는 가짜 Firestore. */
function fakeDb() {
  const store = new Map(); // `${collection}/${id}` → data

  const docRef = (collection, id) => ({
    path: `${collection}/${id}`,
    get key() {
      return `${collection}/${id}`;
    },
  });

  return {
    store,
    collection: (name) => ({ doc: (id) => docRef(name, id) }),
    getAll: async (...refs) =>
      refs.map((ref) => ({
        exists: store.has(ref.key),
        data: () => store.get(ref.key),
      })),
    batch: () => ({
      set(ref, data) {
        store.set(ref.key, data);
      },
      async commit() {},
    }),
  };
}

function routeValue(durationSec = 2100) {
  return {
    ok: true,
    durationSec,
    distanceM: 16972,
    transfers: 2,
    fareValue: 2350,
    legs: [
      {
        mode: 'subway',
        durationSec,
        points: [
          { lat: 37.4981, lng: 127.0281 },
          { lat: 37.5045, lng: 127.0249 },
        ],
      },
    ],
  };
}

const request = { from, to, mode: 'publicTransit' };

test('넣은 경로를 그대로 다시 읽는다 (legs 좌표까지)', async () => {
  const db = fakeDb();
  const cache = firestoreRouteCache(db);

  await cache.writeMany([{ request, value: routeValue() }]);
  const [read] = await cache.readMany([request]);

  assert.equal(read.durationSec, 2100);
  assert.equal(read.fareValue, 2350);
  // 선을 다시 그릴 수 있어야 캐시가 의미 있다.
  assert.deepEqual(read.legs[0].points[0], { lat: 37.4981, lng: 127.0281 });
});

test('없는 값은 null이다', async () => {
  const cache = firestoreRouteCache(fakeDb());

  assert.deepEqual(await cache.readMany([request]), [null]);
});

test('빈 요청은 조회하지 않는다', async () => {
  const db = fakeDb();
  let called = false;
  db.getAll = async () => {
    called = true;
    return [];
  };

  assert.deepEqual(await firestoreRouteCache(db).readMany([]), []);
  assert.equal(called, false);
});

test('🔴 TTL이 지나면 null이다 (대중교통 3시간)', async () => {
  const db = fakeDb();
  let nowMs = 1_000_000;
  const cache = firestoreRouteCache(db, { now: () => nowMs });

  await cache.writeMany([{ request, value: routeValue() }]);

  nowMs += 3 * 60 * 60 * 1000 - 1;
  assert.ok((await cache.readMany([request]))[0] != null, '3시간 전엔 살아 있어야 한다');

  nowMs += 2;
  assert.equal((await cache.readMany([request]))[0], null);
});

test('자가용은 대중교통보다 빨리 만료된다 (실시간 교통이라 15분)', async () => {
  const db = fakeDb();
  let nowMs = 1_000_000;
  const cache = firestoreRouteCache(db, { now: () => nowMs });
  const carRequest = { from, to, mode: 'car' };

  await cache.writeMany([{ request: carRequest, value: routeValue() }]);

  nowMs += 16 * 60 * 1000;
  assert.equal((await cache.readMany([carRequest]))[0], null);
});

test('🔴 계산 캐시와 같은 키를 써도 값이 섞이지 않는다 (컬렉션이 다르다)', async () => {
  // 키 규칙을 새로 만들지 않고 travelTimeCacheKey를 재사용하는 근거다 —
  // 규칙이 두 곳에 있으면 한쪽만 고쳐지며 조용히 캐시가 빗나간다.
  const db = fakeDb();
  const cache = firestoreRouteCache(db);
  const key = travelTimeCacheKey(request);

  // 계산 캐시가 같은 키로 "시간만" 담아뒀다고 가정한다.
  db.store.set(`travelTimeCache/${key}`, { durationSec: 9999, computedAt: Date.now() });
  await cache.writeMany([{ request, value: routeValue(2100) }]);

  const [read] = await cache.readMany([request]);

  assert.equal(read.durationSec, 2100);
  assert.equal(db.store.get(`travelTimeCache/${key}`).durationSec, 9999);
  assert.ok(db.store.has(`routeCache/${key}`));
});

test('출발지가 다르면 다른 칸이다', async () => {
  const db = fakeDb();
  const cache = firestoreRouteCache(db);
  const other = { from: { lat: 37.6, lng: 127.1 }, to, mode: 'publicTransit' };

  await cache.writeMany([{ request, value: routeValue(2100) }]);

  assert.equal((await cache.readMany([other]))[0], null);
});

test('교통수단이 다르면 다른 칸이다', async () => {
  const db = fakeDb();
  const cache = firestoreRouteCache(db);

  await cache.writeMany([{ request, value: routeValue(2100) }]);

  assert.equal((await cache.readMany([{ from, to, mode: 'car' }]))[0], null);
});

test('여러 칸을 한 번에 조회한다 (개별 get이면 왕복만 N번이다)', async () => {
  const db = fakeDb();
  let getAllCalls = 0;
  const original = db.getAll;
  db.getAll = async (...refs) => {
    getAllCalls += 1;
    return original(...refs);
  };
  const cache = firestoreRouteCache(db);

  await cache.readMany([request, { from, to, mode: 'car' }]);

  assert.equal(getAllCalls, 1);
});

// ─────────── Firestore TTL (물리적 삭제) ───────────

test('🔴 expiresAt을 Timestamp로 넣는다 (Firestore TTL이 지운다)', async () => {
  // 🔴 `computedAt` + TTL은 *"이 값을 쓸지"* 만 판정하고 문서는 영원히 남는다.
  // 여기 담긴 것은 **실제 이동 경로 좌표**라 물리적으로 지워져야 한다.
  const db = fakeDb();
  const nowMs = 1_700_000_000_000;
  const cache = firestoreRouteCache(db, {
    now: () => nowMs,
    // 배선이 Timestamp.fromMillis 를 넣는다. 여기서는 관찰용 껍데기를 쓴다.
    timestampFromMillis: (ms) => ({ __timestamp: ms }),
  });

  await cache.writeMany([{ request, value: routeValue() }]);

  const stored = [...db.store.values()][0];
  // 대중교통 + 지정 시간 없음 → 3시간(midpoint_cache.js의 TTL_TRANSIT_SEC).
  assert.deepEqual(stored.expiresAt, { __timestamp: nowMs + 3 * 60 * 60 * 1000 });
});

test('🔴 timestampFromMillis를 안 넣으면 expiresAt이 없다 (배선 누락 신호)', async () => {
  // 이 필드가 없으면 TTL 정책이 그 문서를 **조용히 무시한다.** 배선에서 빼먹으면
  // 아무 오류 없이 캐시가 영원히 쌓이므로, 그 상태를 테스트로 못 박아 둔다.
  const db = fakeDb();
  const cache = firestoreRouteCache(db);

  await cache.writeMany([{ request, value: routeValue() }]);

  const stored = [...db.store.values()][0];
  assert.equal('expiresAt' in stored, false);
});

test('자가용은 15분짜리 expiresAt을 받는다 (수단별 TTL을 따른다)', async () => {
  const db = fakeDb();
  const nowMs = 1_700_000_000_000;
  const cache = firestoreRouteCache(db, {
    now: () => nowMs,
    timestampFromMillis: (ms) => ({ __timestamp: ms }),
  });

  await cache.writeMany([
    { request: { from, to, mode: 'car' }, value: routeValue() },
  ]);

  const stored = [...db.store.values()][0];
  assert.deepEqual(stored.expiresAt, { __timestamp: nowMs + 15 * 60 * 1000 });
});
