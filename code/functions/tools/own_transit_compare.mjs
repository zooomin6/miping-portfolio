/**
 * 자체 대중교통 시간(own_transit.js) vs 카카오 실측 비교 도구 (설계: 자체 대중교통 시간 설계 3장·5.8).
 * 차이 = 우리 − 카카오(초). 통과 = |중앙값| ≤ 300초 && 절대차 p90 ≤ 600초.
 *
 * 실행(functions/에서):
 *   node tools/own_transit_compare.mjs --existing        # ../output/two-person-ranking-2026-10-28/results.json 재사용, 호출 없음
 *   node tools/own_transit_compare.mjs --bench           # 자료 읽기·계산 속도
 *   node tools/own_transit_compare.mjs --live --stats --limit N [--regions 서울,경기,인천] [--seed S]  # 카카오 N회 이내, 통계만 저장(행·좌표·카카오 값 없음)
 *   node tools/own_transit_compare.mjs --sweep           # 보정 격자(runSweep): --existing 쌍 + 최신 rows-live.json 행을 다시 계산, 호출 없음
 * --live는 --stats와 함께일 때만 동작한다(카카오 원자료 저장 막기). --stats만 주어도 실패한다.
 * --existing·--sweep은 저장된 카카오 자료를 읽으므로 2026-12-31 삭제 뒤 동작하지 않는다. --existing은 kakaoSec 행을 다시 저장하니 B 동안 돌리지 않는다.
 * 결과: ../output/own-transit-accuracy-<YYYYMMDD>/ (rows.json·summary.json, --sweep은 sweep.json).
 *       --live --stats는 ../output/own-transit-live-stats-<YYYYMMDD>/summary-<HHmmss>-<지역들>.json 하나(통계만).
 * 카카오 키는 ../env.json에서 읽고 출력하지 않는다.
 */
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { haversineM } from '../geo.js';
import { slotOf } from '../transit_slot.js';
import { OWN_TRANSIT, loadTransitNetwork, ownTransitFrom } from '../own_transit.js';
import { CAPITAL_STATION_RADIUS_M, findCircleStations } from '../station_food_supply.js';
import { transitRoute } from '../travel_time.js';
import bundled from '../data/station_food_supply.json' with { type: 'json' };

const PASS_MEDIAN_SEC = 300;
const PASS_P90_SEC = 600;
const CAPITAL = ['서울', '경기', '인천'];
const LIVE_CANDIDATES_PER_PAIR = 3;
/** --sweep 격자 기본값(runSweep 참고). */
export const SWEEP_GRID = { waitRatio: [0, 0.1, 0.2, 0.3, 0.5], incheon: [1, 1.25, 1.5, 1.75], gyeonggi: [1, 1.25, 1.5], express: [1, 1.5, 2] };
/** KST(UTC+9) 날짜 YYYYMMDD. */
const kstYmd = (ms = Date.now()) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10).replaceAll('-', '');
const root = (rel) => new URL(`../../${rel}`, import.meta.url);

/**
 * 출발지 → 시·도. 설계 5.8·`makeCapitalAreaCheck`와 같은 규칙: 5km 안, 시·도(6번째 칸)가 적힌 가장 가까운 역의 시·도, 없으면 null.
 * @param {{lat:number,lng:number}} point
 * @param {Array} stations `station_food_supply.json`의 stations 행 [id, name, lat, lng, density, region]
 */
export function regionOfPoint(point, stations = bundled.stations) {
  let best = null;
  let bestM = Infinity;
  for (const s of stations) {
    if (s[5] == null) continue;
    const d = haversineM(point, { lat: s[2], lng: s[3] });
    if (d < bestM) { bestM = d; best = s; }
  }
  return best !== null && bestM <= CAPITAL_STATION_RADIUS_M ? best[5] : null;
}

const kindOf = (legs) => {
  if (legs.every((l) => l.mode === 'walk')) return 'walkOnly';
  return legs.some((l) => l.mode === 'bus') ? 'withBus' : 'subwayOnly';
};

