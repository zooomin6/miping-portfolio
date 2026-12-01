import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildNetwork } from './tools/transit_network.mjs';
import { haversineM } from './geo.js';
import { OWN_TRANSIT, OWN_TRANSIT_LONG, coServingLines, departAtOf, hasEstimatedAccess, hasTransitAccess, loadTransitNetwork, nextDepartures, ownTransitFrom, readNetworkFile } from './own_transit.js';
import { overlayTrunk } from './trunk.js';

// ── 픽스처(손으로 만든 Parsed → buildNetwork) ──
// 1호선: S1─S2─X─S4 (위도 37.50, 동서), 구간 120초, 배차 300초(서쪽 방향은 23시 막차 후).
// 2호선: T1─X─T3─T4 (경도 127.04, 남북), 구간 180초, 배차 600초. X는 두 노선이 묶인 역.
// 버스 143(서울 노선 id 100000143 → 추정 속도 배율 없음): B1→B2 한 방향, segM 1800(속도 5m/s → 360초), 배차 600초. B1은 S4 북쪽 200m.
// 버스 9(R2): B3→B4 한 방향, segM 5000. B3는 S4 북쪽 450m(B1에서 250m).
const DAYS = ['weekday', 'saturday', 'holiday'];
const OPEN = Array.from({ length: 18 }, (_, k) => k + 6); // 06~23시
const hours = (v, hs = OPEN) => Array.from({ length: 24 }, (_, h) => (hs.includes(h) ? v : null));
const allDays = (v, hs) => Object.fromEntries(DAYS.map((d) => [d, hours(v, hs)]));
const M_LAT = 1 / 111195; // 1m 위도
const r6 = (v) => Math.round(v * 1e6) / 1e6; // 파일 좌표는 소수 6자리
const stop = (key, name, lat, lng) => ({ key, name, lat, lng });

const P = {
  S1: { lat: 37.5, lng: 127.0 }, S2: { lat: 37.5, lng: 127.02 }, X: { lat: 37.5, lng: 127.04 }, S4: { lat: 37.5, lng: 127.06 },
  T1: { lat: 37.48, lng: 127.04 }, T3: { lat: 37.52, lng: 127.04 }, T4: { lat: 37.54, lng: 127.04 },
  B1: { lat: r6(37.5 + 200 * M_LAT), lng: 127.06 }, B2: { lat: r6(37.5 + 200 * M_LAT), lng: 127.08 },
  B3: { lat: r6(37.5 + 450 * M_LAT), lng: 127.06 }, B4: { lat: r6(37.5 + 450 * M_LAT), lng: 127.12 },
};
const east = (p, m) => ({ lat: p.lat, lng: p.lng + m / (111195 * Math.cos((p.lat * Math.PI) / 180)) });
const north = (p, m) => ({ lat: p.lat + m * M_LAT, lng: p.lng });

const ONE = ['S1', 'S2', 'X', 'S4'];
const TWO = ['T1', 'X', 'T3', 'T4'];
const sk = (n) => `subway:${n}`;
const S8 = 8 * 3600;
const TWO_SEG = 180; // 2호선 구간 초
const BUS143 = 1800 / 5; // 버스 143 B1→B2 1800m: OWN_TRANSIT.estimatedBusLongLeg.afterM(2000) 이하라 전부 5m/s

function subwayLine(lineKey, names, segSec, headway, westHeadway = headway) {
  const edges = [];
  const services = [];
  for (let i = 0; i + 1 < names.length; i += 1) {
    for (const [a, b, hw] of [[names[i], names[i + 1], headway], [names[i + 1], names[i], westHeadway]]) {
      edges.push({ lineKey, from: sk(a), to: sk(b), segSec: allDays(segSec) });
      services.push({ lineKey, at: sk(a), next: sk(b), headwaySec: hw });
    }
  }
  return { edges, services };
}
const one = subwayLine('1호선', ONE, 120, allDays(300), allDays(300, OPEN.filter((h) => h !== 23)));
const two = subwayLine('2호선', TWO, TWO_SEG, allDays(600));
// S1→S2 동쪽 첫 service에 출발 시각·종착역
one.services[0] = { ...one.services[0], departures: { weekday: [S8, S8 + 300, S8 + 600, S8 + 900], saturday: [S8 + 120, S8 + 720], holiday: [S8 + 120, S8 + 720] }, headsign: 'S4역' };

const speed = (bus, subway) => ({ bus: allDays(bus, [...Array(24).keys()]), subway: allDays(subway, [...Array(24).keys()]) });
const SMALL_SUBWAY = {
  stops: [...ONE, ...TWO.filter((n) => n !== 'X')].map((n) => stop(sk(n), `${n}역`, P[n].lat, P[n].lng)),
  lines: [
    { lineKey: '1호선', mode: 'subway', name: '1호선', grade: null },
    { lineKey: '2호선', mode: 'subway', name: '2호선', grade: null },
  ],
  edges: [...one.edges, ...two.edges],
  services: [...one.services, ...two.services],
  speedMps: speed(null, 9),
};
const SMALL_BUS = {
  stops: ['B1', 'B2', 'B3', 'B4'].map((n) => stop(`bus:${n}`, `${n}정류장`, P[n].lat, P[n].lng)),
  lines: [
    { lineKey: 'bus:100000143', mode: 'bus', name: '143', grade: '간선', headwaySec: allDays(600) },
    { lineKey: 'bus:R2', mode: 'bus', name: '9', grade: '광역', headwaySec: allDays(600) },
  ],
  edges: [
    { lineKey: 'bus:100000143', from: 'bus:B1', to: 'bus:B2', segM: 1800 },
    { lineKey: 'bus:R2', from: 'bus:B3', to: 'bus:B4', segM: 5000 },
  ],
  services: [],
  speedMps: speed(5, null),
};
const META = { builtAt: '2026-11-07T00:00:00Z', sources: {} };
const file = buildNetwork({ subway: SMALL_SUBWAY, seoulBus: SMALL_BUS }, META);
const net = loadTransitNetwork(file);
const at = (hour) => ({ dayType: 'weekday', hour });
const walk = (a, b) => (haversineM(a, b) * OWN_TRANSIT.walkDetour) / OWN_TRANSIT.walkMps;
const W = OWN_TRANSIT.waitRatio; // 순위 시간 기다림 = W × 배차, plannedDurationSec는 배차/2
const run = (origin, dests, hour = 8) => ownTransitFrom(net, { origin, destinations: dests.map((d, i) => ({ id: `d${i}`, ...d })), slot: at(hour) });
const route1 = (origin, dest, hour) => run(origin, [dest], hour)[0];

const nearS1 = east(P.S1, -100);

test('지하철 한 노선: 도보 + 기다림(W × 배차, 안내용은 배차 절반) + 구간 합 + 도보', () => {
  const dest = east(P.S2, 100);
  const r = route1(nearS1, dest);
  assert.equal(r.ok, true);
  assert.deepEqual(r.legs.map((l) => l.mode), ['walk', 'subway', 'walk']);
  assert.equal(r.transfers, 0);
  assert.equal(r.durationSec, Math.round(walk(nearS1, P.S1) + W * 300 + 120 + walk(P.S2, dest)));
  assert.equal(r.plannedDurationSec, Math.round(walk(nearS1, P.S1) + 150 + 120 + walk(P.S2, dest)));
  assert.equal(r.legs[1].waitSec, W * 300);
  assert.equal(r.legs[1].plannedWaitSec, 150);
  assert.equal(r.legs.reduce((a, l) => a + l.durationSec, 0), r.durationSec);
});

test('역 안 환승은 stationTransferSec + 두 번째 노선 기다림이 붙는다', () => {
  const dest = north(P.T3, 100);
  const r = route1(nearS1, dest);
  assert.equal(r.ok, true);
  assert.deepEqual(r.legs.map((l) => l.mode), ['walk', 'subway', 'subway', 'walk']);
  assert.equal(r.transfers, 1);
  const second = r.legs[2];
  assert.equal(second.lineKey, '2호선');
  assert.equal(second.durationSec - TWO_SEG, OWN_TRANSIT.stationTransferSec + W * 600); // 차이 = 180 + W × 배차(0초 환승 아님)
  assert.equal(r.durationSec, Math.round(walk(nearS1, P.S1) + W * 300 + 240 + OWN_TRANSIT.stationTransferSec + W * 600 + TWO_SEG + walk(P.T3, dest)));
  assert.equal(r.plannedDurationSec, Math.round(walk(nearS1, P.S1) + 150 + 240 + OWN_TRANSIT.stationTransferSec + 300 + TWO_SEG + walk(P.T3, dest)));
});

