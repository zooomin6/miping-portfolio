/**
 * delete_account.js 유닛 테스트. 가짜 Firestore를 넣는다 — 에뮬레이터가 필요 없다.
 *
 * 실행: cd functions && npm test
 *
 * 여기서 못 박는 것 넷:
 *   ① 계정은 **맨 마지막에** 지운다      — 먼저 지우면 정리할 권한이 사라진다
 *   ② 내 좌표가 든 계산 결과를 지운다     — basis에 uid와 출발 좌표가 그대로 있다
 *   ③ 결과를 지웠으면 횟수를 돌려준다     — 남은 사람이 다시 찾을 수 있어야 한다
 *   ④ 두 번 불러도 안전하다              — 중간에 실패했을 때 다시 눌러야 한다
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { deleteAccountCore, DeleteAccountError } from './delete_account.js';

const ME = 'kakao_me';
const FRIEND = 'kakao_friend';
const TODAY = '2026-08-24';

/**
 * 최소한의 가짜 Firestore. `leaveRoomCore`도 함께 도므로 그 파일이 쓰는 것까지 갖춘다
 * (`runTransaction`·`recursiveDelete`·문서 단위 `delete`).
 */
function fakeDb(seed = {}) {
  const docs = new Map(Object.entries(seed));
  const deletedTrees = [];

  const idOf = (path) => path.slice(path.lastIndexOf('/') + 1);
  const snapshot = (path) => ({
    id: idOf(path),
    path,
    exists: docs.has(path),
    data: () => docs.get(path),
    ref: makeDoc(path),
  });

  /** 그 컬렉션의 **직계** 문서만. 손자(서브컬렉션)는 제외한다. */
  const childPaths = (base) =>
    [...docs.keys()].filter(
      (path) => path.startsWith(`${base}/`) && !path.slice(base.length + 1).includes('/'),
    );

  const makeDoc = (path) => ({
    id: idOf(path),
    path,
    collection: (name) => makeCollection(`${path}/${name}`),
    get: async () => snapshot(path),
    delete: async () => {
      docs.delete(path);
    },
  });

  const makeCollection = (base) => ({
    path: base,
    doc: (id) => makeDoc(`${base}/${id ?? 'auto'}`),
    get: async () => ({ size: childPaths(base).length, docs: childPaths(base).map(snapshot) }),
    where: (field, _op, value) => ({
      get: async () => {
        const hits = childPaths(base).filter((path) => {
          const stored = docs.get(path)?.[field];
          return Array.isArray(stored) ? stored.includes(value) : stored === value;
        });
        return { size: hits.length, docs: hits.map(snapshot), empty: hits.length === 0 };
      },
    }),
  });

  const applyWrites = (writes) => writes.forEach((write) => write());

  return {
    docs,
    deletedTrees,
    collection: (name) => makeCollection(name),

    batch() {
      const writes = [];
      return {
        set: (ref, value, options) =>
          writes.push(() =>
            docs.set(ref.path, options?.merge ? { ...docs.get(ref.path), ...value } : value),
          ),
        update: (ref, patch) =>
          writes.push(() => docs.set(ref.path, { ...docs.get(ref.path), ...patch })),
        delete: (ref) => writes.push(() => docs.delete(ref.path)),
        commit: async () => applyWrites(writes),
      };
    },

    async runTransaction(update) {
      const writes = [];
      const result = await update({
        get: (target) => target.get(),
        set: (ref, value) => writes.push(() => docs.set(ref.path, { ...value })),
        update: (ref, patch) =>
          writes.push(() => docs.set(ref.path, { ...docs.get(ref.path), ...patch })),
        delete: (ref) => writes.push(() => docs.delete(ref.path)),
      });
      applyWrites(writes);
      return result;
    },

    async recursiveDelete(ref) {
      deletedTrees.push(ref.path);
      for (const path of [...docs.keys()]) {
        if (path === ref.path || path.startsWith(`${ref.path}/`)) docs.delete(path);
      }
    },
  };
}