/** 진단용으로 줄인 legs: 탑승 구간은 승·하차 정류장 key·이름 포함. */
const compactLeg = (l) => ({
  mode: l.mode, name: l.name ?? null, estimated: Boolean(l.estimated), waitSec: l.waitSec ?? null, durationSec: l.durationSec,
  ...(l.stops ? { fromKey: l.stops[0].key, fromName: l.stops[0].name, toKey: l.stops.at(-1).key, toName: l.stops.at(-1).name } : {}),
});

/**
 * @param {Array} pairs Pair[] (머리 JSDoc·계획서 Task 9)
 * @param {{ compute: (from, tos: object[], slot) => object[] }} deps `ownTransitFrom`을 감싼 함수
 */
export function comparePairs(pairs, { compute }) {
  return pairs.map((p) => {
    const [res] = compute(p.from, [p.to], slotOf(p.measuredAtMs));
    // 입력 칸만 옮긴다: 다시 계산하는 행(rows-live.json)의 지난 legs·reason 같은 결과 칸은 따라오지 않는다.
    const base = {
      roomId: p.roomId, candidateId: p.candidateId, originId: p.originId, from: p.from, to: p.to,
      kakaoSec: p.kakaoSec, measuredAtMs: p.measuredAtMs, region: p.region, ...(p.kakaoLegs ? { kakaoLegs: p.kakaoLegs } : {}),
    };
    if (!res.ok) return { ...base, ownSec: null, diffSec: null, kind: null, estimatedLeg: false, reason: res.reason };
    return {
      ...base, ownSec: res.durationSec, diffSec: res.durationSec - p.kakaoSec, kind: kindOf(res.legs),
      estimatedLeg: res.legs.some((l) => l.estimated), legs: res.legs.map(compactLeg),
    };
  });
}

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const nearestRank = (a, q) => [...a].sort((x, y) => x - y)[Math.ceil(q * a.length) - 1];

function stats(rows) {
  if (rows.length === 0) return { n: 0, medianDiffSec: null, p90AbsDiffSec: null, pass: false };
  const medianDiffSec = median(rows.map((r) => r.diffSec));
  const p90AbsDiffSec = nearestRank(rows.map((r) => Math.abs(r.diffSec)), 0.9);
  return { n: rows.length, medianDiffSec, p90AbsDiffSec, pass: Math.abs(medianDiffSec) <= PASS_MEDIAN_SEC && p90AbsDiffSec <= PASS_P90_SEC };
}

const group = (rows, keyOf) => {
  const g = {};
  for (const r of rows) (g[keyOf(r)] ??= []).push(r);
  return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, stats(v)]));
};

/** 지하철 → (걷기 뒤) 지하철에서 내린 역과 탄 역의 이름은 같은데 key가 다른 경우(카탈로그에서 갈라진 같은 이름 역). */
function sameNameTransferOf(legs = []) {
  const rides = legs.filter((l) => l.mode !== 'walk');
  for (let i = 1; i < rides.length; i += 1) {
    const [a, b] = [rides[i - 1], rides[i]];
    if (a.mode === 'subway' && b.mode === 'subway' && a.toName === b.fromName && a.toKey !== b.fromKey) return a.toName;
  }
  return null;
}

export function summarize(rows) {
  const ok = rows.filter((r) => r.ownSec != null);
  const examples = [];
  let count = 0;
  for (const r of ok) {
    const station = sameNameTransferOf(r.legs);
    if (station === null) continue;
    count += 1;
    if (examples.length < 5) examples.push({ roomId: r.roomId, candidateId: r.candidateId, originId: r.originId, station });
  }
  return {
    ...stats(ok),
    within5Rate: ok.length === 0 ? null : Math.round((ok.filter((r) => Math.abs(r.diffSec) <= PASS_MEDIAN_SEC).length / ok.length) * 1000) / 1000,
    failed: rows.length - ok.length,
    byRegion: group(ok, (r) => r.region ?? 'null'),
    byKind: group(ok, (r) => r.kind),
    byEstimated: group(ok, (r) => String(r.estimatedLeg)),
    sameNameTransfer: { count, examples },
  };
}

