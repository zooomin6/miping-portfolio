import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  USAGE_EVENTS,
  MAX_EVENTS_PER_CALL,
  hashRoomId,
  sanitizeEvents,
  logUsageEventsCore,
  isUsageEventsEnabled,
  resetUsageEventsCache,
  UsageEventsError,
} from './usage_events.js';
import { RateLimitError } from './rate_limit.js';

const SALT = 'test-salt';
// 2026-11-30 12:00 KST = 03:00 UTC
const NOW = Date.UTC(2026, 10, 30, 3, 0, 0);

const base = (events, overrides = {}) => ({
  session: 'a1b2c3d4e5f60718',
  platform: 'ios',
  build: 11,
  events,
  ...overrides,
});
const ev = (overrides = {}) => ({ name: 'result_share', params: {}, atMillis: NOW, ...overrides });

describe('USAGE_EVENTS', () => {
  test('40개 이름이 모두 있다', () => {
    assert.equal(Object.keys(USAGE_EVENTS).length, 40);
    for (const name of ['login', 'midpoint_calc', 'meeting_set', 'route_card_tap', 'tab_switch', 'account_delete', 'install_open', 'first_link']) {
      assert.ok(USAGE_EVENTS[name], name);
      assert.equal(typeof USAGE_EVENTS[name].description, 'string');
      assert.ok(Array.isArray(USAGE_EVENTS[name].params));
    }
  });
});

describe('hashRoomId', () => {
  test('같은 입력은 같은 12자 값, 다른 salt는 다른 값, 원문은 없다', () => {
    const a = hashRoomId('room-abc', SALT);
    assert.equal(a, hashRoomId('room-abc', SALT));
    assert.match(a, /^[a-f0-9]{12}$/);
    assert.notEqual(a, hashRoomId('room-abc', 'other'));
    assert.ok(!a.includes('room'));
  });

  test('문자열이 아니거나 빈 값이면 null', () => {
    assert.equal(hashRoomId('', SALT), null);
    assert.equal(hashRoomId(undefined, SALT), null);
    assert.equal(hashRoomId(123, SALT), null);
  });
});