test('여러 후보를 입력 순서대로', () => {
  const rs = run(nearS1, [north(P.T3, 100), { lat: 37.6, lng: 127.0 }, east(P.S2, 100)]);
  assert.deepEqual(rs.map((r) => r.id), ['d0', 'd1', 'd2']);
  assert.deepEqual(rs.map((r) => r.ok), [true, false, true]);
  assert.ok(rs[0].durationSec > rs[2].durationSec);
});

test('정류장이 멀고 도보만도 불가하면 noAccess', () => {
  assert.deepEqual(route1({ lat: 37.4, lng: 127.0 }, east(P.S2, 100)), { ok: false, id: 'd0', reason: 'noAccess' }); // 출발지 쪽
  assert.deepEqual(route1(nearS1, { lat: 37.6, lng: 127.0 }), { ok: false, id: 'd0', reason: 'noAccess' }); // 후보 쪽
});

test('막차 후(3시)·도보만 불가 거리면 noRoute', () => {
  const dest = east(P.X, 100);
  assert.equal(route1(nearS1, dest, 8).ok, true);
  assert.deepEqual(route1(nearS1, dest, 3), { ok: false, id: 'd0', reason: 'noRoute' }); // 다른 시간대로 채우지 않음
});

test('도보만이 빠르면 도보 한 구간', () => {
  const dest = east(P.S1, 200);
  const r = route1(nearS1, dest);
  assert.equal(r.ok, true);
  assert.equal(r.legs.length, 1);
  assert.equal(r.legs[0].mode, 'walk');
  assert.equal(r.transfers, 0);
  assert.equal(r.durationSec, Math.round(walk(nearS1, dest)));
  assert.deepEqual(r.legs[0].points, [nearS1, dest]);
  // 막차 후에도 도보만 거리면 도보
  assert.equal(route1(nearS1, dest, 3).legs[0].mode, 'walk');
});

test('departAtOf: 도착 18:20에 2340초면 17:41', () => {
  assert.equal(departAtOf(Date.parse('2026-11-07T09:20:00Z'), 2340), Date.parse('2026-11-07T08:41:00Z'));
});

test('nextDepartures: afterSec 이후 2개와 종착역, 버스는 []', () => {
  const r = route1(nearS1, east(P.S2, 100));
  const deps = nextDepartures(net, r.legs[1], at(8), S8 + 60);
  assert.deepEqual(deps, [{ sec: S8 + 300, headsign: 'S4역' }, { sec: S8 + 600, headsign: 'S4역' }]);
  assert.equal(nextDepartures(net, r.legs[1], at(8), S8 + 60, 3).length, 3);
  const bus = route1(nearS1, east(P.B2, 100)).legs.find((l) => l.mode === 'bus');
  assert.deepEqual(nextDepartures(net, bus, at(8), S8), []);
});

test('loadTransitNetwork는 경로마다 따로 캐시한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'own-transit-'));
  const other = buildNetwork({ subway: SMALL_SUBWAY }, META);
  const pathA = join(dir, 'a.json');
  const pathB = join(dir, 'b.json');
  writeFileSync(pathA, JSON.stringify(file));
  writeFileSync(pathB, JSON.stringify(other));
  const a = loadTransitNetwork(pathA);
  assert.equal(loadTransitNetwork(pathA), a);
  assert.equal(loadTransitNetwork(pathToFileURL(pathA)), loadTransitNetwork(pathToFileURL(pathA)));
  const b = loadTransitNetwork(pathB);
  assert.notEqual(a, b);
  assert.equal(a.datasetId, file.datasetId);
  assert.equal(b.datasetId, other.datasetId);
  assert.notEqual(a.datasetId, b.datasetId);
  assert.notEqual(loadTransitNetwork(file), a); // 객체 인자는 경로 캐시와 섞이지 않는다
  assert.equal(net.datasetId, file.datasetId);
  assert.deepEqual(net.stopOf('subway:X'), { key: 'subway:X', name: 'X역', lat: P.X.lat, lng: P.X.lng });
});

test('반대 방향이 막차 후면 그 방향으로는 탈 수 없다', () => {
  const nearS4 = east(P.S4, 100);
  const nearS1West = east(P.S1, -100);
  assert.equal(route1(nearS4, nearS1West, 22).ok, true);
  assert.deepEqual(route1(nearS4, nearS1West, 23), { ok: false, id: 'd0', reason: 'noRoute' }); // 서쪽 23시 배차 null
  assert.equal(route1(nearS1West, nearS4, 23).ok, true); // 동쪽은 탄다
  // 중간 역에서 동쪽으로 타고 종점(S4)에서 같은 노선으로 되돌아오는 것도 안 된다(기다림 없이 방향 바꾸기 금지)
  const nearX = north(P.X, 100);
  assert.equal(route1(nearX, nearS1West, 22).ok, true);
  assert.deepEqual(route1(nearX, nearS1West, 23), { ok: false, id: 'd0', reason: 'noRoute' });
});

test('도보 환승은 한 번만 — 걸어서 온 정류장에서 다시 걷지 않는다', () => {
  // S4 하차 → B1(200m) 걷기 → B3(250m) 다시 걷기는 안 된다. S4→B3는 450m라 한 번 걷기로도 못 간다.
  assert.deepEqual(route1(nearS1, east(P.B4, 100)), { ok: false, id: 'd0', reason: 'noRoute' });
  // B3 근처에서 걸어서 접근하면 R2로 간다(노선 자체는 탈 수 있음)
  const r = route1(north(P.B3, 100), east(P.B4, 100));
  assert.equal(r.ok, true);
  assert.equal(r.legs[1].name, '9');
});

test('Leg.estimated는 segM 구간이 있으면 true, Leg.headwaySec는 탈 때 쓴 배차', () => {
  const r = route1(nearS1, east(P.B2, 100));
  const [subway, bus] = r.legs.filter((l) => l.mode !== 'walk');
  assert.equal(subway.estimated, false);
  assert.equal(subway.headwaySec, 300);
  assert.equal(bus.estimated, true);
  assert.equal(bus.headwaySec, 600);
  assert.equal(bus.grade, '간선');
  assert.equal(bus.durationSec, Math.round(W * 600 + BUS143)); // 걸어서 온 정류장이라 환승 시간 없음(서울 노선 id라 속도 배율 없음)
});

test('도보 환승: 300m 안 다른 정류장으로 걸어서 갈아탄다', () => {
  const dest = east(P.B2, 100);
  const r = route1(nearS1, dest);
  assert.equal(r.ok, true);
  assert.deepEqual(r.legs.map((l) => l.mode), ['walk', 'subway', 'walk', 'bus', 'walk']);
  assert.equal(r.transfers, 1);
  assert.deepEqual(r.legs[2].points, [P.S4, P.B1]);
  assert.equal(
    r.durationSec,
    Math.round(walk(nearS1, P.S1) + W * 300 + 360 + walk(P.S4, P.B1) + W * 600 + BUS143 + walk(P.B2, dest)),
  );
  assert.equal(
    r.plannedDurationSec,
    Math.round(walk(nearS1, P.S1) + 150 + 360 + walk(P.S4, P.B1) + 300 + BUS143 + walk(P.B2, dest)),
  );
});

test('legs[].stops에 승차~하차 정류장 이름이 있다', () => {
  const r = route1(nearS1, east(P.B2, 100));
  assert.deepEqual(r.legs[1].stops.map((s) => s.name), ['S1역', 'S2역', 'X역', 'S4역']);
  assert.deepEqual(r.legs[1].stops.map((s) => s.key), ONE.map(sk));
  assert.deepEqual(r.legs[1].points, r.legs[1].stops.map(({ lat, lng }) => ({ lat, lng })));
  assert.deepEqual(r.legs[3].stops.map((s) => s.name), ['B1정류장', 'B2정류장']);
  assert.equal(r.legs[1].name, '1호선');
  assert.equal(r.legs[1].grade, null);
});