/** 배선이 넣어 주는 것들. 계정 삭제가 **언제** 불렸는지 관찰한다. */
function wiring(db) {
  const events = [];
  return {
    db,
    events,
    today: () => TODAY,
    deleteAuthUser: async (uid) => {
      // 이 시점에 방 정리가 끝나 있어야 한다 → 남은 방 수를 함께 기록한다.
      const remaining = [...db.docs.keys()].filter(
        (path) => /^rooms\/[^/]+$/.test(path) && (db.docs.get(path).memberUids ?? []).includes(ME),
      ).length;
      events.push({ deletedAuthUser: uid, roomsStillMine: remaining });
    },
  };
}

/** 나와 친구가 든 방 하나 + 내 좌표가 든 계산 결과. */
function roomWithResult({ members = [ME, FRIEND], basisUids = [ME, FRIEND] } = {}) {
  const seed = {
    'rooms/r1': {
      name: '술술술',
      hostUid: ME,
      inviteCode: 'ABC234',
      status: 'VOTING',
      memberUids: members,
    },
    'rooms/r1/midpoint/current': {
      resultId: '1',
      candidates: [{ lat: 37.5, lng: 127.0 }],
      basis: basisUids.map((uid) => ({
        uid,
        lat: 37.5,
        lng: 127.0,
        transportMode: 'publicTransit',
      })),
    },
    'rooms/r1/votes/kakao_me': { candidateIds: ['0'] },
    [`rooms/r1/usage/${TODAY}`]: { midpointCount: 1 },
  };
  for (const uid of members) {
    seed[`rooms/r1/participants/${uid}`] = { nickname: uid, startLat: 37.5, startLng: 127.0 };
  }
  return seed;
}

// ───────────────────────────── 순서 ─────────────────────────────

test('🔴 계정은 방 정리가 끝난 뒤에 지운다', async () => {
  // 먼저 지우면 이 함수가 실패해서 다시 불릴 때 request.auth 가 없어 아무것도 못 한다.
  const db = fakeDb(roomWithResult());
  const deps = wiring(db);

  await deleteAccountCore({ callerUid: ME }, deps);

  assert.deepEqual(deps.events, [{ deletedAuthUser: ME, roomsStillMine: 0 }]);
});

test('로그인 안 했으면 unauthenticated다', async () => {
  await assert.rejects(
    () => deleteAccountCore({ callerUid: undefined }, wiring(fakeDb())),
    (error) => error instanceof DeleteAccountError && error.code === 'unauthenticated',
  );
});

// ───────────────────────── 방에서 빠지기 ─────────────────────────

test('내가 든 방에서 빠지고 내 문서가 사라진다', async () => {
  const db = fakeDb(roomWithResult());

  const result = await deleteAccountCore({ callerUid: ME }, wiring(db));

  assert.equal(result.rooms, 1);
  assert.deepEqual(db.docs.get('rooms/r1').memberUids, [FRIEND]);
  assert.equal(db.docs.has(`rooms/r1/participants/${ME}`), false);
  assert.equal(db.docs.has('rooms/r1/votes/kakao_me'), false);
  // 남은 사람의 문서는 그대로다.
  assert.equal(db.docs.has(`rooms/r1/participants/${FRIEND}`), true);
});

test('내가 마지막 한 명이면 방이 통째로 사라진다', async () => {
  const db = fakeDb(roomWithResult({ members: [ME] }));

  await deleteAccountCore({ callerUid: ME }, wiring(db));

  assert.deepEqual(db.deletedTrees, ['rooms/r1']);
  assert.equal(db.docs.has('rooms/r1'), false);
  // 초대코드 예약도 leaveRoomCore 가 놓아준다.
  assert.equal(db.docs.has('roomInviteCodes/ABC234'), false);
});

