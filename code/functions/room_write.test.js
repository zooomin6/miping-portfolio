/**
 * room_write.js 유닛 테스트 — **에뮬레이터도 npm install도 필요 없다.**
 *
 * 실행: cd functions && npm test   (Node 22 내장 node:test)
 *
 * room_write.js가 firebase를 임포트하지 않기 때문에 **입장·정원·초대코드 규칙까지**
 * 여기서 검증된다(leave_room.test.js가 지켜온 성질).
 *
 * 여기서 못 박는 것 넷:
 *   ① 초대코드가 없으면 못 들어온다      — 규칙의 isJoining()이 검사하지 않던 것
 *   ② 코드는 예약 문서로 유일하다        — 겹치면 엉뚱한 방으로 들어가던 것
 *   ③ 지워지는 중인 방에는 못 들어온다   — 새 참여자의 방이 지워지던 경합
 *   ④ 약속 초기화가 서버에서 원자적이다  — 참여자 문서를 본인만 고치게 하려면 필요
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createRoomCore,
  joinRoomByCodeCore,
  setMeetingCore,
  generateInviteCode,
  normalizeInviteCode,
  MAX_MEETING_NAME,
  MAX_NICKNAME,
  MAX_PARTICIPANTS,
  MAX_ROOM_NAME,
} from './room_write.js';

const HOST = 'kakao_host';
const GUEST = 'kakao_guest';
const CODE = 'ABC234';

/**
 * 최소한의 가짜 Firestore. 문서는 경로 문자열을 키로 하는 Map에 담는다
 * (leave_room.test.js의 것을 쿼리·컬렉션 읽기까지 늘린 것).
 *
 * 트랜잭션은 **재시도 없이 한 번만** 돌린다 — 경쟁 자체는 여기서 재현할 수 없고,
 * 트랜잭션을 쓴다는 사실(= 읽고-쓰기가 갈라지지 않는다)만 확인한다.
 */
function fakeDb(seed = {}) {
  const docs = new Map(Object.entries(seed));
  let autoIds = 0;
  let transactions = 0;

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
      (path) =>
        path.startsWith(`${base}/`) && !path.slice(base.length + 1).includes('/'),
    );

  const makeDoc = (path) => ({
    id: idOf(path),
    path,
    collection: (name) => makeCollection(`${path}/${name}`),
    get: async () => snapshot(path),
  });

  const makeCollection = (base) => ({
    path: base,
    doc: (id) => makeDoc(`${base}/${id ?? `auto${(autoIds += 1)}`}`),
    get: async () => ({ docs: childPaths(base).map(snapshot) }),
    where: (field, _op, value) => ({
      limit: () => ({
        get: async () => {
          const hits = childPaths(base).filter(
            (path) => docs.get(path)?.[field] === value,
          );
          return { empty: hits.length === 0, docs: hits.map(snapshot) };
        },
      }),
    }),
  });

  return {
    docs,
    transactions: () => transactions,
    collection: (name) => makeCollection(name),

    async runTransaction(update) {
      transactions += 1;
      const writes = [];
      const result = await update({
        // 문서 ref와 컬렉션 ref가 둘 다 .get()을 가진다 → 그대로 넘긴다.
        get: (target) => target.get(),
        set: (ref, value) => writes.push(() => docs.set(ref.path, { ...value })),
        update: (ref, patch) =>
          writes.push(() => docs.set(ref.path, { ...docs.get(ref.path), ...patch })),
        delete: (ref) => writes.push(() => docs.delete(ref.path)),
      });
      writes.forEach((write) => write());
      return result;
    },
  };
}

/** 배선이 넣어 주는 것들. 타임스탬프는 비교하기 쉬운 상수로 둔다. */
function wiring(db, { code = CODE, now = () => 1_000_000 } = {}) {
  return {
    db,
    now,
    serverTimestamp: () => 'SERVER_TS',
    timestampFromMillis: (ms) => ({ millis: ms }),
    randomCode: () => code,
    // 약속마다 새 값이 나오는지 보려면 고정값이 아니라 순번이어야 한다.
    newMeetingId: () => `meeting-${(meetingIds += 1)}`,
  };
}