test('잘못된 slot은 INVALID_SLOT, 형식 version이 다르면 TRANSIT_NETWORK_VERSION', () => {
  const q = (slot) => () => ownTransitFrom(net, { origin: nearS1, destinations: [{ id: 'd', ...east(P.S2, 100) }], slot });
  assert.throws(q({ dayType: 'sunday', hour: 8 }), /INVALID_SLOT/);
  assert.throws(q({ dayType: 'weekday', hour: 24 }), /INVALID_SLOT/);
  const leg = route1(nearS1, east(P.S2, 100)).legs[1];
  assert.throws(() => nextDepartures(net, leg, { dayType: 'sunday', hour: 8 }, S8), /INVALID_SLOT/);
  assert.throws(() => loadTransitNetwork({ ...file, version: 2 }), /TRANSIT_NETWORK_VERSION/);
});

test('줄이기 3단계 자료: 토·휴 공통 H, 2시간 칸 H, 분 단위 출발 시각, 노선 속도(GTX-A 25m/s)', () => {
  // 측정 버스 R3: C1→C2 휴일 14시 200초·15시 300초 → 2시간 칸 평균 250초(토요일 = 휴일)
  const C1 = { lat: 37.46, lng: 127.0 };
  const C2 = { lat: 37.46, lng: 127.03 };
  const G1 = { lat: 37.56, lng: 127.0 };
  const G2 = { lat: 37.6, lng: 127.0 };
  const weekendSeg = Object.fromEntries(DAYS.map((d) => [d, hours(null).map((_, h) => ({ 14: 200, 15: 300 })[h] ?? null)]));
  const seoulBus = {
    ...SMALL_BUS,
    stops: [...SMALL_BUS.stops, stop('bus:C1', 'C1정류장', C1.lat, C1.lng), stop('bus:C2', 'C2정류장', C2.lat, C2.lng)],
    lines: [...SMALL_BUS.lines, { lineKey: 'bus:R3', mode: 'bus', name: '3', grade: '지선', headwaySec: allDays(600) }],
    edges: [...SMALL_BUS.edges, { lineKey: 'bus:R3', from: 'bus:C1', to: 'bus:C2', segSec: weekendSeg }],
  };
  const subwayFallback = {
    stops: [stop('subway:G1', 'G1역', G1.lat, G1.lng), stop('subway:G2', 'G2역', G2.lat, G2.lng)],
    lines: [{ lineKey: 'GTX-A', mode: 'subway', name: 'GTX-A', grade: null, headwaySec: allDays(600) }],
    edges: [{ lineKey: 'GTX-A', from: 'subway:G1', to: 'subway:G2', segM: 5000 }],
    services: [],
    speedMps: speed(null, null),
  };
  const reduced = buildNetwork({ subway: SMALL_SUBWAY, subwayFallback, seoulBus }, { ...META, reduce: 3 });
  assert.equal(reduced.departureUnitSec, 60);
  const rnet = loadTransitNetwork(reduced);
  const holiday15 = { dayType: 'holiday', hour: 15 };
  const go = (o, dest, slot) => ownTransitFrom(rnet, { origin: o, destinations: [{ id: 'd', ...dest }], slot })[0];

  const [o1, d1] = [east(C1, -100), east(C2, 100)];
  const bus = go(o1, d1, holiday15);
  assert.equal(bus.legs[1].name, '3');
  assert.equal(bus.legs[1].estimated, false);
  assert.equal(bus.durationSec, Math.round(walk(o1, C1) + W * 600 + 250 + walk(C2, d1)));

  const [o2, d2] = [north(G1, -100), north(G2, 100)];
  const gtx = go(o2, d2, holiday15);
  assert.equal(gtx.legs[1].name, 'GTX-A');
  assert.equal(gtx.legs[1].estimated, true);
  assert.equal(gtx.durationSec, Math.round(walk(o2, G1) + W * 600 + 5000 / 25 + walk(G2, d2)));

  const subway = go(nearS1, east(P.S2, 100), { dayType: 'saturday', hour: 8 }).legs[1];
  assert.deepEqual(nextDepartures(rnet, subway, { dayType: 'saturday', hour: 8 }, S8), [{ sec: S8 + 120, headsign: 'S4역' }, { sec: S8 + 720, headsign: 'S4역' }]);
});

test('waitRatio: 순위 시간 기다림 = waitRatio × 배차, plannedDurationSec는 같은 경로를 배차/2로', () => {
  assert.deepEqual( // 2026-11-08 보정값, 광역 1.5는 2026-11-09
    [OWN_TRANSIT.waitRatio, OWN_TRANSIT.estimatedBusSpeedFactor, OWN_TRANSIT.rulesVersion],
    [0.2, { incheon: 1.5, gyeonggi: 1.5, express: 1.5 }, 'own-transit-v8'],
  );
  const dest = east(P.B2, 100); // 1호선(배차 300) → 도보 → 버스 143(배차 600, 서울 id라 배율 없음)
  const go = (params) => ownTransitFrom(net, { origin: nearS1, destinations: [{ id: 'd', ...dest }], slot: at(8), params })[0];
  const waits = (r) => r.legs.filter((l) => l.mode !== 'walk').map((l) => [l.waitSec, l.plannedWaitSec]);
  const half = go({ waitRatio: 0.5 }); // 보정 전 규칙
  assert.equal(half.plannedDurationSec, half.durationSec);
  assert.deepEqual(waits(half), [[150, 150], [300, 300]]);
  const zero = go({ waitRatio: 0 });
  assert.equal(zero.durationSec, half.durationSec - (150 + 300));
  assert.equal(zero.plannedDurationSec, half.durationSec);
  assert.deepEqual(waits(zero), [[0, 150], [0, 300]]);
  assert.equal(zero.legs.reduce((a, l) => a + l.durationSec, 0), zero.durationSec);
  const def = go();
  assert.equal(def.durationSec, half.durationSec - (150 + 300) + W * (300 + 600));
  assert.equal(def.plannedDurationSec, half.durationSec);
  assert.deepEqual(waits(def), [[W * 300, 150], [W * 600, 300]]);
  assert.equal(OWN_TRANSIT.waitRatio, W); // params는 상수를 바꾸지 않는다
});

test('추정 버스 속도 배율: 인천·경기는 노선 id로, 광역 등급은 지역보다 먼저, 서울·추정 지하철은 그대로', () => {
  // 노선마다 따로 떨어진 한 구간(segM 1800, 속도 5m/s → 360초). id: 서울 100~124, 2로 시작 = GBIS, 그 밖(16x·17x) = 인천.
  const LINES = [
    ['bus:165000001', '지선'], ['bus:174000001', '지선'], ['bus:234000001', null], ['bus:234000002', '광역'],
    ['bus:100100001', '간선'], ['bus:100100002', '광역'],
  ];
  const lat = (i) => 37.4 + i * 0.02;
  const piece = {
    stops: LINES.flatMap((_, i) => [stop(`bus:F${i}`, `F${i}`, lat(i), 127.0), stop(`bus:G${i}`, `G${i}`, lat(i), 127.03)]),
    lines: LINES.map(([lineKey, grade]) => ({ lineKey, mode: 'bus', name: lineKey, grade, headwaySec: allDays(600) })),
    edges: LINES.map(([lineKey], i) => ({ lineKey, from: `bus:F${i}`, to: `bus:G${i}`, segM: 1800 })),
    services: [],
    speedMps: speed(5, null),
  };
  const G = LINES.length; // 마지막 줄: 추정 지하철 GTX-A(노선 속도 25m/s → 72초)
  const subwayFallback = {
    stops: [stop('subway:GA', 'GA역', lat(G), 127.0), stop('subway:GB', 'GB역', lat(G), 127.03)],
    lines: [{ lineKey: 'GTX-A', mode: 'subway', name: 'GTX-A', grade: null, headwaySec: allDays(600) }],
    edges: [{ lineKey: 'GTX-A', from: 'subway:GA', to: 'subway:GB', segM: 1800 }],
    services: [],
    speedMps: speed(null, null),
  };
  const fnet = loadTransitNetwork(buildNetwork({ subwayFallback, seoulBus: piece }, META));
  const rides = (estimatedBusSpeedFactor) => [...LINES.keys(), G].map((i) => {
    const [r] = ownTransitFrom(fnet, {
      origin: east({ lat: lat(i), lng: 127.0 }, -100), destinations: [{ id: 'd', ...east({ lat: lat(i), lng: 127.03 }, 100) }],
      slot: at(8), params: { estimatedBusSpeedFactor, estimatedBusLongLeg: { afterM: 1800 } }, // 1800m 구간 전체를 그 속도로(긴 구간 규칙은 따로 시험)
    });
    return r.legs[1].durationSec - r.legs[1].waitSec; // 걸어서 온 정류장이라 환승 시간 없음
  });
  const ONE_F = { incheon: 1, gyeonggi: 1, express: 1 };
  //                                       인천16 인천17 경기 경기광역 서울 서울광역 GTX-A
  assert.deepEqual(rides(ONE_F), [360, 360, 360, 360, 360, 360, 72]);
  assert.deepEqual(rides({ ...ONE_F, incheon: 2 }), [180, 180, 360, 360, 360, 360, 72]);
  assert.deepEqual(rides({ ...ONE_F, gyeonggi: 2 }), [360, 360, 180, 360, 360, 360, 72]);
  assert.deepEqual(rides({ ...ONE_F, express: 2 }), [360, 360, 360, 180, 360, 180, 72]);
  assert.deepEqual(rides({ incheon: 2, gyeonggi: 2, express: 2 }), [180, 180, 180, 180, 360, 180, 72]);
  assert.deepEqual(rides(), [240, 240, 240, 240, 360, 240, 72]); // 기본값(인천·경기·광역 1.5)
  // 측정 구간(segSec) 지하철은 배율과 무관
  const r = ownTransitFrom(net, { origin: nearS1, destinations: [{ id: 'd', ...east(P.S2, 100) }], slot: at(8), params: { estimatedBusSpeedFactor: { incheon: 2, gyeonggi: 2, express: 2 } } })[0];
  assert.equal(r.durationSec, route1(nearS1, east(P.S2, 100)).durationSec);
});

