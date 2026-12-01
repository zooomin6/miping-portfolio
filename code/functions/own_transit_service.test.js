import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildNetwork } from './tools/transit_network.mjs';
import { OWN_TRANSIT, OWN_TRANSIT_LONG, loadTransitNetwork, ownTransitFrom, readNetworkFile } from './own_transit.js';
import { overlayTrunk } from './trunk.js';
import {
  ALTERNATIVE_KINDS, FEWEST_TRANSFERS_PENALTY_SEC, OWN_TRANSIT_ENABLED, departAtMillisOf, otherRoutesOf, ownRouteOf, ownTravelTable, ownTravelTimeAdapter,
  rideKeyOf, routeLegOf, screenCoverage, stationLabel, transitInfoOf, transitSlotFor, usesTrunk,
} from './own_transit_service.js';

// 작은 노선망: 1호선 S1─S2─S4(위도 37.50, 동서), 구간 120초, 배차 300초, 하루 종일.
const DAYS = ['weekday', 'saturday', 'holiday'];
const allDays = (v) => Object.fromEntries(DAYS.map((d) => [d, Array.from({ length: 24 }, () => v)]));
const P = { S1: { lat: 37.5, lng: 127.0 }, S2: { lat: 37.5, lng: 127.02 }, S4: { lat: 37.5, lng: 127.06 } };
const NAMES = ['S1', 'S2', 'S4'];
const edges = [];
const services = [];
for (let i = 0; i + 1 < NAMES.length; i += 1) {
  for (const [a, b] of [[NAMES[i], NAMES[i + 1]], [NAMES[i + 1], NAMES[i]]]) {
    edges.push({ lineKey: '1호선', from: `subway:${a}`, to: `subway:${b}`, segSec: allDays(120) });
    services.push({ lineKey: '1호선', at: `subway:${a}`, next: `subway:${b}`, headwaySec: allDays(300) });
  }
}
const subway = {
  stops: NAMES.map((n) => ({ key: `subway:${n}`, name: `${n}역`, ...P[n] })),
  lines: [{ lineKey: '1호선', mode: 'subway', name: '1호선', grade: null }],
  edges,
  services,
  speedMps: { bus: allDays(null), subway: allDays(9) },
};
const file = buildNetwork({ subway, seoulBus: { stops: [], lines: [], edges: [], services: [], speedMps: { bus: allDays(5), subway: allDays(null) } } }, { builtAt: '2026-11-07T00:00:00Z', sources: {} });
const net = loadTransitNetwork(file);
const slot = { dayType: 'weekday', hour: 8 };

test('OWN_TRANSIT_ENABLED: 켜서 배포한다', () => {
  assert.equal(OWN_TRANSIT_ENABLED, true);
});

test('screenCoverage: 노선망 1,500 m 밖 대중교통 대상만 outOfCoverage로 옮기고, 자동차·기존 excluded는 그대로', () => {
  const rider = (uid, lat, lng) => ({ uid, lat, lng, transportMode: 'publicTransit' });
  const near = rider('near', 37.5, 127.001); // S1 옆
  const far = rider('far', 37.4, 127.0); // 노선망에서 10 km
  const car = { ...rider('car', 37.4, 127.0), transportMode: 'car' };
  const earlier = { uid: 'x', reason: 'tooFar' };

  const out = screenCoverage({ targets: [near, far, car], excluded: [earlier] }, net);

  assert.deepEqual(out.targets, [near, car]);
  assert.deepEqual(out.excluded, [earlier, { uid: 'far', reason: 'outOfCoverage' }]);
});

test('transitSlotFor: 미래 약속은 약속 시각, 아니면 지금', () => {
  const meetingAtMillis = Date.parse('2026-11-13T18:00:00+09:00'); // 금요일
  const nowMs = Date.parse('2026-11-14T10:30:00+09:00'); // 토요일
  assert.deepEqual(transitSlotFor({ meetingAtMillis, when: { x: 1 }, nowMs }), { dayType: 'weekday', hour: 18 });
  assert.deepEqual(transitSlotFor({ meetingAtMillis: null, when: null, nowMs }), { dayType: 'saturday', hour: 10 });
});