describe('sanitizeEvents', () => {
  test('정상 1건은 Row 모양으로', () => {
    const { rows, dropped } = sanitizeEvents(
      base([ev({ name: 'candidate_vote', params: { rank: 2 }, roomId: 'room-1' })]),
      { nowMs: NOW, salt: SALT },
    );
    assert.equal(dropped, 0);
    assert.deepEqual(rows, [{
      date: '2026-11-30',
      atMillis: NOW,
      event: 'candidate_vote',
      room: hashRoomId('room-1', SALT),
      session: 'a1b2c3d4e5f60718',
      platform: 'ios',
      build: 11,
      params: { rank: 2 },
    }]);
  });

  test('roomId가 없으면 room은 null', () => {
    const { rows } = sanitizeEvents(base([ev()]), { nowMs: NOW, salt: SALT });
    assert.equal(rows[0].room, null);
  });

  test('허용 밖 이벤트·키·값은 그 건만 버린다', () => {
    const bad = [
      ev({ name: 'unknown_event' }),
      ev({ name: 'candidate_vote', params: { rank: 1, extra: 1 } }),
      ev({ name: 'room_join', params: { via: 'a'.repeat(33) } }),
      ev({ name: 'room_join', params: { via: 'Link' } }),
      ev({ name: 'candidate_vote', params: { rank: 1001 } }),
      ev({ name: 'candidate_vote', params: { rank: 1.5 } }),
      ev({ name: 'candidate_vote', params: { rank: { a: 1 } } }),
    ];
    const { rows, dropped } = sanitizeEvents(base([...bad, ev()]), { nowMs: NOW, salt: SALT });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event, 'result_share');
    assert.equal(dropped, bad.length);
  });

  test("midpoint_calc의 outcome 'resource-exhausted'와 install_open의 source 'google-play'는 받는다", () => {
    const { rows } = sanitizeEvents(base([
      ev({ name: 'midpoint_calc', params: { where: 'room', outcome: 'resource-exhausted' } }),
      ev({ name: 'install_open', params: { source: 'google-play', medium: 'organic' } }),
      ev({ name: 'attend_toggle', params: { on: true } }),
    ]), { nowMs: NOW, salt: SALT });
    assert.equal(rows.length, 3);
  });

  test('24시간 넘게 어긋난 시각은 수신 시각으로', () => {
    const future = NOW + 3 * 24 * 3600 * 1000;
    const { rows } = sanitizeEvents(base([ev({ atMillis: future }), ev({ atMillis: NOW - 3600 * 1000 })]), { nowMs: NOW, salt: SALT });
    assert.equal(rows[0].atMillis, NOW);
    assert.equal(rows[0].date, '2026-11-30');
    assert.equal(rows[1].atMillis, NOW - 3600 * 1000);
  });

  test('시각이 숫자가 아니면 수신 시각으로', () => {
    const { rows } = sanitizeEvents(base([ev({ atMillis: 'x' })]), { nowMs: NOW, salt: SALT });
    assert.equal(rows[0].atMillis, NOW);
  });

  test('KST 자정 경계', () => {
    const before = Date.UTC(2026, 10, 29, 14, 59, 59); // 11-29 23:59:59 KST
    const after = Date.UTC(2026, 10, 29, 15, 0, 0); // 11-30 00:00:00 KST
    const { rows } = sanitizeEvents(base([ev({ atMillis: before }), ev({ atMillis: after })]), { nowMs: after, salt: SALT });
    assert.deepEqual(rows.map((r) => r.date), ['2026-11-29', '2026-11-30']);
  });

  test('51건이면 앞 50건만, 나머지는 dropped', () => {
    const many = Array.from({ length: MAX_EVENTS_PER_CALL + 1 }, () => ev());
    const { rows, dropped } = sanitizeEvents(base(many), { nowMs: NOW, salt: SALT });
    assert.equal(rows.length, 50);
    assert.equal(dropped, 1);
  });

  test('잘못된 session·platform·build면 전체를 버린다', () => {
    for (const bad of [
      { session: 'XYZ' },
      { session: 'a1b2-c3d4-e5f6' },
      { platform: 'web' },
      { build: 0 },
      { build: 1.5 },
      { build: '11' },
    ]) {
      const { rows } = sanitizeEvents(base([ev()], bad), { nowMs: NOW, salt: SALT });
      assert.deepEqual(rows, [], JSON.stringify(bad));
    }
  });

  test('events가 배열이 아니거나 입력이 없으면 빈 결과', () => {
    assert.deepEqual(sanitizeEvents({}, { nowMs: NOW, salt: SALT }).rows, []);
    assert.deepEqual(sanitizeEvents(null, { nowMs: NOW, salt: SALT }).rows, []);
    assert.deepEqual(sanitizeEvents(base('x'), { nowMs: NOW, salt: SALT }).rows, []);
  });
});