test('params가 범위 밖·모양이 틀리면 INVALID_PARAMS', () => {
  const q = (params) => () => ownTransitFrom(net, { origin: nearS1, destinations: [{ id: 'd', ...east(P.S2, 100) }], slot: at(8), params });
  for (const params of [
    { waitRatio: -0.1 }, { waitRatio: 1.1 }, { waitRatio: Number.NaN }, { waitRatio: null },
    { estimatedBusSpeedFactor: { incheon: 0 } }, { estimatedBusSpeedFactor: { express: Infinity } }, { estimatedBusSpeedFactor: { gyeonggi: '2' } },
    { estimatedBusSpeedFactor: { incheo: 2 } }, { estimatedBusSpeedFactor: { toString: 2 } }, { estimatedBusSpeedFactor: { constructor: 2 } }, { estimatedBusSpeedFactor: null }, null, 0.3,
    { waitRaito: 0.3 }, { estimatedBusLongleg: { afterM: 500 } }, { walkMps: 2 }, { toString: 1 },
  ]) assert.throws(q(params), /INVALID_PARAMS/, String(JSON.stringify(params)));
  assert.equal(q({ waitRatio: 1 })()[0].ok, true);
  assert.equal(q(undefined)()[0].ok, true);
});

test('긴 추정 버스 구간: 처음 afterM은 그 시간대 속도, 나머지는 max(속도, minMps) — 지하철 추정·짧은 구간은 그대로', () => {
  assert.deepEqual(OWN_TRANSIT.estimatedBusLongLeg, { afterM: 2000, minMps: 16 }); // 2026-11-09 광역버스 직행 구간 조사
  assert.equal(OWN_TRANSIT.rulesVersion, 'own-transit-v8');
  // 서울 id 버스(배율 1, 속도 5m/s) 5000m·800m 한 구간씩, 추정 지하철 GTX-A 5000m(노선 속도 25m/s)
  const LEGS = [['bus:100100001', 5000], ['bus:100100002', 800]];
  const lat = (i) => 37.4 + i * 0.02;
  const lng2 = (m) => 127.0 + m / (111195 * Math.cos((37.45 * Math.PI) / 180));
  const bus = {
    stops: LEGS.flatMap(([, m], i) => [stop(`bus:F${i}`, `F${i}`, lat(i), 127.0), stop(`bus:G${i}`, `G${i}`, lat(i), lng2(m))]),
    lines: LEGS.map(([lineKey]) => ({ lineKey, mode: 'bus', name: lineKey, grade: '간선', headwaySec: allDays(600) })),
    edges: LEGS.map(([lineKey, segM], i) => ({ lineKey, from: `bus:F${i}`, to: `bus:G${i}`, segM })),
    services: [],
    speedMps: speed(5, null),
  };
  const subwayFallback = {
    stops: [stop('subway:GA', 'GA역', lat(2), 127.0), stop('subway:GB', 'GB역', lat(2), lng2(5000))],
    lines: [{ lineKey: 'GTX-A', mode: 'subway', name: 'GTX-A', grade: null, headwaySec: allDays(600), speedMps: 25 }],
    edges: [{ lineKey: 'GTX-A', from: 'subway:GA', to: 'subway:GB', segM: 5000 }],
    services: [],
    speedMps: speed(null, null),
  };
  const fnet = loadTransitNetwork(buildNetwork({ subwayFallback, seoulBus: bus }, META));
  const rides = (params) => [0, 1, 2].map((i) => {
    const m = i === 1 ? 800 : 5000;
    const [r] = ownTransitFrom(fnet, {
      origin: east({ lat: lat(i), lng: 127.0 }, -100), destinations: [{ id: 'd', ...east({ lat: lat(i), lng: lng2(m) }, 100) }], slot: at(8), params,
    });
    return r.legs[1].durationSec - r.legs[1].waitSec; // 반올림 때문에 ±1초
  });
  const near = (actual, expected) => actual.forEach((a, i) => assert.ok(Math.abs(a - expected[i]) <= 1, `${actual} vs ${expected}`));
  near(rides(), [2000 / 5 + 3000 / 16, 800 / 5, 5000 / 25]);
  near(rides({ estimatedBusLongLeg: { afterM: 500 } }), [500 / 5 + 4500 / 16, 500 / 5 + 300 / 16, 200]);
  near(rides({ estimatedBusLongLeg: { minMps: 2 } }), [1000, 160, 200]); // max(v, minMps) = 속도 5
  near(rides({ estimatedBusLongLeg: { minMps: 20 } }), [400 + 3000 / 20, 160, 200]);
  const q = (params) => () => rides(params);
  for (const estimatedBusLongLeg of [{ afterM: 0 }, { minMps: -1 }, { minMps: Infinity }, { afterM: '1000' }, { after: 1 }, { toString: 1 }, null])
    assert.throws(q({ estimatedBusLongLeg }), /INVALID_PARAMS/, JSON.stringify(estimatedBusLongLeg));
});

test('긴 추정 버스 구간: minMps는 배율을 곱한 뒤의 속도와 견준다(인천 5000m, 5m/s × 1.5 = 7.5m/s)', () => {
  const lng2 = (m) => 127.0 + m / (111195 * Math.cos((37.45 * Math.PI) / 180));
  const bus = {
    stops: [stop('bus:F0', 'F0', 37.4, 127.0), stop('bus:G0', 'G0', 37.4, lng2(5000))],
    lines: [{ lineKey: 'bus:165000001', mode: 'bus', name: 'bus:165000001', grade: '지선', headwaySec: allDays(600) }],
    edges: [{ lineKey: 'bus:165000001', from: 'bus:F0', to: 'bus:G0', segM: 5000 }],
    services: [],
    speedMps: speed(5, null),
  };
  const fnet = loadTransitNetwork(buildNetwork({ seoulBus: bus }, META));
  const ride = (minMps) => {
    const [r] = ownTransitFrom(fnet, {
      origin: east({ lat: 37.4, lng: 127.0 }, -100), destinations: [{ id: 'd', ...east({ lat: 37.4, lng: lng2(5000) }, 100) }], slot: at(8),
      params: { estimatedBusSpeedFactor: { incheon: 1.5, gyeonggi: 1.5, express: 1 }, estimatedBusLongLeg: { afterM: 1000, minMps } },
    });
    return r.legs[1].durationSec - r.legs[1].waitSec;
  };
  const v = 5 * 1.5;
  const expected = (minMps) => 1000 / v + 4000 / Math.max(v, minMps);
  for (const minMps of [6, 10]) assert.ok(Math.abs(ride(minMps) - expected(minMps)) <= 1, `${minMps}: ${ride(minMps)} vs ${expected(minMps)}`);
  assert.ok(Math.abs(ride(6) - 5000 / v) <= 1); // 6 < 7.5: 하한이 닿지 않는다(속도 5에 견주면 6이 이겨 시간이 줄었을 것)
});