test('transitInfoOf: 노선망 판·규칙 판·시간대를 담는다', () => {
  assert.deepEqual(transitInfoOf(net, slot), { source: 'own', datasetId: net.datasetId, rulesVersion: OWN_TRANSIT.rulesVersion, slot });
});

test('ownTravelTable: 출발지마다 한 번 계산, 자동차는 빠짐', () => {
  let calls = 0;
  const counted = new Proxy(net, { get: (t, k) => { if (k === '_') calls += 1; return t[k]; } }); // ownTransitFrom은 호출마다 network._를 한 번 읽는다
  const origins = [
    { originId: 'a', lat: P.S1.lat, lng: P.S1.lng, transportMode: 'publicTransit' },
    { originId: 'b', lat: P.S4.lat, lng: P.S4.lng, transportMode: 'publicTransit' },
    { originId: 'c', lat: P.S2.lat, lng: P.S2.lng, transportMode: 'car' },
  ];
  const stations = [{ stationId: 'st2', ...P.S2 }, { stationId: 'st4', ...P.S4 }];
  const table = ownTravelTable(counted, { origins, stations, slot });
  assert.equal(calls, 2);
  assert.deepEqual([...table.keys()].sort(), ['a|st2', 'a|st4', 'b|st2', 'b|st4']);
  assert.equal(table.get('a|st4').ok, true);
  assert.ok(table.get('a|st4').durationSec > table.get('a|st2').durationSec);
});

test('ownTravelTimeAdapter: 대중교통은 표, 자동차는 카카오, 표의 실패는 noRoute', async () => {
  const table = new Map([
    ['a|st2', { ok: true, id: 'st2', durationSec: 500, plannedDurationSec: 600, transfers: 1, legs: [] }],
    ['a|st9', { ok: false, id: 'st9', reason: 'noAccess' }],
  ]);
  const idOf = new Map([['37.5,127.02', 'st2'], ['38,128', 'st9'], ['39,129', 'stX']]);
  const stationIdAt = (to) => idOf.get(`${to.lat},${to.lng}`);
  let kakao = 0;
  const kakaoTravelTime = async () => { kakao += 1; return { ok: true, durationSec: 77, transfers: 0, distanceM: 5 }; };
  const travel = ownTravelTimeAdapter(table, stationIdAt, kakaoTravelTime);
  const from = { originId: 'a', lat: 37.5, lng: 127.0, transportMode: 'publicTransit' };

  const ok = await travel(from, { lat: 37.5, lng: 127.02 }, { mode: 'publicTransit', departureTime: 'x' });
  assert.equal(ok.ok, true);
  assert.equal(ok.durationSec, 500);
  assert.equal(ok.transfers, 1);
  assert.ok(ok.distanceM > 1000 && ok.distanceM < 2000); // 직선거리 약 1.8km
  assert.deepEqual(await travel(from, { lat: 38, lng: 128 }, { mode: 'publicTransit' }), { ok: false, reason: 'noRoute' });
  assert.deepEqual(await travel(from, { lat: 39, lng: 129 }, { mode: 'publicTransit' }), { ok: false, reason: 'noRoute' }); // 표에 없는 쌍
  assert.equal(kakao, 0);

  const car = await travel({ ...from, transportMode: 'car' }, { lat: 37.5, lng: 127.02 }, { mode: 'car' });
  assert.equal(car.durationSec, 77);
  assert.equal(kakao, 1);
});

test('departAtMillisOf: 18:00 약속, planned 2,400초 → 17:20', () => {
  const meeting = Date.parse('2026-11-13T18:00:00+09:00');
  assert.equal(departAtMillisOf(meeting, 2400), Date.parse('2026-11-13T17:20:00+09:00'));
});

const stop = (name, lat, lng) => ({ key: `k:${name}`, name, lat, lng });

test('routeLegOf: 걷기 구간은 카카오 걷기 모양', () => {
  const leg = routeLegOf({ mode: 'walk', durationSec: 90, points: [{ lat: 37.5, lng: 127.0 }, { lat: 37.5, lng: 127.001 }] }, net);
  assert.deepEqual(leg, {
    mode: 'walk', durationSec: 90, distanceM: 88, points: [{ lat: 37.5, lng: 127.0 }, { lat: 37.5, lng: 127.001 }],
    line: null, lineType: null, fromStop: null, toStop: null, stopCount: 0, stops: [], vehicles: [], guidance: null,
    waitSec: 0, estimated: false,
  });
});