describe('logUsageEventsCore', () => {
  const valid = base([ev(), ev({ name: 'candidate_vote', params: { rank: 1 }, roomId: 'r1' })]);

  function fakeDeps(overrides = {}) {
    const calls = { charge: [], write: [], enabled: 0 };
    const deps = {
      calls,
      salt: SALT,
      nowMs: NOW,
      enabled: async () => { calls.enabled++; return true; },
      isUnlimited: async () => false,
      charge: async (args) => { calls.charge.push(args); },
      write: async (rows) => { calls.write.push(rows); },
      ...overrides,
    };
    return deps;
  }

  test('정상이면 유효 건수만큼 차감하고 한 번 쓴다', async () => {
    const deps = fakeDeps();
    const out = await logUsageEventsCore({ data: valid, principal: 'guest_x', uid: undefined }, deps);
    assert.deepEqual(out, { accepted: 2 });
    assert.deepEqual(deps.calls.charge, [{ principal: 'guest_x', dateKey: '2026-11-30', cost: 2 }]);
    assert.equal(deps.calls.write.length, 1);
    assert.equal(deps.calls.write[0].length, 2);
  });

  test('스위치가 꺼져 있으면 차감·쓰기 0', async () => {
    const deps = fakeDeps({ enabled: async () => false });
    assert.deepEqual(await logUsageEventsCore({ data: valid, principal: 'p' }, deps), { accepted: 0 });
    assert.equal(deps.calls.charge.length, 0);
    assert.equal(deps.calls.write.length, 0);
  });

  test('개발자 계정 기록은 버린다', async () => {
    const deps = fakeDeps({ isUnlimited: async (uid) => uid === 'dev' });
    assert.deepEqual(await logUsageEventsCore({ data: valid, principal: 'auth_x', uid: 'dev' }, deps), { accepted: 0 });
    assert.equal(deps.calls.write.length, 0);
  });

  test('한도를 넘으면(RateLimitError) 오류 없이 0건', async () => {
    const deps = fakeDeps({ charge: async () => { throw new RateLimitError('많음'); } });
    assert.deepEqual(await logUsageEventsCore({ data: valid, principal: 'p' }, deps), { accepted: 0 });
    assert.equal(deps.calls.write.length, 0);
  });

  test('전부 무효면 스위치도 읽지 않고 차감 0', async () => {
    const deps = fakeDeps();
    assert.deepEqual(await logUsageEventsCore({ data: {}, principal: 'p' }, deps), { accepted: 0 });
    assert.equal(deps.calls.enabled, 0);
    assert.equal(deps.calls.charge.length, 0);
  });

  test('저장이 실패하면 차감을 되돌리고 unavailable로 던진다(앱이 다시 보낸다)', async () => {
    const refunds = [];
    const deps = fakeDeps({
      write: async () => { throw new Error('firestore down'); },
      refund: async (args) => { refunds.push(args); },
    });
    await assert.rejects(
      () => logUsageEventsCore({ data: valid, principal: 'guest_x' }, deps),
      (error) => error instanceof UsageEventsError && error.code === 'unavailable',
    );
    assert.deepEqual(refunds, [{ principal: 'guest_x', dateKey: '2026-11-30', cost: 2 }]);
  });

  test('한도 밖 오류가 아닌 차감 실패도 unavailable로 던진다', async () => {
    const deps = fakeDeps({ charge: async () => { throw new Error('contention'); } });
    await assert.rejects(
      () => logUsageEventsCore({ data: valid, principal: 'p' }, deps),
      (error) => error instanceof UsageEventsError && error.code === 'unavailable',
    );
    assert.equal(deps.calls.write.length, 0);
  });

  test('salt가 비어 있으면 쓰지 않는다', async () => {
    const deps = fakeDeps({ salt: '' });
    assert.deepEqual(await logUsageEventsCore({ data: valid, principal: 'p' }, deps), { accepted: 0 });
    assert.equal(deps.calls.write.length, 0);
  });
});

describe('isUsageEventsEnabled', () => {
  const fakeDb = (get) => ({ collection: () => ({ doc: () => ({ get }) }) });

  test('enabled === true일 때만 켜짐, 5분 캐시', async () => {
    resetUsageEventsCache();
    let reads = 0;
    const db = fakeDb(async () => { reads++; return { exists: true, data: () => ({ enabled: true }) }; });
    assert.equal(await isUsageEventsEnabled(db, { nowMs: 0 }), true);
    assert.equal(await isUsageEventsEnabled(db, { nowMs: 60_000 }), true);
    assert.equal(reads, 1);
  });

  test('문서가 없으면 꺼짐', async () => {
    resetUsageEventsCache();
    assert.equal(await isUsageEventsEnabled(fakeDb(async () => ({ exists: false, data: () => undefined })), { nowMs: 0 }), false);
  });

  test('읽기 실패면 꺼짐이고 캐시하지 않는다', async () => {
    resetUsageEventsCache();
    let fail = true;
    const db = fakeDb(async () => {
      if (fail) throw new Error('offline');
      return { exists: true, data: () => ({ enabled: true }) };
    });
    assert.equal(await isUsageEventsEnabled(db, { nowMs: 0 }), false);
    fail = false;
    assert.equal(await isUsageEventsEnabled(db, { nowMs: 1 }), true);
  });
});
