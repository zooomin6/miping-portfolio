/**
 * own_transit_compare.mjs — 자체 대중교통 시간 vs 카카오 실측 비교. 네트워크·카카오 호출 없음.
 *
 * 실행: cd functions && node --test tools/own_transit_compare.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  comparePairs, summarize, top1Agreement, parseCli, pairsFromExisting, regionOfPoint, liveRun, runSweep, liveStatsReport, runLiveStats,
} from './own_transit_compare.mjs';

const pt = { lat: 37.5, lng: 127 };
const pair = (o = {}) => ({
  roomId: 'r', candidateId: 'c', originId: 'A', from: pt, to: pt, kakaoSec: 1000, measuredAtMs: 0, region: '서울', ...o,
});
const leg = (mode, extra = {}) => ({ mode, durationSec: 100, ...extra });
const okRes = (sec, legs = [leg('subway')]) => [{ ok: true, id: 'x', durationSec: sec, transfers: 0, legs }];
const rowsFrom = (diffs) => diffs.map((d) => ({ ownSec: 1000 + d, diffSec: d, kakaoSec: 1000, kind: 'subwayOnly', estimatedLeg: false, region: '서울' }));

test('summarize: 중앙값·nearest-rank p90·통과 판정', () => {
  const s = summarize(rowsFrom([-60, 0, 120, 700]));
  assert.equal(s.medianDiffSec, 60);
  assert.equal(s.p90AbsDiffSec, 700);
  assert.equal(s.pass, false);
  assert.equal(summarize(rowsFrom([-100, 0, 200])).pass, true);
});

test('계산 실패 행은 failed로 세고 통계에서 뺀다', () => {
  const rows = [...rowsFrom([100, 300]), { ownSec: null, diffSec: null, kind: null, estimatedLeg: false, region: '서울', reason: 'noRoute' }];
  const s = summarize(rows);
  assert.equal(s.failed, 1);
  assert.equal(s.n, 2);
  assert.equal(s.medianDiffSec, 200);
});

test('지하철만·버스 포함·도보만, 추정 구간 포함 여부로 나눠 센다', () => {
  const results = {
    s: okRes(900, [leg('walk'), leg('subway'), leg('walk')]),
    b: okRes(900, [leg('subway'), leg('bus', { estimated: true })]),
    w: okRes(900, [leg('walk')]),
  };
  const compute = (from, [to]) => results[to.id];
  const rows = comparePairs(['s', 'b', 'w'].map((id) => pair({ to: { ...pt, id } })), { compute });
  assert.deepEqual(rows.map((r) => r.kind), ['subwayOnly', 'withBus', 'walkOnly']);
  assert.deepEqual(rows.map((r) => r.estimatedLeg), [false, true, false]);
  const s = summarize(rows);
  assert.deepEqual([s.byKind.subwayOnly.n, s.byKind.withBus.n, s.byKind.walkOnly.n], [1, 1, 1]);
  assert.deepEqual([s.byEstimated.true.n, s.byEstimated.false.n], [1, 2]);
  assert.equal(s.byRegion['서울'].n, 3);
});

test('measuredAt 시간대로 계산한다', () => {
  let got;
  const compute = (from, tos, slot) => { got = slot; return okRes(1100); };
  const [row] = comparePairs([pair({ measuredAtMs: Date.parse('2026-10-28T12:38:02.894Z') })], { compute });
  assert.deepEqual(got, { dayType: 'weekday', hour: 21 });
  assert.equal(row.diffSec, 100);
  const failed = comparePairs([pair()], { compute: () => [{ ok: false, id: 'x', reason: 'noRoute' }] })[0];
  assert.deepEqual([failed.ownSec, failed.diffSec, failed.kind, failed.reason], [null, null, null, 'noRoute']);
});

test('다시 계산하는 행에 지난 결과 칸(reason·legs 등)이 따라오지 않는다', () => {
  const stale = pair({ kakaoLegs: [{ mode: 'subway' }], reason: 'noRoute', kind: 'walkOnly', ownSec: 1, diffSec: 2, legs: [{ mode: 'walk' }] });
  const [row] = comparePairs([stale], { compute: () => okRes(900, [leg('subway')]) });
  assert.equal(row.reason, undefined);
  assert.deepEqual([row.ownSec, row.kind, row.legs.map((l) => l.mode)], [900, 'subwayOnly', ['subway']]);
  assert.deepEqual(row.kakaoLegs, [{ mode: 'subway' }]);
});

test('같은 이름 다른 역 사이 지하철 노선 갈아타기를 센다', () => {
  const ride = (name, fromKey, fromName, toKey, toName) => leg('subway', { name, stops: [{ key: fromKey, name: fromName }, { key: toKey, name: toName }] });
  // 3호선으로 신사(key 1)에서 내려, 같은 이름의 다른 역(key 2)에서 신분당선을 탄다
  const split = [ride('3호선', 'k:A', '압구정', 'k:1', '신사'), leg('walk'), ride('신분당선', 'k:2', '신사', 'k:B', '강남')];
  // 같은 역에서 갈아타면 세지 않는다
  const same = [ride('3호선', 'k:A', '압구정', 'k:1', '신사'), ride('신분당선', 'k:1', '신사', 'k:B', '강남')];
  const queue = [split, same];
  const rows = comparePairs([pair(), pair()], { compute: () => okRes(900, queue.shift()) });
  const out = summarize(rows).sameNameTransfer;
  assert.equal(out.count, 1);
  assert.equal(out.examples.length, 1);
});

test('top1Agreement: 2방 중 1방 일치 → 0.5', () => {
  const r = (roomId, candidateId, originId, ownSec, kakaoSec) => ({ roomId, candidateId, originId, ownSec, kakaoSec });
  const rows = [
    // 방1: 우리 값·카카오 모두 c1이 최대시간 최소
    r(1, 'c1', 'A', 500, 500), r(1, 'c1', 'B', 900, 900), r(1, 'c2', 'A', 800, 800), r(1, 'c2', 'B', 1500, 1500),
    // 방2: 우리 값은 c1, 카카오는 c2
    r(2, 'c1', 'A', 500, 900), r(2, 'c1', 'B', 600, 1200), r(2, 'c2', 'A', 700, 600), r(2, 'c2', 'B', 800, 700),
  ];
  assert.equal(top1Agreement(rows), 0.5);
});

test('--live는 --stats와 함께만, --limit 없으면 실패한다', () => {
  assert.throws(() => parseCli(['--live', '--limit', '10']), /LIVE_NEEDS_STATS/);
  assert.throws(() => parseCli(['--live', '--stats']), /LIMIT_REQUIRED/);
  assert.throws(() => parseCli(['--live', '--stats', '--limit', '0']), /LIMIT_REQUIRED/);
  const c = parseCli(['--live', '--stats', '--limit', '10', '--regions', '서울,경기', '--seed', '7']);
  assert.deepEqual([c.mode, c.limit, c.regions, c.seed], ['liveStats', 10, ['서울', '경기'], 7]);
  assert.throws(() => parseCli(['--stats']), /STATS_NEEDS_LIVE/);
  assert.throws(() => parseCli(['--existing', '--stats']), /STATS_NEEDS_LIVE/);
  assert.throws(() => parseCli(['--sweep', '--stats']), /STATS_NEEDS_LIVE/);
  assert.throws(() => parseCli(['--bench', '--stats']), /STATS_NEEDS_LIVE/);
  assert.equal(parseCli(['--existing']).mode, 'existing');
});

test('summarize: within5Rate는 |차이| ≤ 300초 비율(소수 3자리), 지역별 stats에는 없다', () => {
  const s = summarize(rowsFrom([100, -299, 301, 600]));
  assert.equal(s.within5Rate, 0.5);
  assert.equal(summarize(rowsFrom([0, 300, 900])).within5Rate, 0.667);
  assert.equal(s.byRegion['서울'].within5Rate, undefined);
});

const metaOf = { kakaoCalls: 4, stoppedReason: 'limit', seed: 7, measuredAt: '2026-11-10T04:00:00.000Z', rulesVersion: 'own-transit-v6', datasetId: 'transit-x' };

test('liveStatsReport에는 행·좌표·카카오 값이 없다', () => {
  const rows = comparePairs(
    [pair({ kakaoLegs: [{ mode: 'bus' }] }), pair({ region: '경기', kakaoSec: 700 })],
    { compute: () => okRes(1100, [leg('subway')]) },
  );
  const out = liveStatsReport(rows, metaOf);
  const json = JSON.stringify(out);
  for (const bad of ['kakaoSec', 'kakaoLegs', '"lat"', '"rows"']) assert.ok(!json.includes(bad), bad);
  assert.equal(out.n, 2);
  for (const k of ['medianDiffSec', 'p90AbsDiffSec', 'within5Rate', 'byRegion', 'rulesVersion', 'datasetId']) assert.ok(k in out, k);
  assert.deepEqual([out.kakaoCalls, out.stoppedReason, out.seed], [4, 'limit', 7]);
});

test('runLiveStats는 멈춰도 행을 쓰지 않는다', async () => {
  const stations = [
    ['s1', 'a', 37.50, 127.00, 1, '서울'], ['s2', 'b', 37.55, 127.05, 1, '서울'], ['s3', 'c', 37.52, 127.02, 1, '서울'],
  ];
  const findStations = async () => ({ stations: [{ id: 'c1', lat: 37.52, lng: 127.02 }, { id: 'c2', lat: 37.53, lng: 127.03 }] });
  let calls = 0;
  const kakao = async () => {
    calls += 1;
    if (calls === 3) throw Object.assign(new Error('x'), { kind: 'limitExceeded' });
    return { ok: true, durationSec: 600, legs: [{ mode: 'bus', durationSec: 600 }] };
  };
  const writes = [];
  await runLiveStats(
    { limit: 50, regions: ['서울'], seed: 1 },
    { kakao, compute: () => okRes(700), write: (name, obj) => writes.push([name, obj]), now: () => Date.parse('2026-11-10T04:05:06Z'), stations, findStations, meta: { rulesVersion: 'v', datasetId: 'd' } },
  );
  assert.equal(writes.length, 1);
  assert.match(writes[0][0], /^summary-/);
  const json = JSON.stringify(writes[0][1]);
  for (const bad of ['kakaoSec', 'kakaoLegs', '"lat"', '"rows"']) assert.ok(!json.includes(bad), bad);
  assert.equal(writes[0][1].stoppedReason, 'limitExceeded');
  assert.equal(writes[0][1].n, 2);
});

test('results.json의 A/B를 a/b 좌표에 잇고 카카오 ok=false 행은 뺀다', () => {
  const results = [{
    no: 7, a: { name: 'a', lat: 1, lng: 2 }, b: { name: 'b', lat: 3, lng: 4 }, measuredAt: '2026-10-28T12:38:02.894Z',
    primaries: [{ stationId: 'st1', name: 'S', lat: 5, lng: 6, routes: [
      { originId: 'A', ok: true, durationSec: 100, transfers: 0 },
      { originId: 'B', ok: false, reason: 'x' },
    ] }, { stationId: 'st2', name: 'T', lat: 7, lng: 8, routes: [{ originId: 'B', ok: true, durationSec: 200, transfers: 1 }] }],
  }];
  const { pairs, kakaoFailed } = pairsFromExisting(results, () => '서울');
  assert.equal(kakaoFailed, 1);
  assert.equal(pairs.length, 2);
  assert.deepEqual(pairs[0], {
    roomId: 7, candidateId: 'st1', originId: 'A', from: { lat: 1, lng: 2 }, to: { lat: 5, lng: 6 },
    kakaoSec: 100, measuredAtMs: Date.parse('2026-10-28T12:38:02.894Z'), region: '서울',
  });
  assert.deepEqual([pairs[1].originId, pairs[1].from], ['B', { lat: 3, lng: 4 }]);
});

test('regionOfPoint: 5km 안 시·도 있는 가장 가까운 역, 시·도 빈 역은 건너뛴다', () => {
  const stations = [
    ['near-empty', 'n', 37.5001, 127, 1, null], // 가장 가깝지만 시·도 없음 → 건너뜀
    ['mid', 'm', 37.51, 127, 1, '경기'],
    ['far', 'f', 37.52, 127, 1, '서울'],
    ['out', 'o', 37.9, 127, 1, '인천'], // 5km 밖
  ];
  assert.equal(regionOfPoint({ lat: 37.5, lng: 127 }, stations), '경기');
  assert.equal(regionOfPoint({ lat: 37.8, lng: 127 }, stations), null);
  assert.equal(regionOfPoint({ lat: 37.9, lng: 127 }, stations), '인천');
});

test('liveRun: 카카오 호출은 limit을 넘지 않고, 오류에서 깨끗이 멈춘다', async () => {
  const stations = [
    ['s1', 'a', 37.50, 127.00, 1, '서울'], ['s2', 'b', 37.55, 127.05, 1, '서울'], ['s3', 'c', 37.52, 127.02, 1, '서울'],
  ];
  const findStations = async () => ({ stations: [{ id: 'c1', lat: 37.52, lng: 127.02 }, { id: 'c2', lat: 37.53, lng: 127.03 }] });
  let calls = 0;
  const kakao = async () => { calls += 1; return { ok: true, durationSec: 600 }; };
  const out = await liveRun({ limit: 5, regions: ['서울'], seed: 1 }, { stations, findStations, kakao, now: () => 0 });
  assert.equal(calls, 4); // 후보 하나에 2회 — 5회 한도에서 3번째 후보는 시작하지 않는다
  assert.equal(out.pairs.length, 4);
  assert.equal(out.stoppedReason, 'limit');

  calls = 0;
  const failing = async () => { calls += 1; if (calls === 3) { const e = new Error('x'); e.kind = 'quota'; throw e; } return { ok: true, durationSec: 600 }; };
  const out2 = await liveRun({ limit: 50, regions: ['서울'], seed: 1 }, { stations, findStations, kakao: failing, now: () => 0 });
  assert.equal(out2.stoppedReason, 'quota');
  assert.equal(out2.pairs.length, 2);

  // 후보 조회가 두 번째 쌍에서 던져도 첫 쌍은 남는다
  let finds = 0;
  const flaky = async () => { finds += 1; if (finds === 2) throw new Error('BOOM'); return findStations(); };
  const out3 = await liveRun({ limit: 50, regions: ['서울'], seed: 1 }, { stations, findStations: flaky, kakao, now: () => 0 });
  assert.equal(out3.stoppedReason, 'local:BOOM');
  assert.equal(out3.pairs.length, 4);
});

test('liveRun: 카카오가 고른 경로 구간을 kakaoLegs로 남긴다(호출은 그대로 한 번)', async () => {
  const stations = [['s1', 'a', 37.50, 127.00, 1, '서울'], ['s2', 'b', 37.55, 127.05, 1, '서울']];
  const findStations = async () => ({ stations: [{ id: 'c1', lat: 37.52, lng: 127.02 }] });
  let calls = 0;
  const kakao = async () => {
    calls += 1;
    return { ok: true, durationSec: 600, legs: [
      { mode: 'walk', durationSec: 60, line: null, fromStop: null, toStop: null, points: [] },
      { mode: 'bus', durationSec: 540, line: '9201', lineType: '광역', fromStop: '송도', toStop: '강남', points: [], stops: ['송도', '강남'] },
    ] };
  };
  const out = await liveRun({ limit: 2, regions: ['서울'], seed: 1 }, { stations, findStations, kakao, now: () => 0 });
  assert.equal(calls, 2);
  assert.deepEqual(out.pairs[0].kakaoLegs, [
    { mode: 'walk', name: null, durationSec: 60, fromStop: null, toStop: null },
    { mode: 'bus', name: '9201', durationSec: 540, fromStop: '송도', toStop: '강남' },
  ]);
});

test('runSweep: 1단계 waitRatio(배율 1) → 가장 좋은 waitRatio에서 2단계 배율, 조합마다 통계', () => {
  // 우리 시간 = 카카오 + 1000×waitRatio − 인천 쌍이면 (incheon−1)×400. 가장 좋음 = |중앙값| ≤ 300 중 p90 최소.
  const seen = [];
  const computeFor = (params) => {
    seen.push(params);
    return (from, [to]) => okRes(1000 + 1000 * params.waitRatio - (to.inc ? (params.estimatedBusSpeedFactor.incheon - 1) * 400 : 0));
  };
  const room = (candidateId, originId, region, inc) => pair({ roomId: 1, candidateId, originId, region, to: { ...pt, inc } });
  const existing = [room('c1', 'A', '서울', false), room('c1', 'B', '인천', true), room('c2', 'A', '서울', false), room('c2', 'B', '인천', true)];
  const live = [pair({ roomId: 'live-0', region: '경기' })];
  const grid = { waitRatio: [0.5, 0], incheon: [1, 2], gyeonggi: [1], express: [1] };
  const out = runSweep({ existing, live }, { computeFor, grid });
  assert.equal(out.combos.length, 4);
  assert.deepEqual(out.combos.map((c) => [c.stage, c.params.waitRatio, c.params.estimatedBusSpeedFactor.incheon]), [[1, 0.5, 1], [1, 0, 1], [2, 0, 1], [2, 0, 2]]);
  assert.deepEqual(seen[0].estimatedBusSpeedFactor, { incheon: 1, gyeonggi: 1, express: 1 });
  const c = out.combos[3]; // waitRatio 0, 인천 2 → 인천 쌍 −400
  assert.deepEqual([c.n, c.medianDiffSec, c.p90AbsDiffSec, c.pass, c.failed], [5, 0, 400, true, 0]);
  assert.deepEqual(c.byRegion['인천'], { n: 2, medianDiffSec: -400, p90AbsDiffSec: 400, pass: false });
  assert.deepEqual([c.byRegion['서울'].n, c.byRegion['경기'].n], [2, 1]);
  assert.equal(c.top1, 1); // 기존 방만
  assert.deepEqual(out.best.params, { waitRatio: 0, estimatedBusSpeedFactor: { incheon: 1, gyeonggi: 1, express: 1 } });
  assert.equal(typeof out.runtimeMs, 'number');
  assert.equal(parseCli(['--sweep']).mode, 'sweep');
});

test('--regions는 서울·경기·인천만, 역 없는 지역은 명확한 오류', async () => {
  assert.throws(() => parseCli(['--live', '--stats', '--limit', '5', '--regions', '서울,부산']), /INVALID_REGIONS: 부산/);
  const kakao = async () => assert.fail('no call');
  await assert.rejects(liveRun({ limit: 5, regions: ['인천'], seed: 1 }, { stations: [['s', 'a', 37.5, 127, 1, '서울']], kakao }), /NO_ORIGIN_STATIONS: 인천/);
});