test('routeLegOf: 지하철 급행은 lineType 급행, 버스는 등급', () => {
  const stops = [stop('성남역', 37.5, 127.0), stop('판교(경기)', 37.5, 127.02), stop('서울역', 37.5, 127.04)];
  const sub = routeLegOf({
    mode: 'subway', lineKey: '1호선:급행', name: '1호선', grade: null, estimated: true, stops, durationSec: 400, waitSec: 100.4, plannedWaitSec: 150, headwaySec: 300,
    points: stops,
  }, net);
  assert.equal(sub.line, '1호선');
  assert.equal(sub.lineType, '급행');
  assert.deepEqual(sub.vehicles, [{ name: '1호선', type: '급행' }]);
  assert.deepEqual(sub.stops, ['성남', '판교(경기)', '서울역']);
  assert.equal(sub.fromStop, '성남');
  assert.equal(sub.toStop, '서울역');
  assert.equal(sub.stopCount, 3);
  assert.equal(sub.distanceM, null);
  assert.equal(sub.guidance, null);
  assert.equal(sub.waitSec, 100);
  assert.equal(sub.estimated, true);
  assert.deepEqual(sub.points, stops.map(({ lat, lng }) => ({ lat, lng })));
  assert.equal(routeLegOf({ ...{ mode: 'subway', lineKey: '1호선', name: '1호선', grade: null, stops, durationSec: 1, waitSec: 0, points: [] } }, net).lineType, null);

  const busStops = [stop('가나역', 37.5, 127.0), stop('다라', 37.5, 127.02)];
  const b = routeLegOf({ mode: 'bus', lineKey: 'b:9', name: '9714', grade: '광역', estimated: false, stops: busStops, durationSec: 300, waitSec: 60, points: [] }, net);
  assert.equal(b.lineType, '광역');
  assert.deepEqual(b.stops, ['가나역', '다라']); // 버스 이름은 그대로
  assert.deepEqual(b.vehicles, [{ name: '9714', type: '광역' }]);
});

test("지하철 역 이름은 끝의 '역'을 떼고 괄호는 둔다", () => {
  assert.equal(stationLabel('성남역', 'subway'), '성남');
  assert.equal(stationLabel('판교(경기)', 'subway'), '판교(경기)');
  assert.equal(stationLabel('서울역', 'subway'), '서울역');
  assert.equal(stationLabel('성남역', 'bus'), '성남역');
});

test('ownRouteOf: 구간 시간 합 = durationSec, 실패는 noRoute', () => {
  const [r] = ownTransitFrom(net, { origin: { lat: 37.5, lng: 126.999 }, destinations: [{ id: 'd', lat: 37.5, lng: 127.061 }], slot });
  assert.equal(r.ok, true);
  const route = ownRouteOf(r, net);
  assert.equal(route.ok, true);
  assert.equal(route.durationSec, r.durationSec);
  assert.equal(route.plannedDurationSec, r.plannedDurationSec);
  assert.equal(route.transfers, r.transfers);
  assert.equal(route.distanceM, null);
  assert.equal(route.fareValue, null);
  assert.equal(route.legs.reduce((a, l) => a + l.durationSec, 0), route.durationSec);
  assert.deepEqual(route.legs.map((l) => l.mode), r.legs.map((l) => l.mode));
  assert.deepEqual(ownRouteOf({ ok: false, id: 'd', reason: 'noAccess' }, net), { ok: false, reason: 'noRoute' });
  assert.deepEqual(ownRouteOf({ ok: false, id: 'd', reason: 'noRoute' }, net), { ok: false, reason: 'noRoute' });
});