test('환승 벌점: 경로는 시간 + 환승×transferPenaltySec로 고르고, durationSec·구간 시간은 벌점 없는 실제 시간', () => {
  // F─M─G 동서 2 km 간격. 직행 버스 F→G(segM 6000) vs 두 버스 F→M, M→G(각 2000). 속도 5 m/s, 배차 600(기다림 0.2 × 600 = 120).
  // 직행 120 + 1200 = 1320초, 두 번 120 + 400 + 120 + 400 = 1040초(280초 빠름, 환승 1회).
  const lng2 = (m) => 127.0 + m / (111195 * Math.cos((37.4 * Math.PI) / 180));
  const S = [['F', 0], ['M', 2000], ['G', 4000]];
  const bus = {
    stops: S.map(([n, m]) => stop(`bus:${n}`, n, 37.4, lng2(m))),
    lines: ['bus:100100701', 'bus:100100702', 'bus:100100703'].map((lineKey) => ({ lineKey, mode: 'bus', name: lineKey.slice(-3), grade: '간선', headwaySec: allDays(600) })),
    edges: [
      { lineKey: 'bus:100100701', from: 'bus:F', to: 'bus:G', segM: 6000 },
      { lineKey: 'bus:100100702', from: 'bus:F', to: 'bus:M', segM: 2000 },
      { lineKey: 'bus:100100703', from: 'bus:M', to: 'bus:G', segM: 2000 },
    ],
    services: [],
    speedMps: speed(5, null),
  };
  const fnet = loadTransitNetwork(buildNetwork({ seoulBus: bus }, META));
  const go = (params) => ownTransitFrom(fnet, {
    origin: { lat: 37.4, lng: lng2(-1) }, destinations: [{ id: 'd', lat: 37.4, lng: lng2(4001) }], slot: at(8),
    params: { estimatedBusLongLeg: { afterM: 1e6 }, ...params },
  })[0];
  assert.equal(OWN_TRANSIT.transferPenaltySec, 180);
  const def = go({ transferPenaltySec: 300 }); // 280초 빠른 대신 환승 1회 → 300초 벌점이면 직행
  assert.deepEqual(def.legs.filter((l) => l.mode !== 'walk').map((l) => l.name), ['701']);
  assert.equal(def.transfers, 0);
  const walk = def.legs.filter((l) => l.mode === 'walk').reduce((s, l) => s + l.durationSec, 0);
  assert.ok(Math.abs(def.durationSec - (walk + 1320)) <= 1, `${def.durationSec}`);
  const zero = go({ transferPenaltySec: 0 });
  assert.deepEqual(go().legs.filter((l) => l.mode !== 'walk').map((l) => l.name), ['702', '703']); // 기본 180 < 280
  assert.deepEqual(zero.legs.filter((l) => l.mode !== 'walk').map((l) => l.name), ['702', '703']);
  assert.equal(zero.transfers, 1);
  assert.ok(Math.abs(zero.durationSec - (walk + 1040)) <= 1, `${zero.durationSec}`); // 벌점이 시간에 섞이지 않는다
  assert.equal(zero.legs.reduce((s, l) => s + l.durationSec, 0), zero.durationSec);
  for (const transferPenaltySec of [-1, Infinity, '300']) assert.throws(() => go({ transferPenaltySec }), /INVALID_PARAMS/);
});

test('서지 않는 지점(이름에 (가상)·(미정차))에서는 타고 내리지 못하고 지나가기만 한다', () => {
  // 버스 801: F(0 m) → V 한남대교(가상)(1000 m) → G(5000 m) → W 청계산입구역(미정차)(6000 m). 버스 802: V → H(V 북쪽 3 km).
  const lng2 = (m) => 127.0 + m / (111195 * Math.cos((37.4 * Math.PI) / 180));
  const north = (m) => r6(37.4 + m * M_LAT);
  const bus = {
    stops: [stop('bus:F', 'F', 37.4, lng2(0)), stop('bus:V', '한남대교(가상)', 37.4, lng2(1000)), stop('bus:G', 'G', 37.4, lng2(5000)),
      stop('bus:W', '청계산입구역(미정차)', 37.4, lng2(6000)), stop('bus:H', 'H', north(3000), lng2(1000))],
    lines: ['bus:100100801', 'bus:100100802'].map((lineKey) => ({ lineKey, mode: 'bus', name: lineKey.slice(-3), grade: '간선', headwaySec: allDays(600) })),
    edges: [
      { lineKey: 'bus:100100801', from: 'bus:F', to: 'bus:V', segM: 1000 },
      { lineKey: 'bus:100100801', from: 'bus:V', to: 'bus:G', segM: 4000 },
      { lineKey: 'bus:100100801', from: 'bus:G', to: 'bus:W', segM: 1000 },
      { lineKey: 'bus:100100802', from: 'bus:V', to: 'bus:H', segM: 3000 },
    ],
    services: [],
    speedMps: speed(5, null),
  };
  const fnet = loadTransitNetwork(buildNetwork({ seoulBus: bus }, META));
  const q = (origin, dest) => ownTransitFrom(fnet, { origin, destinations: [{ id: 'd', ...dest }], slot: at(8) })[0];
  const rides = (r) => (r.ok ? r.legs.filter((l) => l.mode !== 'walk').map((l) => `${l.name}:${l.stops[0].name}>${l.stops.at(-1).name}`) : []);
  // V 바로 옆에서 G 근처로: V에서 타지 못하고 F까지 걸어가 탄다(V를 지나간다)
  assert.deepEqual(rides(q({ lat: 37.4, lng: lng2(1010) }, { lat: 37.4, lng: lng2(5050) })), ['801:F>G']);
  // F 근처에서 V·W 옆, H로: V·W에서 내리거나 V에서 802로 갈아타는 경로가 없다
  for (const dest of [{ lat: 37.4, lng: lng2(1050) }, { lat: 37.4, lng: lng2(6000) }, { lat: north(3000), lng: lng2(1000) }]) {
    const r = rides(q({ lat: 37.4, lng: lng2(-50) }, dest));
    assert.ok(r.every((s) => !/가상|미정차/.test(s) && !s.startsWith('802')), JSON.stringify(r));
  }
});

test('급행 기다림은 그 역에서 다음 급행 정차역에 닿는 일반 열차와 합친 배차로 잰다(같은 이름 노선, 방향이 맞는 일반 구간만)', () => {
  // 2026-11-09 노선망 평일 13시 1호선 북쪽 방향 원값. 일반 수원─화서─성균관대─의왕─당정─군포─금정(1080초, 수원 배차 690초),
  // 급행 수원→성균관대(330초, 배차 2760초)→금정(540초, 배차 3210초)은 화서·의왕·당정·군포를 지나간다. 남쪽 방향 일반(수원→세류)은 배차 120초.
  // 급행 배차만으로 기다리면 0.2 × 2760 = 552초라 일반(0.2 × 690 + 1080 = 1218초)을 탔다. 카카오는 수원→금정을 급행 14분(2개 역)으로 안내.
  const S = [['세류', 37.2444, 127.0147], ['수원', 37.2662, 126.9998], ['화서', 37.2841, 126.9905], ['성균관대', 37.2999, 126.9729],
    ['의왕', 37.3209, 126.9503], ['당정', 37.3441, 126.9488], ['군포', 37.3537, 126.9485], ['금정', 37.3735, 126.9442]];
  const LOCAL = [180, 180, 210, 180, 120, 210]; // 수원→화서 … 군포→금정
  const edges = [];
  const services = [];
  const add = (lineKey, a, b, seg, hw) => {
    edges.push({ lineKey, from: sk(a), to: sk(b), segSec: allDays(seg) });
    services.push({ lineKey, at: sk(a), next: sk(b), headwaySec: allDays(hw) });
  };
  add('1호선', '세류', '수원', 240, 690);
  add('1호선', '수원', '세류', 240, 120);
  LOCAL.forEach((seg, i) => {
    add('1호선', S[i + 1][0], S[i + 2][0], seg, 690);
    add('1호선', S[i + 2][0], S[i + 1][0], seg, 120);
  });
  add('1호선:급행', '수원', '성균관대', 330, 2760);
  add('1호선:급행', '성균관대', '금정', 540, 3210);
  const subway = {
    stops: S.map(([n, lat, lng]) => stop(sk(n), n, lat, lng)),
    lines: [{ lineKey: '1호선', mode: 'subway', name: '1호선', grade: null }, { lineKey: '1호선:급행', mode: 'subway', name: '1호선', grade: null }],
    edges, services, speedMps: speed(null, 9),
  };
  const xnet = loadTransitNetwork(buildNetwork({ subway }, META));
  const [, sw, , , , , , gj] = S.map(([, lat, lng]) => ({ lat, lng }));
  const origin = north(sw, -30);
  const dest = north(gj, 30);
  const r = ownTransitFrom(xnet, { origin, destinations: [{ id: 'd', ...dest }], slot: at(13) })[0];
  const rides = r.legs.filter((l) => l.mode !== 'walk');
  assert.deepEqual(rides.map((l) => [l.lineKey, l.stops.map((s) => s.name)]), [['1호선:급행', ['수원', '성균관대', '금정']]]);
  const hw = 1 / (1 / 2760 + 1 / 690); // 552초: 수원에서 성균관대에 닿는 열차(급행 + 북쪽 일반)
  assert.ok(Math.abs(rides[0].headwaySec - hw) < 1e-9, `${rides[0].headwaySec}`);
  assert.ok(Math.abs(rides[0].waitSec - W * hw) < 1e-9);
  assert.ok(Math.abs(rides[0].plannedWaitSec - hw / 2) < 1e-9);
  assert.equal(r.durationSec, Math.round(walk(origin, sw) + W * hw + 330 + 540 + walk(gj, dest)));
});