let meetingIds = 0;

/** 참여자 [members]가 든 방 하나 + 그 초대코드 예약. */
function roomSeed({
  members = [HOST],
  maxParticipants = MAX_PARTICIPANTS,
  reserve = true,
  extra = {},
} = {}) {
  const seed = {
    'rooms/room1': {
      name: '술술술',
      hostUid: HOST,
      inviteCode: CODE,
      status: 'WAITING',
      maxParticipants,
      memberUids: members,
      ...extra,
    },
  };
  for (const uid of members) {
    seed[`rooms/room1/participants/${uid}`] = { nickname: uid, checked: true };
  }
  if (reserve) seed[`roomInviteCodes/${CODE}`] = { roomId: 'room1' };
  return seed;
}

// ───────────────────────────── 방 만들기 ─────────────────────────────

test('방·방장 참여자·초대코드 예약을 한 트랜잭션으로 만든다', async () => {
  const db = fakeDb();

  const { roomId, inviteCode } = await createRoomCore(
    { name: '  술술술  ', hostNickname: ' 민규 ', callerUid: HOST },
    wiring(db),
  );

  assert.equal(inviteCode, CODE);
  assert.equal(db.transactions(), 1);

  const room = db.docs.get(`rooms/${roomId}`);
  assert.equal(room.name, '술술술'); // 앞뒤 공백은 지운다
  assert.equal(room.hostUid, HOST);
  assert.deepEqual(room.memberUids, [HOST]);
  assert.equal(room.maxParticipants, MAX_PARTICIPANTS);
  assert.equal(room.status, 'WAITING');

  // 예약 문서가 코드의 유일성을 보장한다.
  assert.deepEqual(db.docs.get(`roomInviteCodes/${CODE}`).roomId, roomId);

  const host = db.docs.get(`rooms/${roomId}/participants/${HOST}`);
  assert.equal(host.nickname, '민규');
  // 방에 들어오는 것과 약속 참석은 다른 선택이다.
  assert.equal(host.checked, false);
});

test('🔴 초대코드가 이미 예약돼 있으면 다시 뽑는다', async () => {
  // 겹친 코드를 그냥 쓰면 두 방이 같은 코드를 갖고, 입장이 **엉뚱한 방으로** 간다.
  const db = fakeDb({ 'roomInviteCodes/AAA222': { roomId: 'other' } });
  const codes = ['AAA222', 'BBB333'];

  const { inviteCode } = await createRoomCore(
    { name: '술술술', hostNickname: '민규', callerUid: HOST },
    { ...wiring(db), randomCode: () => codes.shift() },
  );

  assert.equal(inviteCode, 'BBB333');
  assert.equal(db.docs.get('roomInviteCodes/AAA222').roomId, 'other'); // 남의 예약 유지
});

test('계속 겹치면 조용히 넘기지 않고 aborted다', async () => {
  const db = fakeDb({ 'roomInviteCodes/AAA222': { roomId: 'other' } });

  await assert.rejects(
    () =>
      createRoomCore(
        { name: '술술술', hostNickname: '민규', callerUid: HOST },
        { ...wiring(db), randomCode: () => 'AAA222' },
      ),
    { code: 'aborted' },
  );
});

test('방 만들기도 로그인이 필요하다', async () => {
  await assert.rejects(
    () =>
      createRoomCore(
        { name: '술술술', hostNickname: '민규', callerUid: undefined },
        wiring(fakeDb()),
      ),
    { code: 'unauthenticated' },
  );
});

test('이름·닉네임이 비었거나 너무 길면 invalid-argument다', async () => {
  // 🔴 클라이언트에는 길이 제한이 아예 없었다 — 서버가 막는다.
  const bad = [
    { name: '   ', hostNickname: '민규' },
    { name: '술술술', hostNickname: '' },
    { name: 'ㄱ'.repeat(MAX_ROOM_NAME + 1), hostNickname: '민규' },
    { name: '술술술', hostNickname: 'ㄱ'.repeat(MAX_NICKNAME + 1) },
    { name: 42, hostNickname: '민규' },
  ];

  for (const input of bad) {
    await assert.rejects(
      () => createRoomCore({ ...input, callerUid: HOST }, wiring(fakeDb())),
      { code: 'invalid-argument' },
      `${JSON.stringify(input)}는 거부돼야 한다`,
    );
  }
});