// ── otherRoutesOf: 다른 경로 4가지 ──
// 경도 127.00(O)·127.04(M)·127.08(D)를 위도 37.50에 늘어놓고, 버스 정류장은 각 역 북쪽 50m. 속도는 버스 10m/s·지하철 9m/s.
// 지하철 L1 O→D 직행(느림), L2 O→M, L3 M→D(배차 1200초). 버스 fast M→D(2000m, 배차 60초), slow O→D(40km, 느림).
// 가장 빠름 = L2 + 버스 fast(환승 1), 지하철만 = L2 + L3, 버스만 = slow, 환승 최소 = L1(직행 중 가장 빠름).
const PT = { O: 127.0, M: 127.04, D: 127.08 };
const row = (lng, dLat = 0) => ({ lat: 37.5 + dLat, lng });
const sStop = (n) => ({ key: `subway:${n}`, name: `${n}역`, ...row(PT[n]) });
const bStop = (n) => ({ key: `bus:${n}`, name: `${n}정류장`, ...row(PT[n], 0.00045) });
const sEdge = (lineKey, a, b, sec, headway) => ({ edges: [{ lineKey, from: `subway:${a}`, to: `subway:${b}`, segSec: allDays(sec) }], services: [{ lineKey, at: `subway:${a}`, next: `subway:${b}`, headwaySec: allDays(headway) }] });
const rideNames = (route) => route.legs.filter((l) => l.mode !== 'walk').map((l) => l.line);
const WORLD = { origin: row(PT.O, 0.0002), to: row(PT.D, 0.0002), slot };
const META = { builtAt: '2026-11-07T00:00:00Z', sources: {} };

function altNet({ l1Sec = 2000, slowM = 40000, withFast = true } = {}) {
  const parts = [...(l1Sec ? [sEdge('L1', 'O', 'D', l1Sec, 300)] : []), sEdge('L2', 'O', 'M', 200, 300), sEdge('L3', 'M', 'D', 300, 1200)];
  const subwayData = {
    stops: ['O', 'M', 'D'].map(sStop),
    lines: ['L1', 'L2', 'L3'].map((k) => ({ lineKey: k, mode: 'subway', name: k, grade: null })),
    edges: parts.flatMap((x) => x.edges), services: parts.flatMap((x) => x.services), speedMps: { bus: allDays(null), subway: allDays(9) },
  };
  const bus = {
    stops: ['O', 'M', 'D'].map(bStop),
    lines: [{ lineKey: 'bus:fast', mode: 'bus', name: 'fast', grade: '간선', headwaySec: allDays(60) }, { lineKey: 'bus:R9', mode: 'bus', name: 'slow', grade: '광역', headwaySec: allDays(60) }],
    edges: [...(withFast ? [{ lineKey: 'bus:fast', from: 'bus:M', to: 'bus:D', segM: 2000 }] : []), { lineKey: 'bus:R9', from: 'bus:O', to: 'bus:D', segM: slowM }],
    services: [], speedMps: { bus: allDays(10), subway: allDays(null) },
  };
  return loadTransitNetwork(buildNetwork({ subway: subwayData, seoulBus: bus }, META));
}

test('ALTERNATIVE_KINDS·FEWEST_TRANSFERS_PENALTY_SEC: 고정 값', () => {
  assert.deepEqual(ALTERNATIVE_KINDS, ['fastest', 'subwayOnly', 'busOnly', 'fewestTransfers']);
  assert.equal(FEWEST_TRANSFERS_PENALTY_SEC, 3600);
});

test('otherRoutesOf: 네 가지가 모두 다르면 4장, 꼬리표 하나씩, 순서 고정', () => {
  const cards = otherRoutesOf(altNet(), WORLD);
  assert.deepEqual(cards.map((c) => c.tags), [['fastest'], ['subwayOnly'], ['busOnly'], ['fewestTransfers']]);
  assert.deepEqual(cards.map((c) => rideNames(c.route)), [['L2', 'fast'], ['L2', 'L3'], ['slow'], ['L1']]);
  assert.equal(cards[0].route.ok, true);
});

test('otherRoutesOf: 가장 빠른 길이 지하철만 타면 한 장에 fastest·subwayOnly·fewestTransfers 꼬리표', () => {
  const cards = otherRoutesOf(net, { origin: { lat: 37.5, lng: 126.999 }, to: { lat: 37.5, lng: 127.061 }, slot });
  assert.equal(cards.length, 1); // 버스 없음 → busOnly는 길이 없다
  assert.deepEqual(cards[0].tags, ['fastest', 'subwayOnly', 'fewestTransfers']);
});

test('otherRoutesOf: 걷기만 하는 길이면 한 장, 꼬리표는 fastest 하나(2026-11-27)', () => {
  const cards = otherRoutesOf(net, { origin: { lat: 37.5, lng: 126.999 }, to: { lat: 37.5, lng: 127.002 }, slot });
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].tags, ['fastest']);
  assert.ok(cards[0].route.legs.length > 0);
  assert.ok(cards[0].route.legs.every((l) => l.mode === 'walk'));
});

