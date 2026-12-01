import test from 'node:test';
import assert from 'node:assert/strict';
import { slotOf, dayTypeOfDate, serviceDayTypeOf, serviceDaySec, slotKey } from './transit_slot.js';

test('slotOf: KST 요일 종류와 시', () => {
  assert.deepEqual(slotOf(Date.parse('2026-10-28T12:38:02Z')), { dayType: 'weekday', hour: 21 }); // 수 21:38
  assert.deepEqual(slotOf(Date.parse('2026-10-31T02:00:00Z')), { dayType: 'saturday', hour: 11 }); // 토 11:00
  assert.equal(slotOf(Date.parse('2026-12-25T03:00:00Z')).dayType, 'holiday'); // 성탄절(금)
});
test('slotOf: 0~3시는 전날 요일 종류(운행일)', () => {
  assert.deepEqual(slotOf(Date.parse('2026-10-30T15:30:00Z')), { dayType: 'weekday', hour: 0 }); // 토 00:30 → 금요일 운행
  assert.deepEqual(slotOf(Date.parse('2026-10-31T19:00:00Z')), { dayType: 'holiday', hour: 4 }); // 일 04:00 → 일요일
});
test('dayTypeOfDate · serviceDayTypeOf · serviceDaySec · slotKey', () => {
  assert.equal(dayTypeOfDate('2026-10-03'), 'holiday'); // 개천절(토)
  assert.equal(dayTypeOfDate('20261010'), 'saturday');
  assert.equal(serviceDayTypeOf('20261031', 1), 'weekday'); // 토 01시 → 금요일 운행
  assert.equal(serviceDaySec(Date.parse('2026-10-30T15:30:00Z')), 86400 + 1800); // 토 00:30 → 금요일 운행일 24:30
  assert.equal(slotKey({ dayType: 'weekday', hour: 8 }), 'weekday:8');
});
test('노동절·제헌절(2026부터 공휴일)과 2027 대체공휴일', () => {
  assert.equal(dayTypeOfDate('2026-05-01'), 'holiday'); // 노동절(금)
  assert.equal(dayTypeOfDate('2027-05-03'), 'holiday'); // 노동절 대체(월)
});