/** 방마다 후보별 최대 시간(사람들 중)이 가장 작은 후보가 우리·카카오에서 같은 비율. 모든 사람의 값이 있는 후보만 본다. */
export function top1Agreement(rows) {
  const rooms = new Map();
  for (const r of rows) {
    const room = rooms.get(r.roomId) ?? { origins: new Set(), cands: new Map() };
    rooms.set(r.roomId, room);
    room.origins.add(r.originId);
    const c = room.cands.get(r.candidateId) ?? new Map();
    room.cands.set(r.candidateId, c);
    c.set(r.originId, r);
  }
  let agree = 0;
  let total = 0;
  for (const { origins, cands } of rooms.values()) {
    const full = [...cands].filter(([, c]) => c.size === origins.size && [...c.values()].every((r) => r.ownSec != null));
    if (full.length === 0) continue;
    const best = (pick) => full.reduce((m, [id, c]) => {
      const v = Math.max(...[...c.values()].map(pick));
      return v < m.v ? { v, id } : m;
    }, { v: Infinity, id: null }).id;
    total += 1;
    if (best((r) => r.ownSec) === best((r) => r.kakaoSec)) agree += 1;
  }
  return total === 0 ? 0 : agree / total;
}

const pickBest = (combos) => {
  const near = combos.filter((c) => c.medianDiffSec !== null && Math.abs(c.medianDiffSec) <= PASS_MEDIAN_SEC);
  return (near.length > 0 ? near : combos).reduce((b, c) => (c.p90AbsDiffSec < b.p90AbsDiffSec ? c : b));
};

/**
 * 보정 격자 두 단계(카카오 호출 없음): 1단계 = 배율 1로 waitRatio만, 2단계 = 1단계에서 가장 좋은 waitRatio로 배율 조합 전부.
 * 가장 좋음 = |중앙값| ≤ 300초 중 절대차 p90 최소(없으면 전체 중). 비교는 durationSec(순위 시간). top1은 existing 방만.
 * @param {{ existing: object[], live: object[] }} sets Pair[] 둘
 * @param {{ computeFor: (params: object) => Function, grid?: typeof SWEEP_GRID }} deps computeFor = params로 ownTransitFrom을 감싼 compute
 */
export function runSweep({ existing, live }, { computeFor, grid = SWEEP_GRID }) {
  const t0 = performance.now();
  const evaluate = (stage, waitRatio, incheon = 1, gyeonggi = 1, express = 1) => {
    const params = { waitRatio, estimatedBusSpeedFactor: { incheon, gyeonggi, express } };
    const compute = computeFor(params);
    const ex = comparePairs(existing, { compute });
    const rows = [...ex, ...comparePairs(live, { compute })];
    const ok = rows.filter((r) => r.ownSec != null);
    return { stage, params, ...stats(ok), failed: rows.length - ok.length, byRegion: group(ok, (r) => r.region ?? 'null'), top1: top1Agreement(ex) };
  };
  const stage1 = grid.waitRatio.map((w) => evaluate(1, w));
  const w = pickBest(stage1).params.waitRatio;
  const stage2 = [];
  for (const i of grid.incheon) for (const g of grid.gyeonggi) for (const x of grid.express) stage2.push(evaluate(2, w, i, g, x));
  const combos = [...stage1, ...stage2];
  return { combos, best: pickBest(combos), runtimeMs: Math.round(performance.now() - t0) };
}

/** results.json의 `results` → { pairs, kakaoFailed }. A/B 경로를 쌍의 a/b 좌표에 잇는다. */
export function pairsFromExisting(results, regionOf) {
  const pairs = [];
  let kakaoFailed = 0;
  for (const room of results) {
    const measuredAtMs = Date.parse(room.measuredAt);
    for (const c of room.primaries) {
      for (const r of c.routes) {
        if (!r.ok) { kakaoFailed += 1; continue; }
        const from = { lat: (r.originId === 'A' ? room.a : room.b).lat, lng: (r.originId === 'A' ? room.a : room.b).lng };
        pairs.push({
          roomId: room.no, candidateId: c.stationId, originId: r.originId, from, to: { lat: c.lat, lng: c.lng },
          kakaoSec: r.durationSec, measuredAtMs, region: regionOf(from),
        });
      }
    }
  }
  return { pairs, kakaoFailed };
}

