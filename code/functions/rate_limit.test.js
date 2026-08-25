/**
 * rate_limit.js 유닛 테스트. 가짜 Firestore와 가짜 시계를 넣는다.
 *
 * 실행: cd functions && npm test
 *
 * 여기서 못 박는 것: **창 안에서 상한을 넘기면 막고, 창이 지나면 다시 센다.**
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { charge, RateLimitError } from './rate_limit.js';

const UID = 'kakao_1';
const ACTION = 'joinRoomByCode';
const WINDOW_MS = 10 * 60 * 1000;

/** 문서 하나만 다루는 가짜 Firestore(rateLimits/{uid}__{action}). */
function fakeDb() {
  const docs = new Map();
  let transactions = 0;

  const makeDoc = (path) => ({
    path,
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
  });

  return {
    docs,
    transactions: () => transactions,
    collection: (name) => ({ doc: (id) => makeDoc(`${name}/${id}`) }),
    async runTransaction(update) {
      transactions += 1;
      const writes = [];
      const result = await update({
        get: (ref) => ref.get(),
        set: (ref, value) => writes.push(() => docs.set(ref.path, { ...value })),
      });
      writes.forEach((write) => write());
      return result;
    },
  };
}

/** [times]번 부른다. 마지막 호출의 예외를 그대로 던진다. */
async function chargeTimes(times, { db, now, limit = 3 }) {
  for (let index = 0; index < times; index += 1) {
    await charge({ uid: UID, action: ACTION, limit, windowMs: WINDOW_MS }, { db, now });
  }
}

test('상한 안에서는 통과한다', async () => {
  const db = fakeDb();

  await chargeTimes(3, { db, now: () => 1_000 });

  assert.equal(db.docs.get(`rateLimits/${UID}__${ACTION}`).count, 3);
  // 트랜잭션이어야 한다 — 읽고-쓰기가 갈라지면 동시 호출이 함께 통과한다.
  assert.equal(db.transactions(), 3);
});

test('상한을 넘기면 resource-exhausted다', async () => {
  const db = fakeDb();
  await chargeTimes(3, { db, now: () => 1_000 });

  await assert.rejects(
    () => chargeTimes(1, { db, now: () => 1_000 }),
    (error) => error instanceof RateLimitError && error.code === 'resource-exhausted',
  );
});

test('창이 지나면 처음부터 다시 센다', async () => {
  const db = fakeDb();
  await chargeTimes(3, { db, now: () => 1_000 });

  // 창을 딱 넘긴 시점.
  await chargeTimes(3, { db, now: () => 1_000 + WINDOW_MS });

  assert.equal(db.docs.get(`rateLimits/${UID}__${ACTION}`).count, 3);
});

test('창 안에서는 windowStart가 밀리지 않는다', async () => {
  // 밀리면 마지막 호출 기준으로 창이 계속 연장되어 상한이 영원히 안 풀린다.
  const db = fakeDb();
  await chargeTimes(1, { db, now: () => 1_000 });
  await chargeTimes(1, { db, now: () => 1_000 + WINDOW_MS / 2 });

  assert.equal(db.docs.get(`rateLimits/${UID}__${ACTION}`).windowStart, 1_000);
});

test('동작마다 따로 센다', async () => {
  const db = fakeDb();
  await charge(
    { uid: UID, action: 'createRoom', limit: 1, windowMs: WINDOW_MS },
    { db, now: () => 1_000 },
  );

  // 다른 동작의 상한을 깎지 않는다.
  await assert.doesNotReject(() =>
    charge(
      { uid: UID, action: 'joinRoomByCode', limit: 1, windowMs: WINDOW_MS },
      { db, now: () => 1_000 },
    ),
  );
});