// ───────────────────────────── 코드로 입장 ─────────────────────────────

test('예약 문서로 방을 찾아 입장한다', async () => {
  const db = fakeDb(roomSeed());

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.deepEqual(result, { result: 'success', roomId: 'room1' });
  assert.deepEqual(db.docs.get('rooms/room1').memberUids, [HOST, GUEST]);

  const joined = db.docs.get(`rooms/room1/participants/${GUEST}`);
  assert.equal(joined.nickname, '지민');
  assert.equal(joined.checked, false);
  assert.equal(joined.transportMode, 'publicTransit');
});

test('예약 문서가 없는 옛 방은 inviteCode 쿼리로 찾는다', async () => {
  // 예약 문서는 이 변경 이후 만든 방에만 있다 → 옛 방이 입장 불가가 되면 안 된다.
  const db = fakeDb(roomSeed({ reserve: false }));

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.equal(result.result, 'success');
  assert.deepEqual(db.docs.get('rooms/room1').memberUids, [HOST, GUEST]);
});

test('소문자·공백이 섞여도 같은 방으로 본다', async () => {
  const db = fakeDb(roomSeed());

  const result = await joinRoomByCodeCore(
    { inviteCode: ' abc234 ', nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.equal(result.result, 'success');
});

test('없는 코드면 roomNotFound다', async () => {
  const db = fakeDb(roomSeed());

  const result = await joinRoomByCodeCore(
    { inviteCode: 'ZZZZZZ', nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.deepEqual(result, { result: 'roomNotFound', roomId: null });
});

test('코드 모양이 어긋나면 쿼리를 던지기 전에 invalid-argument다', async () => {
  for (const code of ['', 'ABC', 'ABC2345', 'ABC23O', undefined, 123456]) {
    await assert.rejects(
      () =>
        joinRoomByCodeCore(
          { inviteCode: code, nickname: '지민', callerUid: GUEST },
          wiring(fakeDb(roomSeed())),
        ),
      { code: 'invalid-argument' },
      `${code}는 거부돼야 한다`,
    );
  }
});

test('이미 멤버면 alreadyJoined이고 문서를 건드리지 않는다', async () => {
  const db = fakeDb(roomSeed({ members: [HOST, GUEST] }));
  const before = { ...db.docs.get(`rooms/room1/participants/${GUEST}`) };

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '다른이름', callerUid: GUEST },
    wiring(db),
  );

  assert.deepEqual(result, { result: 'alreadyJoined', roomId: 'room1' });
  assert.deepEqual(db.docs.get('rooms/room1').memberUids, [HOST, GUEST]);
  // 닉네임을 덮어쓰지 않는다 — 재입장이 기존 상태를 지우면 안 된다.
  assert.deepEqual(db.docs.get(`rooms/room1/participants/${GUEST}`), before);
});

test('정원이 차면 roomFull이고 아무것도 늘지 않는다', async () => {
  const full = Array.from({ length: MAX_PARTICIPANTS }, (_, i) => `kakao_${i}`);
  const db = fakeDb(roomSeed({ members: full }));

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.deepEqual(result, { result: 'roomFull', roomId: 'room1' });
  assert.equal(db.docs.get('rooms/room1').memberUids.length, MAX_PARTICIPANTS);
  assert.equal(db.docs.has(`rooms/room1/participants/${GUEST}`), false);
});

test('🔴 maxParticipants 필드가 없는 방은 기본 정원으로 본다', async () => {
  // 🔴 **규칙에 있던 같은 그물이 사라졌다**(2026-08-24). 예전에는 firestore.rules의
  // `isJoining()`이 `get('maxParticipants', 6)`으로 이 경우를 받아 줬고, 그 회귀 테스트가
  // rules-test에 있었다. 방 문서 수정을 클라이언트에게 아예 닫으면서 그 그물이 없어졌으니
  // **여기가 유일한 방어선**이다. 이 테스트를 지우면 필드 없는 옛 방의 정원이 무방비가 된다.
  const seed = roomSeed({ members: [HOST] });
  delete seed['rooms/room1'].maxParticipants;
  const db = fakeDb(seed);

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.equal(result.result, 'success');
  assert.equal(db.docs.get('rooms/room1').memberUids.length, 2);
});

test('🔴 maxParticipants가 없고 정원이 찬 방은 거부된다', async () => {
  // 경계를 양쪽에서 잡는다 — 위 테스트만으로는 "정원을 아예 안 보는" 구현도 통과한다.
  const full = Array.from({ length: MAX_PARTICIPANTS }, (_, i) => `kakao_${i}`);
  const seed = roomSeed({ members: full });
  delete seed['rooms/room1'].maxParticipants;
  const db = fakeDb(seed);

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.equal(result.result, 'roomFull');
});

test('방 문서에 박힌 정원이 우선이다 (옛 방은 8명)', async () => {
  // 2026-08-13 이전 방은 문서에 8이 적혀 있어 계속 8명이다.
  const seven = Array.from({ length: 7 }, (_, i) => `kakao_${i}`);
  const db = fakeDb(roomSeed({ members: seven, maxParticipants: 8 }));

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.equal(result.result, 'success');
});

test('🔴 지워지는 중인 방에는 들어가지 않는다', async () => {
  // 마지막 사람이 나가면 leaveRoom이 방을 통째로 지우는데 그 재귀 삭제는 트랜잭션
  // 밖에서 돈다. 그 사이 입장이 성공하면 **새 참여자의 방이 지워진다.**
  const db = fakeDb(roomSeed({ extra: { deleting: true } }));

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.deepEqual(result, { result: 'roomNotFound', roomId: null });
  assert.equal(db.docs.has(`rooms/room1/participants/${GUEST}`), false);
});

test('예약 문서가 가리키는 방이 이미 사라졌으면 roomNotFound다', async () => {
  const db = fakeDb({ [`roomInviteCodes/${CODE}`]: { roomId: 'room1' } });

  const result = await joinRoomByCodeCore(
    { inviteCode: CODE, nickname: '지민', callerUid: GUEST },
    wiring(db),
  );

  assert.deepEqual(result, { result: 'roomNotFound', roomId: null });
});

// ───────────────────────────── 약속 정하기 ─────────────────────────────

test('약속을 저장하고 전원을 미참석으로 되돌린다', async () => {
  const db = fakeDb(roomSeed({ members: [HOST, GUEST] }));

  await setMeetingCore(
    { roomId: 'room1', name: ' 금요일 저녁 ', startsAtMillis: 2_000_000, callerUid: HOST },
    wiring(db),
  );

  const room = db.docs.get('rooms/room1');
  assert.equal(room.meetingName, '금요일 저녁');
  assert.deepEqual(room.meetingAt, { millis: 2_000_000 });
  assert.equal(room.meetingUpdatedAt, 'SERVER_TS');
  // 새 약속은 이전 후보·추천과 다른 판이다.
  assert.equal(room.status, 'WAITING');
  // 🔴 약속 식별자가 붙어야 중간지점 결과가 어느 약속의 것인지 구분된다.
  assert.match(room.meetingId, /^meeting-\d+$/);

  for (const uid of [HOST, GUEST]) {
    assert.equal(db.docs.get(`rooms/room1/participants/${uid}`).checked, false);
  }
  assert.equal(db.transactions(), 1);
});

test('🔴 약속을 다시 정하면 식별자가 새로 발급된다', async () => {
  // 같은 값이 나오면 이전 약속의 중간지점 결과를 현재 것으로 오인한다 —
  // 이 버그가 "같은 조건으로 새 약속을 잡으면 중간지점이 안 나오는" 증상의 뿌리였다.
  const db = fakeDb(roomSeed());
  const call = () =>
    setMeetingCore(
      { roomId: 'room1', name: '금요일 저녁', startsAtMillis: 2_000_000, callerUid: HOST },
      wiring(db),
    );

  await call();
  const first = db.docs.get('rooms/room1').meetingId;
  await call();
  const second = db.docs.get('rooms/room1').meetingId;

  assert.notEqual(first, second);
});

test('약속 초기화는 위치를 지우지 않는다', async () => {
  const db = fakeDb(roomSeed());
  db.docs.set(`rooms/room1/participants/${HOST}`, {
    nickname: '민규',
    startAddress: '강남역',
    startLat: 37.4979,
    startLng: 127.0276,
    checked: true,
  });

  await setMeetingCore(
    { roomId: 'room1', name: '금요일 저녁', startsAtMillis: 2_000_000, callerUid: HOST },
    wiring(db),
  );

  const host = db.docs.get(`rooms/room1/participants/${HOST}`);
  assert.equal(host.startAddress, '강남역');
  assert.equal(host.startLat, 37.4979);
  assert.equal(host.checked, false);
});

test('🔴 방 멤버가 아니면 약속을 정할 수 없다', async () => {
  const db = fakeDb(roomSeed());

  await assert.rejects(
    () =>
      setMeetingCore(
        { roomId: 'room1', name: '금요일 저녁', startsAtMillis: 2_000_000, callerUid: GUEST },
        wiring(db),
      ),
    { code: 'permission-denied' },
  );
});

test('🔴 지워지는 중인 방에는 약속을 정할 수 없다', async () => {
  // 입장과 같은 판단(joinRoomByCode) — 곧 사라질 방에 약속을 쓰면 참여자 초기화까지
  // 헛일이 된다.
  const db = fakeDb(roomSeed({ extra: { deleting: true } }));

  await assert.rejects(
    () =>
      setMeetingCore(
        { roomId: 'room1', name: '금요일 저녁', startsAtMillis: 2_000_000, callerUid: HOST },
        wiring(db),
      ),
    { code: 'not-found' },
  );

  assert.equal(db.docs.get('rooms/room1').meetingName, undefined);
});

test('없는 방이면 not-found다', async () => {
  await assert.rejects(
    () =>
      setMeetingCore(
        { roomId: 'nope', name: '금요일 저녁', startsAtMillis: 2_000_000, callerUid: HOST },
        wiring(fakeDb(roomSeed())),
      ),
    { code: 'not-found' },
  );
});

test('약속 시각이 과거이거나 숫자가 아니면 invalid-argument다', async () => {
  for (const startsAtMillis of [999_999, 1_000_000, undefined, '2026-08-24', NaN]) {
    await assert.rejects(
      () =>
        setMeetingCore(
          { roomId: 'room1', name: '금요일 저녁', startsAtMillis, callerUid: HOST },
          wiring(fakeDb(roomSeed())),
        ),
      { code: 'invalid-argument' },
      `${startsAtMillis}는 거부돼야 한다`,
    );
  }
});

test('약속 이름 길이 제한은 규칙과 같다', async () => {
  await assert.rejects(
    () =>
      setMeetingCore(
        {
          roomId: 'room1',
          name: 'ㄱ'.repeat(MAX_MEETING_NAME + 1),
          startsAtMillis: 2_000_000,
          callerUid: HOST,
        },
        wiring(fakeDb(roomSeed())),
      ),
    { code: 'invalid-argument' },
  );
});

// ───────────────────────────── 초대코드 ─────────────────────────────

test('초대코드는 헷갈리는 글자를 쓰지 않는다', () => {
  // 0/O, 1/I/L이 빠져 있어야 말로 불러줄 수 있다(앱의 invite_code.dart와 같은 집합).
  const code = generateInviteCode(() => 0);
  assert.equal(code.length, 6);
  for (const letter of 'OIL01') {
    assert.equal(generateInviteCode(() => 0).includes(letter), false);
  }
  assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
});

test('초대코드 정규화는 대소문자·공백을 무시한다', () => {
  assert.equal(normalizeInviteCode(' abc234 '), 'ABC234');
  assert.equal(normalizeInviteCode('ABC234'), 'ABC234');
});