test('급행 기다림에는 갈래 차례로 막힌 일반 구간을 합치지 않는다', () => {
  // 일반 X─G─C와 G─B(같은 lineKey 1호선). turns상 X에서 G로 온 열차는 B로만 이어 간다(G→C는 기록 없음 = 이어 타지 못함).
  // 급행 X→C(배차 600초)는 일반 X→G→C와 같은 구간이지만, 그 열차는 C에 닿지 않으니 급행 배차(600초)만으로 기다린다.
  const G = { lat: 37.5, lng: 127.0 };
  const X = east(G, -2000);
  const C = east(G, 2000);
  const B = north(G, 2000);
  const nodes = { X, G, C, B };
  const edges = [];
  const services = [];
  const add = (lineKey, a, b, seg, hw) => {
    edges.push({ lineKey, from: sk(a), to: sk(b), segSec: allDays(seg) });
    services.push({ lineKey, at: sk(a), next: sk(b), headwaySec: allDays(hw) });
  };
  for (const [a, b] of [['X', 'G'], ['G', 'C'], ['G', 'B']]) {
    add('1호선', a, b, 120, 690);
    add('1호선', b, a, 120, 690);
  }
  add('1호선:급행', 'X', 'C', 300, 600);
  const turns = [{ lineKey: '1호선', prev: sk('X'), at: sk('G'), next: sk('B') }];
  const subway = {
    stops: Object.entries(nodes).map(([n, p]) => stop(sk(n), n, r6(p.lat), r6(p.lng))),
    lines: [{ lineKey: '1호선', mode: 'subway', name: '1호선', grade: null }, { lineKey: '1호선:급행', mode: 'subway', name: '1호선', grade: null }],
    edges, services, turns, speedMps: speed(null, 9),
  };
  const xnet = loadTransitNetwork(buildNetwork({ subway }, META));
  const r = ownTransitFrom(xnet, { origin: north(X, 30), destinations: [{ id: 'd', ...north(C, 30) }], slot: at(8) })[0];
  const rides = r.legs.filter((l) => l.mode !== 'walk');
  assert.deepEqual(rides.map((l) => [l.lineKey, l.stops.map((s) => s.name)]), [['1호선:급행', ['X', 'C']]]);
  assert.ok(Math.abs(rides[0].headwaySec - 600) < 1e-9, `${rides[0].headwaySec}`); // 막힌 일반 배차를 합치면 약 321초
});

test('같은 lineKey 갈래는 실제 이어지는 열차가 있을 때만 계속 탄다', () => {
  // 1호선 구로 갈래(2026-11-10): 경인선 열차(A─G─C)와 경부선 열차(B─G─C)가 같은 lineKey라, A→G→B를 갈아타지 않고 이어 탔다(원자료 0대).
  // turns = 실제 열차가 G를 지나 이어 간 [앞 역, G, 다음 역]. A→G→B는 G에서 갈아타야 한다. 갈래가 아닌 역(turns에 없는 역)은 그대로 이어 탄다.
  // E에서 온 열차는 원자료에서 모두 G에서 끝난다(6호선 응암처럼 원자료가 열차를 나눠 실은 곳) — 이어 간 기록이 없으니 막지 않는다.
  const G = { lat: 37.5, lng: 127.0 };
  const A = east(G, -2000);
  const B = north(G, -2000);
  const C = east(G, 2000);
  const D = east(G, 4000);
  const E2 = north(G, 2000);
  const nodes = { A, B, C, D, G, E: E2 };
  const edges = [];
  const services = [];
  for (const [a, b] of [['A', 'G'], ['B', 'G'], ['G', 'C'], ['C', 'D'], ['E', 'G']]) {
    for (const [x, y] of [[a, b], [b, a]]) {
      edges.push({ lineKey: '1호선', from: sk(x), to: sk(y), segSec: allDays(120) });
      services.push({ lineKey: '1호선', at: sk(x), next: sk(y), headwaySec: allDays(300) });
    }
  }
  const turns = [['A', 'G', 'C'], ['C', 'G', 'A'], ['B', 'G', 'C'], ['C', 'G', 'B']].map(([prev, at, next]) => ({ lineKey: '1호선', prev: sk(prev), at: sk(at), next: sk(next) }));
  const subway = {
    stops: Object.entries(nodes).map(([n, p]) => stop(sk(n), n, r6(p.lat), r6(p.lng))),
    lines: [{ lineKey: '1호선', mode: 'subway', name: '1호선', grade: null }],
    edges, services, turns, speedMps: speed(null, 9),
  };
  const ynet = loadTransitNetwork(buildNetwork({ subway }, META));
  const rides = (from, to) => ownTransitFrom(ynet, { origin: from, destinations: [{ id: 'd', ...to }], slot: at(8) })[0]
    .legs.filter((l) => l.mode !== 'walk').map((l) => l.stops.map((s) => s.name).join('>'));
  assert.deepEqual(rides(north(A, 30), north(B, -30)), ['A>G', 'G>B']);
  assert.deepEqual(rides(north(B, -30), north(A, 30)), ['B>G', 'G>A']);
  assert.deepEqual(rides(north(A, 30), north(D, 30)), ['A>G>C>D']);
  assert.deepEqual(rides(north(B, -30), north(D, 30)), ['B>G>C>D']);
  assert.deepEqual(rides(north(E2, 30), north(D, 30)), ['E>G>C>D']);
});

// ── modes: 지하철만 / 버스만 ──
// 버스 Z1→Z2: S1·S2 북쪽 50m 정류장을 잇는다(S1→S2를 지하철과 버스가 모두 잇는다).
const SAME_PAIR_BUS = {
  stops: [['Z1', P.S1], ['Z2', P.S2]].map(([n, p]) => stop(`bus:${n}`, `${n}정류장`, r6(north(p, 50).lat), p.lng)),
  lines: [{ lineKey: 'bus:100000777', mode: 'bus', name: '777', grade: '간선', headwaySec: allDays(600) }],
  edges: [{ lineKey: 'bus:100000777', from: 'bus:Z1', to: 'bus:Z2', segM: 1800 }],
  services: [],
  speedMps: speed(5, null),
};
const pairNet = loadTransitNetwork(buildNetwork({ subway: SMALL_SUBWAY, seoulBus: SAME_PAIR_BUS }, META));
const pairRun = (params) => ownTransitFrom(pairNet, { origin: nearS1, destinations: [{ id: 'd0', ...east(P.S2, 100) }], slot: at(8), params })[0];
const rideModes = (r) => r.legs.map((l) => l.mode).filter((m) => m !== 'walk');

test('modes subway: 결과 구간에 버스가 없다 / modes bus: 결과 구간에 지하철이 없다', () => {
  assert.deepEqual(rideModes(pairRun({ modes: 'subway' })), ['subway']);
  assert.deepEqual(rideModes(pairRun({ modes: 'bus' })), ['bus']);
});

test('modes 없음: 결과가 params 없이 부른 것과 같다', () => {
  assert.deepEqual(pairRun({}), pairRun(undefined));
  assert.deepEqual(pairRun({ modes: undefined }), pairRun(undefined));
});