export function parseCli(argv) {
  const { values } = parseArgs({ args: argv, options: {
    existing: { type: 'boolean' }, live: { type: 'boolean' }, stats: { type: 'boolean' }, bench: { type: 'boolean' }, sweep: { type: 'boolean' },
    limit: { type: 'string' }, regions: { type: 'string' }, seed: { type: 'string' },
  } });
  if (values.stats && !values.live) throw new Error('STATS_NEEDS_LIVE');
  if (values.live && !values.stats) throw new Error('LIVE_NEEDS_STATS');
  const mode = values.live ? 'liveStats' : values.bench ? 'bench' : values.existing ? 'existing' : values.sweep ? 'sweep' : null;
  if (mode === null) throw new Error('USAGE: --existing | --bench | --sweep | --live --stats --limit N [--regions 서울,경기,인천] [--seed S]');
  const limit = Number(values.limit);
  if (mode === 'liveStats' && !(Number.isInteger(limit) && limit > 0)) throw new Error('LIMIT_REQUIRED');
  const seed = values.seed === undefined ? Number(kstYmd()) : Number(values.seed);
  const regions = values.regions ? values.regions.split(',') : CAPITAL;
  const bad = regions.filter((r) => !CAPITAL.includes(r));
  if (bad.length > 0) throw new Error(`INVALID_REGIONS: ${bad.join(',')} (서울,경기,인천 중에서)`);
  return { mode, limit, regions, seed };
}