test('otherRoutesOf: 지하철로 갈 수 없으면 subwayOnly 카드가 없다', () => {
  const busOnlyNet = loadTransitNetwork(buildNetwork({
    seoulBus: {
      stops: [bStop('O'), bStop('D')],
      lines: [{ lineKey: 'bus:R9', mode: 'bus', name: 'slow', grade: '광역', headwaySec: allDays(60) }],
      edges: [{ lineKey: 'bus:R9', from: 'bus:O', to: 'bus:D', segM: 8000 }],
      services: [], speedMps: { bus: allDays(10), subway: allDays(null) },
    },
  }, META));
  const cards = otherRoutesOf(busOnlyNet, WORLD);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].tags, ['fastest', 'busOnly', 'fewestTransfers']);
});

test('otherRoutesOf: 가장 빠름 카드가 가장 짧다', () => {
  const cards = otherRoutesOf(altNet(), WORLD);
  for (const c of cards) assert.ok(c.route.durationSec >= cards[0].route.durationSec, c.tags.join());
});

test('otherRoutesOf: 환승을 더 하고 fastest보다 짧아진 제한 경로는 뺀다', () => {
  // 버스 직행이 기본 계산(시간 + 환승 × 180초)에서 이기지만, 지하철만 L2+L3(환승 1)는 시간이 더 짧다(약 1,143초 대 1,028초).
  const n = altNet({ l1Sec: 0, slowM: 17000, withFast: false });
  const run = (params) => ownTransitFrom(n, { origin: WORLD.origin, destinations: [{ id: 'to', ...WORLD.to }], slot, params })[0];
  const fastest = run(undefined);
  const subwayOnly = run({ modes: 'subway' });
  assert.ok(subwayOnly.durationSec < fastest.durationSec, `${subwayOnly.durationSec} < ${fastest.durationSec}`); // 픽스처 전제
  const cards = otherRoutesOf(n, WORLD);
  assert.ok(!cards.some((c) => c.tags.includes('subwayOnly')));
  for (const c of cards) assert.ok(c.route.durationSec >= cards[0].route.durationSec);
});

test('rideKeyOf: 걷기만 다른 두 길은 같은 길(타는 노선 키 순서가 같음)', () => {
  const walk = (m) => ({ mode: 'walk', durationSec: m, points: [] });
  const ride = (lineKey) => ({ mode: 'subway', lineKey });
  const a = { ok: true, legs: [walk(60), ride('1호선'), walk(30), ride('2호선'), walk(10)] };
  const b = { ok: true, legs: [walk(200), ride('1호선'), ride('2호선')] };
  assert.equal(rideKeyOf(a), rideKeyOf(b));
  assert.notEqual(rideKeyOf(a), rideKeyOf({ ok: true, legs: [ride('2호선'), ride('1호선')] }));
  assert.notEqual(rideKeyOf(a), rideKeyOf({ ok: true, legs: [ride('1호선')] }));
});

// ── vehicles: 같은 정류장 사이를 가는 노선 모두 ──
// 버스 V1→V2: 2413(느림, 고르지 않을 노선)·2014·2224가 같은 두 정류장을 잇는다. 2014가 가장 빠르다(다른 둘은 같은 길이라도 배차 때문에 뒤처짐).
const vStop = (n, lng) => ({ key: `bus:${n}`, name: `${n}정류장`, lat: 37.6, lng });
const vLine = (id, name, grade, headway) => ({ lineKey: `bus:${id}`, mode: 'bus', name, grade, headwaySec: allDays(headway) });
const vEdge = (id) => ({ lineKey: `bus:${id}`, from: 'bus:V1', to: 'bus:V2', segM: 1000 });
const vNet = loadTransitNetwork(buildNetwork({
  seoulBus: {
    stops: [vStop('V1', 127.0), vStop('V2', 127.012)],
    lines: [vLine(100000001, '2413', '간선', 900), vLine(100000002, '2014', '지선', 60), vLine(100000003, '2224', '간선', 900)],
    edges: [vEdge(100000001), vEdge(100000002), vEdge(100000003)],
    services: [], speedMps: { bus: allDays(5), subway: allDays(null) },
  },
}, META));
const vResult = () => ownTransitFrom(vNet, { origin: { lat: 37.6, lng: 126.9995 }, destinations: [{ id: 'd', lat: 37.6, lng: 127.0125 }], slot })[0];