test('modes 지하철만으로 갈 수 없으면 ok false', () => {
  const origin = P.B3; // B3→B4는 버스뿐, 후보 B4 근처는 지하철역이 1,500m 밖이고 걸어가기엔 멀다
  const dest = east(P.B4, 100);
  const go = (params) => ownTransitFrom(net, { origin, destinations: [{ id: 'd0', ...dest }], slot: at(8), params })[0];
  assert.equal(go(undefined).ok, true);
  assert.equal(go({ modes: 'bus' }).ok, true);
  assert.equal(go({ modes: 'subway' }).ok, false);
});

test('modes 잘못된 값은 INVALID_PARAMS', () => {
  for (const modes of ['rail', 'Subway', '', null, 1, ['bus'], {}]) assert.throws(() => pairRun({ modes }), /INVALID_PARAMS/, JSON.stringify(modes));
});

test('hasTransitAccess: 1,500 m 안 정류장이 있으면 true, 없으면 false', () => {
  assert.equal(hasTransitAccess(net, nearS1), true);
  assert.equal(hasTransitAccess(net, north(P.S1, OWN_TRANSIT.accessMaxM - 100)), true);
  assert.equal(hasTransitAccess(net, north(P.S1, OWN_TRANSIT.accessMaxM + 100)), false);
  assert.equal(hasTransitAccess(net, { lat: 37.4, lng: 127.0 }), false);
});

// ── coServingLines: 같은 정류장 사이를 가는 노선 모두 ──
// 버스 Q1→Q2→Q3: 2413(고른 노선)·2014·2224가 모두 간다. 5는 Q2에서 Q4로 갈라지고, 6은 Q2에서 탄다. 7은 2413과 이름이 같다(급행처럼).
const QP = { Q1: 127.0, Q2: 127.01, Q3: 127.02, Q4: 127.03 };
const qStop = (n) => stop(`bus:${n}`, `${n}정류장`, 37.6, QP[n]);
const qLine = (id, name, grade, ...path) => ({
  line: { lineKey: `bus:${id}`, mode: 'bus', name, grade, headwaySec: allDays(600) },
  edges: path.slice(0, -1).map((a, i) => ({ lineKey: `bus:${id}`, from: `bus:${a}`, to: `bus:${path[i + 1]}`, segM: 800 })),
});
const QLINES = [
  qLine(100000001, '2413', '간선', 'Q1', 'Q2', 'Q3'), qLine(100000002, '2014', '지선', 'Q1', 'Q2', 'Q3'), qLine(100000003, '2224', '간선', 'Q1', 'Q2', 'Q3'),
  qLine(100000005, '5', '간선', 'Q1', 'Q2', 'Q4'), qLine(100000006, '6', '간선', 'Q2', 'Q3'), qLine(100000007, '2413', '광역', 'Q1', 'Q2', 'Q3'),
];
const coNet = loadTransitNetwork(buildNetwork({
  subway: SMALL_SUBWAY,
  seoulBus: { stops: ['Q1', 'Q2', 'Q3', 'Q4'].map(qStop), lines: QLINES.map((q) => q.line), edges: QLINES.flatMap((q) => q.edges), services: [], speedMps: speed(5, null) },
}, META));
const busLeg = (lineKey, ...names) => ({ mode: 'bus', lineKey, stops: names.map((n) => ({ key: `bus:${n}` })) });
const coNames = (leg) => coServingLines(coNet, leg).map((l) => l.name);

test('coServingLines: 같은 두 정류장을 잇는 버스 세 노선이면 세 개, 고른 노선이 맨 앞, 나머지는 이름 순, 이름 중복 없음', () => {
  assert.deepEqual(coNames(busLeg('bus:100000001', 'Q1', 'Q2', 'Q3')), ['2413', '2014', '2224']);
  assert.deepEqual(coNames(busLeg('bus:100000003', 'Q1', 'Q2', 'Q3')), ['2224', '2014', '2413']);
  assert.deepEqual(coServingLines(coNet, busLeg('bus:100000002', 'Q1', 'Q2', 'Q3'))[0], { name: '2014', lineKey: 'bus:100000002', mode: 'bus', grade: '지선' });
});

test('coServingLines: 중간에 다른 정류장으로 갈라지거나 다른 정류장에서 타는 노선은 빠진다', () => {
  assert.deepEqual(coNames(busLeg('bus:100000005', 'Q1', 'Q2', 'Q4')), ['5']);
  assert.deepEqual(coNames(busLeg('bus:100000001', 'Q2', 'Q3')), ['2413', '2014', '2224', '6']); // Q2에서 타면 6도 간다
});

test('coServingLines: 지하철 구간에 버스 노선은 섞이지 않는다', () => {
  const sub = { mode: 'subway', lineKey: '1호선', stops: [{ key: sk('S1') }, { key: sk('S2') }] };
  assert.deepEqual(coServingLines(coNet, sub).map((l) => l.lineKey), ['1호선']);
});

test('coServingLines: 모르는 노선이면 빈 배열, 모르는 정류장이면 고른 노선만', () => {
  assert.deepEqual(coNames(busLeg('bus:nope', 'Q1', 'Q3')), []);
  assert.deepEqual(coNames(busLeg('bus:100000001', 'nope', 'Q3')), ['2413']);
});

test('coServingLines: 실제 계산 결과 구간에서도 찾는다', () => {
  const [r] = ownTransitFrom(coNet, { origin: { lat: 37.6, lng: 126.9995 }, destinations: [{ id: 'd', lat: 37.6, lng: 127.0205 }], slot: at(8) });
  const ride = r.legs.find((l) => l.mode === 'bus');
  assert.deepEqual([...coNames(ride)].sort(), ['2014', '2224', '2413']);
  assert.equal(coNames(ride)[0], ride.name);
});

// ── 간선(열차·고속버스·항공): 탑승 여유 · 시간 창 · 상한 ──
const trunkSample = JSON.parse(readFileSync(new URL('./testdata/trunk_sample.json', import.meta.url), 'utf8'));
const trunkNet = loadTransitNetwork(overlayTrunk(readNetworkFile(), trunkSample));
const trunkStop = (key) => {
  const [, , lat, lng] = trunkSample.stops.find((s) => s[0] === key);
  return { lat, lng };
};
const 광주송정 = trunkStop('train:gwangjusongjeong');
const 계룡 = trunkStop('train:gyeryong');
const 용산 = trunkStop('train:yongsan');
const ktx = trunkSample.lines.find((l) => l.lineKey === '광주송정>용산:KTX');
const SIX_H = 6 * 3600;
const toYongsan = (origin, hour, params) => ownTransitFrom(trunkNet, { origin, destinations: [{ id: 'd', ...용산 }], slot: { dayType: 'weekday', hour }, params })[0];

test('간선: 기다림은 배차가 아니라 탑승 여유다', () => {
  const r = toYongsan(광주송정, 14, { maxCostSec: SIX_H });
  assert.equal(r.ok, true);
  const ride = r.legs.find((l) => l.mode === 'train');
  assert.equal(ride.waitSec, 600);
  assert.equal(ride.plannedWaitSec, 600);
  assert.equal(ride.durationSec, 600 + ktx.sec[0]);
  assert.equal(r.plannedDurationSec, r.durationSec);
  assert.deepEqual([ride.lineKey, ride.name, ride.grade, ride.estimated, ride.headwaySec], [ktx.lineKey, ktx.name, 'KTX', false, null]);
  assert.deepEqual(ride.stops.map((s) => s.key), ['train:gwangjusongjeong', 'subway:station:korail:3900025']);
  assert.equal(ride.points.length, 2);
  assert.equal(r.legs.reduce((sum, l) => sum + l.durationSec, 0), r.durationSec);
});

test('간선: 그 시에 편이 없어도 시간 창 안에 있으면 탄다', () => {
  // 계룡은 7·11·15·19시뿐
  assert.equal(toYongsan(계룡, 14, { maxCostSec: SIX_H }).ok, false);
  assert.equal(toYongsan(계룡, 14, { maxCostSec: SIX_H, trunkWindow: { fromHour: 8, toHour: 14 } }).ok, true);
});

test('간선: 창 안에 편이 없으면 길이 없다', () => {
  const r = toYongsan(계룡, 3, { maxCostSec: SIX_H, trunkWindow: { fromHour: 3, toHour: 6 } });
  assert.deepEqual([r.ok, r.reason], [false, 'noRoute']);
});