const mulberry32 = (a) => () => {
  a = (a + 0x6D2B79F5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** 카카오 경로 구간(travel_time.js transitRoute legs) → 진단용으로 줄인 것. */
const compactKakaoLeg = (l) => ({ mode: l.mode, name: l.line ?? null, durationSec: l.durationSec, fromStop: l.fromStop ?? null, toStop: l.toStop ?? null });

/**
 * 무작위 수도권 출발지 쌍 → 중간 원 안 후보(중심에 가까운 순 3곳) → 카카오 호출. 카카오 호출 수는 `limit`을 넘지 않는다
 * (후보 하나 = 2회라 남은 한도가 2 미만이면 새 후보를 시작하지 않는다). 카카오 오류·쿼터면 그때까지의 쌍을 두고 멈춘다.
 * @returns {Promise<{ pairs: object[], kakaoCalls: number, stoppedReason: string }>}
 */
export async function liveRun({ limit, regions, seed }, { stations = bundled.stations, findStations = findCircleStations, kakao, now = Date.now }) {
  const rand = mulberry32(seed);
  const origins = stations.filter((s) => regions.includes(s[5]));
  if (origins.length === 0) throw new Error(`NO_ORIGIN_STATIONS: ${regions.join(',')}`);
  const pick = () => origins[Math.floor(rand() * origins.length)];
  const pairs = [];
  let kakaoCalls = 0;
  try {
  for (let attempt = 0; attempt < limit * 50 && kakaoCalls + 2 <= limit; attempt += 1) {
    const [a, b] = [pick(), pick()].map(([, name, lat, lng, , region]) => ({ name, lat, lng, region }));
    const distM = haversineM(a, b);
    if (distM < 3000 || distM > 25000) continue;
    const center = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
    const { stations: found } = await findStations({ center, radiusM: distM / 2 });
    const cands = found.filter((c) => !String(c.id).startsWith('hotspot:'))
      .sort((x, y) => haversineM(center, x) - haversineM(center, y)).slice(0, LIVE_CANDIDATES_PER_PAIR);
    for (const c of cands) {
      if (kakaoCalls + 2 > limit) return { pairs, kakaoCalls, stoppedReason: 'limit' };
      for (const [originId, o] of [['A', a], ['B', b]]) {
        kakaoCalls += 1;
        const measuredAtMs = now();
        let r;
        try {
          r = await kakao({ lat: o.lat, lng: o.lng }, { lat: c.lat, lng: c.lng });
        } catch (e) {
          return { pairs, kakaoCalls, stoppedReason: e?.kind ?? 'kakaoError' };
        }
        if (!r.ok) continue;
        pairs.push({
          roomId: `live-${attempt}`, candidateId: c.id, originId, from: { lat: o.lat, lng: o.lng }, to: { lat: c.lat, lng: c.lng },
          kakaoSec: r.durationSec, measuredAtMs, region: o.region, kakaoLegs: (r.legs ?? []).map(compactKakaoLeg),
        });
      }
    }
  }
  } catch (e) {
    // 로컬 단계 오류(후보 조회 등): 그때까지 모은 쌍은 저장할 수 있게 돌려준다.
    return { pairs, kakaoCalls, stoppedReason: `local:${e?.message ?? e}` };
  }
  return { pairs, kakaoCalls, stoppedReason: 'limit' };
}

/** 통계만. 행 배열·좌표·kakaoSec·kakaoLegs는 담지 않는다(설계 §3·5.5). */
export function liveStatsReport(rows, { kakaoCalls, stoppedReason, seed, measuredAt, rulesVersion, datasetId }) {
  const { n, medianDiffSec, p90AbsDiffSec, pass, within5Rate, failed, byRegion, byKind, byEstimated, sameNameTransfer } = summarize(rows);
  return {
    n, medianDiffSec, p90AbsDiffSec, pass, within5Rate, failed, byRegion, byKind, byEstimated,
    sameNameTransferCount: sameNameTransfer.count, kakaoCalls, stoppedReason, seed, measuredAt, rulesVersion, datasetId,
  };
}

/** liveRun → comparePairs → liveStatsReport. `write`는 요약 한 번만 부른다(멈춤·오류여도 행은 어디에도 쓰지 않는다). */
export async function runLiveStats(cli, { kakao, compute, write, now = Date.now, stations, findStations, meta }) {
  const live = await liveRun(cli, { kakao, now, stations, findStations });
  const rows = comparePairs(live.pairs, { compute });
  const ms = now();
  const report = liveStatsReport(rows, {
    kakaoCalls: live.kakaoCalls, stoppedReason: live.stoppedReason, seed: cli.seed, measuredAt: new Date(ms).toISOString(), ...meta,
  });
  const hhmmss = new Date(ms + 9 * 3600 * 1000).toISOString().slice(11, 19).replaceAll(':', '');
  write(`summary-${hhmmss}-${cli.regions.join('-')}.json`, report);
  return report;
}

function save(suffix, rows, summary) {
  const dir = root(`output/own-transit-accuracy-${kstYmd()}/`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL(`rows${suffix}.json`, dir), JSON.stringify(rows));
  writeFileSync(new URL(`summary${suffix}.json`, dir), JSON.stringify(summary, null, 2));
  return dir.pathname;
}

function makeCompute(params) {
  const network = loadTransitNetwork();
  return (from, tos, slot) => ownTransitFrom(network, { origin: from, destinations: tos.map((t, i) => ({ id: String(i), lat: t.lat, lng: t.lng })), slot, params });
}

/** 가장 최근 own-transit-accuracy-<YYYYMMDD>/rows-live.json(URL), 없으면 null. */
function latestLiveRows() {
  const out = root('output/');
  const dirs = readdirSync(out).filter((d) => /^own-transit-accuracy-\d{8}$/.test(d) && existsSync(new URL(`${d}/rows-live.json`, out))).sort();
  return dirs.length > 0 ? new URL(`${dirs.at(-1)}/rows-live.json`, out) : null;
}

const regionCell = (s) => (s ? `${s.medianDiffSec}/${s.p90AbsDiffSec}/${s.n}` : '-');
const sweepLine = ({ stage, params: { waitRatio, estimatedBusSpeedFactor: f }, n, failed, medianDiffSec, p90AbsDiffSec, pass, byRegion, top1 }) =>
  `${stage} | wr=${waitRatio} inc=${f.incheon} gg=${f.gyeonggi} ex=${f.express} | n=${n} fail=${failed} med=${medianDiffSec} p90=${p90AbsDiffSec} pass=${pass ? 'Y' : 'N'}` +
  ` | 서울 ${regionCell(byRegion['서울'])} 경기 ${regionCell(byRegion['경기'])} 인천 ${regionCell(byRegion['인천'])} | top1=${top1.toFixed(2)}`;

function sweepMain() {
  const { results } = JSON.parse(readFileSync(root('output/two-person-ranking-2026-10-28/results.json'), 'utf8'));
  const { pairs: existing } = pairsFromExisting(results, (p) => regionOfPoint(p));
  const livePath = latestLiveRows();
  const live = livePath ? JSON.parse(readFileSync(livePath, 'utf8')) : [];
  console.log(`existing ${existing.length} + live ${live.length} (${livePath ? livePath.pathname : 'rows-live.json 없음'})`);
  console.log('stage | params | 전체 n·실패·중앙값·p90·통과 | 지역별 중앙값/p90/n | top1(기존 방)');
  const out = runSweep({ existing, live }, { computeFor: makeCompute });
  for (const c of out.combos) console.log(sweepLine(c));
  console.log(`best: ${sweepLine(out.best)}`);
  console.log(`runtime: ${(out.runtimeMs / 1000).toFixed(1)}s`);
  const dir = root(`output/own-transit-accuracy-${kstYmd()}/`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL('sweep.json', dir), JSON.stringify({ grid: SWEEP_GRID, existingN: existing.length, liveN: live.length, liveFrom: livePath?.pathname ?? null, ...out }, null, 2));
  console.log(`saved: ${dir.pathname}sweep.json`);
}

function bench() {
  const t0 = performance.now();
  const network = loadTransitNetwork();
  const loadMs = performance.now() - t0;
  const { results } = JSON.parse(readFileSync(root('output/two-person-ranking-2026-10-28/results.json'), 'utf8'));
  const room = results[0];
  const dests = room.primaries.slice(0, 6).map((c, i) => ({ id: String(i), lat: c.lat, lng: c.lng }));
  const slot = slotOf(Date.parse(room.measuredAt));
  const runMs = [];
  for (let i = 0; i < 5; i += 1) {
    const t = performance.now();
    ownTransitFrom(network, { origin: room.a, destinations: dests, slot });
    runMs.push(Math.round((performance.now() - t) * 10) / 10);
  }
  return { loadMs: Math.round(loadMs), candidates: dests.length, computeMsRuns: runMs, firstComputeMs: runMs[0] };
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  if (cli.mode === 'bench') { console.log(JSON.stringify(bench(), null, 2)); return; }
  if (cli.mode === 'sweep') { sweepMain(); return; }
  const compute = makeCompute();
  if (cli.mode === 'existing') {
    const { results } = JSON.parse(readFileSync(root('output/two-person-ranking-2026-10-28/results.json'), 'utf8'));
    const { pairs, kakaoFailed } = pairsFromExisting(results, (p) => regionOfPoint(p));
    const rows = comparePairs(pairs, { compute });
    const summary = { ...summarize(rows), top1Agreement: top1Agreement(rows), kakaoFailedSkipped: kakaoFailed };
    const dir = save('', rows, summary);
    console.log(JSON.stringify(summary, null, 2));
    console.log(`saved: ${dir}`);
    return;
  }
  const apiKey = JSON.parse(readFileSync(root('env.json'), 'utf8')).KAKAO_REST_API_KEY;
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('API_KEY_MISSING');
  // transitRoute = transitDurationSec와 같은 한 번 호출·같은 경로 선택에 구간(legs)까지
  const dir = root(`output/own-transit-live-stats-${kstYmd()}/`);
  const report = await runLiveStats(cli, {
    kakao: (from, to) => transitRoute(from, to, { apiKey }), compute,
    meta: { rulesVersion: OWN_TRANSIT.rulesVersion, datasetId: loadTransitNetwork().datasetId },
    write: (name, obj) => { mkdirSync(dir, { recursive: true }); writeFileSync(new URL(name, dir), JSON.stringify(obj, null, 2)); },
  });
  console.log(JSON.stringify(report, null, 2));
  console.log(`saved: ${dir.pathname}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // 카카오 어댑터 오류 메시지에는 URL·키가 섞일 수 있어 kind만 출력한다.
    console.error(e?.kind ? `ROUTE_${e.kind}` : /^[A-Z_]+(:|$)/.test(e?.message ?? '') ? e.message : 'Compare did not run.');
    process.exitCode = 1;
  });
}