test('ownRouteOf: 같은 두 정류장을 잇는 버스 세 노선이 vehicles에 모두 담기고 고른 노선이 맨 앞', () => {
  const r = vResult();
  const route = ownRouteOf(r, vNet);
  const ride = route.legs.find((l) => l.mode === 'bus');
  assert.equal(ride.line, '2014'); // 배차가 짧은 노선을 계산이 고른다
  assert.deepEqual(ride.vehicles, [{ name: '2014', type: '지선' }, { name: '2224', type: '간선' }, { name: '2413', type: '간선' }]);
});

test('ownRouteOf: vehicles를 더해도 durationSec·구간 수·line·waitSec가 바뀌지 않는다', () => {
  const r = vResult();
  const route = ownRouteOf(r, vNet);
  assert.equal(route.durationSec, r.durationSec);
  assert.equal(route.plannedDurationSec, r.plannedDurationSec);
  assert.equal(route.legs.length, r.legs.length);
  assert.deepEqual(route.legs.map((l) => l.line), r.legs.map((l) => l.name ?? null));
  assert.deepEqual(route.legs.map((l) => l.durationSec), r.legs.map((l) => l.durationSec));
  assert.equal(rideKeyOf(r), 'bus:100000002');
});

test('ownRouteOf: 지하철 구간 vehicles는 그 노선 하나', () => {
  const [r] = ownTransitFrom(net, { origin: { lat: 37.5, lng: 126.999 }, destinations: [{ id: 'd', lat: 37.5, lng: 127.061 }], slot });
  const ride = ownRouteOf(r, net).legs.find((l) => l.mode === 'subway');
  assert.deepEqual(ride.vehicles, [{ name: '1호선', type: null }]);
});

// ── 간선·어림 구간 ──
const trunkSample = JSON.parse(readFileSync(new URL('./testdata/trunk_sample.json', import.meta.url), 'utf8'));
const trunkNet = loadTransitNetwork(overlayTrunk(readNetworkFile(), trunkSample));
const stopOf = (key) => {
  const [, , lat, lng] = trunkSample.stops.find((s) => s[0] === key);
  return { lat, lng };
};
const 계룡 = stopOf('train:gyeryong');
const 용산 = stopOf('train:yongsan');
const 수원 = stopOf('train:suwon');
const far = { lat: 계룡.lat + 0.045, lng: 계룡.lng }; // 계룡역에서 약 5km, 근처에 정류장 없음
const access = { ...OWN_TRANSIT_LONG.access, origin: true };

test('routeLegOf: 간선 구간과 어림 구간', () => {
  const [r] = ownTransitFrom(trunkNet, { origin: far, destinations: [{ id: 'd', ...용산 }], slot: { dayType: 'weekday', hour: 15 }, params: { maxCostSec: 21600, estimateAccess: access } });
  const legs = r.legs.map((l) => routeLegOf(l, trunkNet));
  assert.deepEqual([legs[0].mode, legs[0].estimated, legs[0].line], ['estimate', true, null]);
  assert.deepEqual([legs[0].waitSec, legs[0].stops, legs[0].vehicles], [0, [], []]);
  const train = legs.find((l) => l.mode === 'train');
  assert.deepEqual([train.estimated, train.waitSec, train.lineType, train.fromStop, train.toStop], [true, 600, '일반', '계룡', '용산']);
  assert.deepEqual(train.vehicles, [{ name: train.line, type: '일반' }]);
  assert.equal(usesTrunk(r), true);
});

test('usesTrunk: 수도권 안 경로는 false', () => {
  const [r] = ownTransitFrom(trunkNet, { origin: 수원, destinations: [{ id: 'd', lat: 37.4979, lng: 127.0276 }], slot: { dayType: 'weekday', hour: 15 } });
  assert.equal(r.ok, true);
  assert.equal(usesTrunk(r), false);
  assert.equal(usesTrunk({ ok: false, reason: 'noRoute' }), false);
});