test('간선: 그 요일 종류에 걸리는 시간이 없으면(null) 못 탄다', () => {
  const lines = trunkSample.lines.map((l) => (l === ktx ? { ...l, sec: [null, l.sec[1], l.sec[2]] } : l));
  const net = loadTransitNetwork(overlayTrunk(readNetworkFile(), { ...trunkSample, lines }));
  const go = (dayType) => ownTransitFrom(net, { origin: 광주송정, destinations: [{ id: 'd', ...용산 }], slot: { dayType, hour: 14 }, params: { maxCostSec: SIX_H } })[0];
  assert.equal(go('weekday').ok, false);
  assert.equal(go('saturday').ok, true);
});

test('상한: maxCostSec를 넘는 경로는 버린다(없으면 3시간)', () => {
  assert.equal(toYongsan(광주송정, 14, { maxCostSec: 1800 }).ok, false);
  assert.equal(toYongsan(광주송정, 14).ok, true); // 7200초 < 3시간
  assert.equal(toYongsan(trunkStop('train:busan'), 14).ok, false); // 부산 → 수원 16800초 > 3시간
  assert.equal(toYongsan(trunkStop('train:busan'), 14, { maxCostSec: SIX_H }).ok, true);
});

test('간선: modes가 지하철만·버스만이면 타지 않는다', () => {
  for (const modes of ['subway', 'bus']) assert.equal(toYongsan(광주송정, 14, { maxCostSec: SIX_H, modes }).ok, false, modes);
});

test('간선을 얹어도 수도권 안 결과는 그대로다', () => {
  const q = { origin: { lat: 37.4979, lng: 127.0276 }, destinations: [{ id: 'd', ...용산 }, { id: 'e', lat: 37.5586, lng: 126.7906 }], slot: { dayType: 'weekday', hour: 14 } };
  assert.deepEqual(ownTransitFrom(trunkNet, q), ownTransitFrom(loadTransitNetwork(), q));
});

test('params 검사: 창이 뒤집히거나 범위 밖이면 INVALID_PARAMS', () => {
  const q = (params) => () => ownTransitFrom(trunkNet, { origin: 계룡, destinations: [], slot: { dayType: 'weekday', hour: 3 }, params });
  for (const trunkWindow of [{ fromHour: 5, toHour: 3 }, { fromHour: -1, toHour: 3 }, { fromHour: 0, toHour: 24 }, { fromHour: 1.5, toHour: 3 }, {}, null, 3]) {
    assert.throws(q({ trunkWindow }), /INVALID_PARAMS/, JSON.stringify(trunkWindow));
  }
  for (const maxCostSec of [0, -1, Infinity, NaN, '3600', null]) assert.throws(q({ maxCostSec }), /INVALID_PARAMS/, String(maxCostSec));
});

test('간선 구간: 같이 타는 노선은 고른 노선뿐이고 다음 출발 시각은 없다', () => {
  const ride = toYongsan(광주송정, 14, { maxCostSec: SIX_H }).legs.find((l) => l.mode === 'train');
  assert.deepEqual(coServingLines(trunkNet, ride).map((l) => l.lineKey), [ktx.lineKey]);
  assert.deepEqual(nextDepartures(trunkNet, ride, { dayType: 'weekday', hour: 14 }, 0), []);
});

test('간선: 시간 창이 주어지면 slot.hour 대신 창만 본다', () => {
  assert.equal(toYongsan(계룡, 11, { maxCostSec: SIX_H }).ok, true); // 11시에 편이 있다
  assert.equal(toYongsan(계룡, 11, { maxCostSec: SIX_H, trunkWindow: { fromHour: 8, toHour: 10 } }).ok, false);
});

test('params 검사: 창에 모르는 칸이 있으면 INVALID_PARAMS', () => {
  assert.throws(() => toYongsan(계룡, 11, { trunkWindow: { fromHour: 8, toHour: 10, hour: 9 } }), /INVALID_PARAMS/);
});

const far = { lat: 계룡.lat + 0.045, lng: 계룡.lng }; // 계룡역에서 약 5km, 근처에 정류장 없음
const access = { ...OWN_TRANSIT_LONG.access, origin: true };
const farQ = { destinations: [{ id: 'd', ...용산 }], slot: { dayType: 'weekday', hour: 15 } };

test('어림 접근: 없으면 noAccess, 있으면 거점까지 어림 구간이 맨 앞에 온다', () => {
  assert.equal(ownTransitFrom(trunkNet, { ...farQ, origin: far, params: { maxCostSec: 21600 } })[0].reason, 'noAccess');
  const [r] = ownTransitFrom(trunkNet, { ...farQ, origin: far, params: { maxCostSec: 21600, estimateAccess: access } });
  assert.equal(r.ok, true);
  assert.deepEqual([r.legs[0].mode, r.legs[0].estimated], ['estimate', true]);
  const m = haversineM(far, 계룡);
  assert.equal(r.legs[0].durationSec, Math.round((m * 1.3) / 7 + 600));
  assert.deepEqual(r.legs[0].points, [far, 계룡]);
  assert.equal(r.legs[1].lineKey, '계룡>용산:일반');
  assert.equal(r.legs.reduce((sum, l) => sum + l.durationSec, 0), r.durationSec);
  assert.equal(r.transfers, 0); // 어림 구간은 탈것으로 세지 않는다
});

test('어림 접근: origin: false면 출발 쪽은 만들지 않는다', () => {
  const [r] = ownTransitFrom(trunkNet, { ...farQ, origin: far, params: { maxCostSec: 21600, estimateAccess: { ...access, origin: false } } });
  assert.equal(r.reason, 'noAccess');
});

test('어림 접근: 정류장이 걸어갈 거리에 있으면 걷는다', () => {
  const [r] = ownTransitFrom(trunkNet, { ...farQ, origin: 광주송정, params: { maxCostSec: 21600, estimateAccess: access } });
  assert.equal(r.legs[0].mode, 'walk');
});

test('어림 접근: 도착 쪽 — 거점에서 먼 후보로 어림 구간이 맨 뒤에 온다', () => {
  const spot = { lat: 광주송정.lat + 0.03, lng: 광주송정.lng };
  const q = { origin: 용산, destinations: [{ id: 'd', ...spot }], slot: { dayType: 'weekday', hour: 15 } };
  assert.equal(ownTransitFrom(trunkNet, { ...q, params: { maxCostSec: 21600 } })[0].reason, 'noAccess'); // 어림 없이는 지금처럼 noAccess
  const [r] = ownTransitFrom(trunkNet, { ...q, params: { maxCostSec: 21600, estimateAccess: { ...access, origin: false } } });
  assert.equal(r.ok, true);
  assert.deepEqual([r.legs.at(-1).mode, r.legs.at(-1).estimated, r.legs.at(-1).points], ['estimate', true, [광주송정, spot]]);
  assert.equal(r.legs.reduce((sum, l) => sum + l.durationSec, 0), r.durationSec);
});

test('어림 접근: maxM 밖 거점으로는 잇지 않는다', () => {
  const [r] = ownTransitFrom(trunkNet, { ...farQ, origin: far, params: { maxCostSec: 21600, estimateAccess: { ...access, maxM: 4000 } } });
  assert.equal(r.reason, 'noAccess');
});

test('params 검사: estimateAccess는 다섯 칸이 모두 맞아야 한다', () => {
  const { baseSec, ...noBase } = access;
  for (const estimateAccess of [null, 3, {}, noBase, { ...access, origin: 1 }, { ...access, maxM: 0 }, { ...access, mps: -1 }, { ...access, detour: '1.3' }, { ...access, baseSec: Infinity }, { ...access, extra: 1 }]) {
    assert.throws(() => ownTransitFrom(trunkNet, { ...farQ, origin: far, params: { estimateAccess } }), /INVALID_PARAMS/, JSON.stringify(estimateAccess));
  }
});

test('hasEstimatedAccess', () => {
  assert.equal(hasEstimatedAccess(trunkNet, far, 30000), true);
  assert.equal(hasEstimatedAccess(trunkNet, 광주송정, 1), true); // 걸어갈 정류장이 있다
  assert.equal(hasEstimatedAccess(trunkNet, { lat: 33.95, lng: 126.3 }, 30000), false); // 추자도 근처 바다
  assert.equal(hasEstimatedAccess(loadTransitNetwork(), far, 30000), false); // 간선을 얹지 않은 노선망
  assert.deepEqual(OWN_TRANSIT_LONG, { maxCostSec: 21600, access: { maxM: 30000, mps: 7, detour: 1.3, baseSec: 600 } });
});