test('여러 방에 들어 있으면 전부 정리한다', async () => {
  const db = fakeDb({
    ...roomWithResult(),
    'rooms/r2': { name: '두번째', hostUid: FRIEND, memberUids: [ME, FRIEND] },
    'rooms/r2/participants/kakao_me': { nickname: '나' },
    'rooms/r3': { name: '남의 방', hostUid: FRIEND, memberUids: [FRIEND] },
  });

  const result = await deleteAccountCore({ callerUid: ME }, wiring(db));

  assert.equal(result.rooms, 2);
  assert.equal(db.docs.has('rooms/r2/participants/kakao_me'), false);
  // 내가 없는 방은 건드리지 않는다.
  assert.deepEqual(db.docs.get('rooms/r3').memberUids, [FRIEND]);
});

// ──────────────────── 계산 결과에 남은 좌표 ────────────────────

test('🔴 내 좌표가 든 계산 결과를 지운다', async () => {
  // basis 에 uid 와 **출발 좌표**가 그대로 있다. 후보의 travelTimes[].uid 에도 남는다 —
  // 필드만 골라 지우면 반쪽 정리가 되므로 문서를 지우고 다시 찾게 한다.
  const db = fakeDb(roomWithResult());

  const result = await deleteAccountCore({ callerUid: ME }, wiring(db));

  assert.equal(result.resultsCleared, 1);
  assert.equal(db.docs.has('rooms/r1/midpoint/current'), false);
  // 표는 사라진 후보의 순번을 가리킨다 → 함께 지운다.
  assert.equal(db.docs.has('rooms/r1/votes/kakao_me'), false);
  // 후보가 없는데 추천이 열려 있으면 안 된다(규칙의 isVotingOpen).
  assert.equal(db.docs.get('rooms/r1').status, 'WAITING');
});

test('🔴 결과를 지웠으면 오늘 계산 횟수를 돌려준다', async () => {
  // 안 돌려주면 남은 사람은 결과도 없고 다시 찾을 수도 없는 방에 갇힌다.
  const db = fakeDb(roomWithResult());

  await deleteAccountCore({ callerUid: ME }, wiring(db));

  assert.equal(db.docs.get(`rooms/r1/usage/${TODAY}`).midpointCount, 0);
});

test('내 좌표가 없는 결과는 건드리지 않는다', async () => {
  // 내가 참석하지 않은 채로 계산된 결과다 — 남은 사람들의 후보를 지울 이유가 없다.
  const db = fakeDb(roomWithResult({ basisUids: [FRIEND] }));

  const result = await deleteAccountCore({ callerUid: ME }, wiring(db));

  assert.equal(result.resultsCleared, 0);
  assert.equal(db.docs.has('rooms/r1/midpoint/current'), true);
  assert.equal(db.docs.get('rooms/r1').status, 'VOTING');
  assert.equal(db.docs.get(`rooms/r1/usage/${TODAY}`).midpointCount, 1);
});

test('계산 결과가 아예 없는 방도 정상 처리한다', async () => {
  const db = fakeDb({
    'rooms/r1': { name: '술술술', hostUid: ME, memberUids: [ME, FRIEND] },
    'rooms/r1/participants/kakao_me': { nickname: '나' },
  });

  const result = await deleteAccountCore({ callerUid: ME }, wiring(db));

  assert.equal(result.resultsCleared, 0);
  assert.equal(db.docs.has('rooms/r1/participants/kakao_me'), false);
});

// ───────────────────────────── 멱등성 ─────────────────────────────

test('🔴 두 번 불러도 안전하다', async () => {
  // 중간에 실패했을 때 앱이 다시 눌러야 한다 — 두 번째 호출이 터지면 복구 경로가 없다.
  const db = fakeDb(roomWithResult());
  const deps = wiring(db);

  await deleteAccountCore({ callerUid: ME }, deps);
  const second = await deleteAccountCore({ callerUid: ME }, deps);

  assert.equal(second.rooms, 0, '이미 다 나왔으므로 정리할 방이 없다');
  assert.equal(second.resultsCleared, 0);
  assert.equal(deps.events.length, 2, '계정 삭제는 다시 시도된다(이미 없으면 배선이 삼킨다)');
});
