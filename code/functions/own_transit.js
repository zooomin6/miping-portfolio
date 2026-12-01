/**
 * 자체 대중교통 시간 계산: 수도권 노선망 파일(functions/data/transit_network.json, 형식은 tools/transit_network.mjs 머리 JSDoc)
 * 위에서 출발지 하나 → 후보 여럿의 이동 시간·경로를 한 시간대(slot) 모형으로 구한다. tools/를 import하지 않는다.
 *
 * 상태(다익스트라, 모두 정수 번호):
 * - ride(e)     [0, E)          — 노선 구간 e를 타고 그 도착 정류장에 와 있음(어느 쪽에서 왔는지까지 구분 →
 *                                 지하철은 같은 노선으로 바로 되돌아가지 못한다: 방향별 배차·막차를 기다림 없이 피하지 않게).
 * - alight(s)   [E, E+N)        — 내려서 s에 서 있음(다시 걸을 수 있음).
 * - walked(s)   [E+N, E+2N)     — 걸어서 s에 왔음(탈 수만 있음 → 도보가 이어지지 않는다).
 * - 후보 k      [E+2N, E+2N+K)  — 가상 노드.
 * 탑승은 구간 단위로 접는다: alight/walked(s) → ride(e)(s에서 나가는 구간 e) = (역 안 환승) + waitRatio × 배차 + 구간 시간
 *   (급행 구간 배차는 같은 방향 일반 열차와 합친 배차 — headwayOf).
 * 계속 타기: ride(e) → ride(e′)(e의 도착 정류장에서 같은 노선 구간 e′) = 구간 시간. 지하철은 e′가 e의 출발 정류장으로 되돌아가면 건너뛴다.
 *   갈래 규칙: (e의 출발 역, e의 도착 역) 쌍이 노선의 turns에 있으면 e′는 그 쌍의 다음 역으로 가는 구간만 허용한다. 쌍이 없으면 막지 않는다.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { haversineM } from './geo.js';
import { DAY_TYPES } from './transit_slot.js';

export const OWN_TRANSIT = Object.freeze({
  walkMps: 1.2,
  walkDetour: 1.3,
  accessMaxM: 1500,
  transferWalkMaxM: 300,
  stationTransferSec: 180,
  walkOnlyMaxM: 2000,
  // 아래 두 값은 카카오 실측 515행 보정(2026-11-08 사용자 결정, calib-1-report.md: 중앙값 +55초·p90 426초).
  waitRatio: 0.2, // 순위용 기다림 = waitRatio × 배차. 출발 안내용(plannedWaitSec)은 늘 배차/2
  // 추정(segM) 버스 구간 속도 배율. express = 등급 '광역'(지역보다 먼저), 지역은 노선 id(busFactorKeyOf) (광역 1.5: 2026-11-09 카카오 광역 구간 비교)
  estimatedBusSpeedFactor: Object.freeze({ incheon: 1.5, gyeonggi: 1.5, express: 1.5 }),
  // 추정(segM) 버스 구간의 afterM 넘는 몫은 max(속도, minMps)로. 2026-11-09 광역버스 직행 구간 조사(카카오맵 웹, 320구간): 정류장당 ~4.4분 + 직선 ~15.4m/s
  estimatedBusLongLeg: Object.freeze({ afterM: 2000, minMps: 16 }),
  // 경로 고르기만: 비용 = 시간 + 환승 횟수 × 이 값. 결과 시간에는 넣지 않는다. 2026-11-09 2~6명 방 2,262쌍(카카오맵 웹 비교):
  // 0초면 21%가 카카오보다 환승이 많고, 180초에서 환승 수 일치가 가장 높았다(300초는 오히려 적게 갈아탐·시간 오차 +0.5분)
  transferPenaltySec: 180,
  rulesVersion: 'own-transit-v8',
}); // 고정: 정류장별 도보 환승 이웃 캐시가 transferWalkMaxM에 기댄다

// 먼 거리(수도권 밖) 호출용 시작값 — 실측 전 임시값. access = params.estimateAccess의 숫자 칸(origin은 부르는 쪽이 정한다)
export const OWN_TRANSIT_LONG = Object.freeze({ maxCostSec: 6 * 3600, access: Object.freeze({ maxM: 30000, mps: 7, detour: 1.3, baseSec: 600 }) });

const MAX_COST_SEC = 3 * 3600; // params.maxCostSec가 없을 때의 상한
const CELL_M = 300;
const M_PER_DEG = 111195;
const REF_COS = Math.cos((37.5 * Math.PI) / 180);
const CELL_LAT = CELL_M / M_PER_DEG;
const CELL_LNG = CELL_M / (M_PER_DEG * REF_COS);
const cellKey = (row, col) => row * 100000 + col;

/** @typedef {{ key: string, name: string, lat: number, lng: number }} Stop */
/** @typedef {{ ok: true, id: string, durationSec: number, plannedDurationSec: number, transfers: number, legs: Leg[] }
 *          | { ok: false, id: string, reason: 'noAccess'|'noRoute' }} OwnTransitResult
 *  @typedef {{ mode: 'walk'|'subway'|'bus'|'train'|'expressBus'|'air'|'estimate', lineKey?: string, name?: string, grade?: string|null,
 *              estimated?: boolean, stops?: Stop[], durationSec: number,
 *              waitSec?: number, plannedWaitSec?: number, headwaySec?: number|null, points: {lat:number,lng:number}[] }} Leg
 *  // 탑승 Leg의 durationSec = 역 안 환승 + 기다림(waitSec = waitRatio × 배차, 순위용) + 차 안 시간. legs의 durationSec 합 = 결과 durationSec.
 *  // plannedWaitSec = 배차/2(출발 안내용). 결과 plannedDurationSec = 같은 경로를 plannedWaitSec로 다시 잰 시간.
 *  // 간선(boardSec가 있는 노선: train·expressBus·air) Leg는 waitSec = plannedWaitSec = boardSec(탑승 여유), headwaySec = null.
 *  // 거리 어림 Leg(정류장이 없는 출발지 → 간선 거점, 간선 거점 → 정류장이 없는 후보): { mode: 'estimate', estimated: true, durationSec, points: [from, to] }.
 *  // stops = 승차 정류장부터 하차 정류장까지. */

/** 압축 Hourly(H) 읽기 — d = DAY_TYPES 번호, h = 시. */
function hourly(H, d, h) {
  if (!H) return null;
  const v = H.length === 2 && d > 0 ? H[1] : H[d];
  return Array.isArray(v) ? v[Math.floor((h * v.length) / 24)] ?? null : v;
}

/** slot → DAY_TYPES 번호. 잘못된 slot은 던진다(-1·소수 시면 배차가 undefined → NaN 비용으로 탐색이 끝나지 않음). */
function dayIndexOf(slot) {
  const d = DAY_TYPES.indexOf(slot.dayType);
  if (d < 0 || !Number.isInteger(slot.hour) || slot.hour < 0 || slot.hour > 23) throw new Error('INVALID_SLOT');
  return d;
}

const walkSec = (m) => (m * OWN_TRANSIT.walkDetour) / OWN_TRANSIT.walkMps;

const isObject = (v) => typeof v === 'object' && v !== null;

/** 기본값 base 위에 over의 아는 칸만 얹고, 모든 값이 유한한 양수인지 검사한다. */
function positiveOver(base, over = {}) {
  if (!isObject(over) || Object.keys(over).some((k) => !Object.hasOwn(base, k))) throw new Error('INVALID_PARAMS');
  const out = { ...base, ...over };
  if (!Object.values(out).every((v) => Number.isFinite(v) && v > 0)) throw new Error('INVALID_PARAMS');
  return out;
}

const PARAM_KEYS = { waitRatio: 1, estimatedBusSpeedFactor: 1, estimatedBusLongLeg: 1, transferPenaltySec: 1, modes: 1, trunkWindow: 1, maxCostSec: 1, estimateAccess: 1 };
const ESTIMATE_KEYS = ['origin', 'maxM', 'mps', 'detour', 'baseSec'];

/** OWN_TRANSIT 위에 한 호출용 params를 얹고 검사한다(객체, 0 ≤ waitRatio ≤ 1, 아는 칸만, 배율·긴 구간 값 > 0, 창은 0 ≤ fromHour ≤ toHour ≤ 23 정수 두 칸만, 상한 > 0, 어림 접근은 다섯 칸만·origin은 boolean·나머지 > 0). */
function paramsOf(params = {}) {
  if (!isObject(params) || Object.keys(params).some((k) => !Object.hasOwn(PARAM_KEYS, k))) throw new Error('INVALID_PARAMS');
  const { waitRatio = OWN_TRANSIT.waitRatio, transferPenaltySec = OWN_TRANSIT.transferPenaltySec, maxCostSec = MAX_COST_SEC, trunkWindow, estimateAccess } = params; // null은 기본값이 아니라 오류
  const factor = positiveOver(OWN_TRANSIT.estimatedBusSpeedFactor, params.estimatedBusSpeedFactor);
  const longLeg = positiveOver(OWN_TRANSIT.estimatedBusLongLeg, params.estimatedBusLongLeg);
  if (!(Number.isFinite(waitRatio) && waitRatio >= 0 && waitRatio <= 1)) throw new Error('INVALID_PARAMS');
  if (!(Number.isFinite(transferPenaltySec) && transferPenaltySec >= 0)) throw new Error('INVALID_PARAMS');
  if (params.modes !== undefined && params.modes !== 'subway' && params.modes !== 'bus') throw new Error('INVALID_PARAMS');
  if (!(Number.isFinite(maxCostSec) && maxCostSec > 0)) throw new Error('INVALID_PARAMS');
  if (trunkWindow !== undefined) {
    const { fromHour, toHour } = isObject(trunkWindow) ? trunkWindow : {};
    if (!(Number.isInteger(fromHour) && Number.isInteger(toHour) && fromHour >= 0 && fromHour <= toHour && toHour <= 23)) throw new Error('INVALID_PARAMS');
    if (Object.keys(trunkWindow).length !== 2) throw new Error('INVALID_PARAMS');
  }
  if (estimateAccess !== undefined) {
    const ok = isObject(estimateAccess) && Object.keys(estimateAccess).length === ESTIMATE_KEYS.length && typeof estimateAccess.origin === 'boolean'
      && ESTIMATE_KEYS.slice(1).every((k) => Number.isFinite(estimateAccess[k]) && estimateAccess[k] > 0);
    if (!ok) throw new Error('INVALID_PARAMS');
  }
  return { waitRatio, factor, longLeg, transferPenaltySec, modes: params.modes, maxCostSec, trunkWindow, estimateAccess };
}

/**
 * 노선 → estimatedBusSpeedFactor 칸(없으면 null = 배율 1). 버스만: 등급 '광역'이면 express, 아니면 노선 id(lineKey 'bus:<id>')로
 * 서울 100~124(null) · 2로 시작 = GBIS(gyeonggi) · 그 밖 = 인천(16x와 170·172·174 — 실자료 확인, 노선망 파일의 GBIS id는 모두 2로 시작).
 * tools/transit_network_seoul_bus.mjs routeKindOf와 같은 규칙이다(서울 100~124 · 2 = GBIS · 그 밖 = 인천).
 */
function busFactorKeyOf(l) {
  if (l.mode !== 'bus') return null;
  if (l.grade === '광역') return 'express';
  const id = l.lineKey.slice('bus:'.length);
  if (/^1(0\d|1\d|2[0-4])/.test(id)) return null;
  return id.startsWith('2') ? 'gyeonggi' : 'incheon';
}

const PASS_ONLY_NAME = /((가상|미정차))/;

function indexNetwork(file) {
  if (file.version !== 1) throw new Error('TRANSIT_NETWORK_VERSION');
  const N = file.stops.length;
  const L = file.lines.length;
  const lat = new Float64Array(N);
  const lng = new Float64Array(N);
  const isSubway = new Uint8Array(N);
  // 버스가 서지 않고 지나가는 지점(서울 노선 '…(가상)', '…(미정차)'). 격자에 넣지 않아 걸어서 오가지 못하고, 내리지도 못한다.
  const passOnly = new Uint8Array(N);
  const stopIdx = new Map();
  const grid = new Map();
  file.stops.forEach(([key, name, la, ln], i) => {
    lat[i] = la;
    lng[i] = ln;
    isSubway[i] = key.startsWith('subway:') ? 1 : 0;
    stopIdx.set(key, i);
    if (PASS_ONLY_NAME.test(name ?? '')) {
      passOnly[i] = 1;
      return;
    }
    const k = cellKey(Math.floor(la / CELL_LAT), Math.floor(ln / CELL_LNG));
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(i);
  });

  // 구간: 출발 정류장별로 모으고(계수 정렬, 노선 순서 유지 → 정류장 안에서 노선별로 이어짐)
  const stopStart = new Int32Array(N + 1);
  for (const l of file.lines) for (let k = 0; k < l.edges.length; k += 3) stopStart[l.edges[k] + 1] += 1;
  for (let i = 0; i < N; i += 1) stopStart[i + 1] += stopStart[i];
  const E = stopStart[N];
  const eLine = new Int32Array(E);
  const eFrom = new Int32Array(E);
  const eTo = new Int32Array(E);
  const eX = new Array(E);
  const pos = stopStart.slice(0, N);
  file.lines.forEach((l, li) => {
    for (let k = 0; k < l.edges.length; k += 3) {
      const e = pos[l.edges[k]]++;
      eLine[e] = li;
      eFrom[e] = l.edges[k];
      eTo[e] = l.edges[k + 1];
      eX[e] = l.edges[k + 2];
    }
  });

  // contStart[e] = eTo[e]에서 같은 노선으로 이어지는 구간들의 첫 번호(없으면 -1). 같은 노선 구간은 정류장 안에서 붙어 있다.
  const runStart = new Map();
  for (let e = 0; e < E; e += 1) {
    const key = eFrom[e] * L + eLine[e];
    if (!runStart.has(key)) runStart.set(key, e);
  }
  const contStart = new Int32Array(E);
  for (let e = 0; e < E; e += 1) contStart[e] = runStart.get(eTo[e] * L + eLine[e]) ?? -1;
  // 갈래 역에서 구간 u(앞 역 → 갈래 역) 다음 e는, 앞 역에서 온 열차가 이어 간 기록(turns)이 있으면 그 차례로만 탄다. 1호선 급행이
  // 구로에서 갈아타지 않고 경인선↔경부선을 이어 탔다(원자료에 그런 열차 0대, 2026-11-10 설계 B §5.4). 앞 역에서 온 열차가 모두
  // 갈래 역에서 끝나면(6호선 응암: 원자료가 순환 열차를 나눠 실음) 기록이 없어 막지 않는다
  const turnNextOf = new Map(); // `${line}|${앞 역}|${갈래 역}` → 이어 간 다음 역들
  file.lines.forEach((l, li) => {
    for (let k = 0; k < (l.turns?.length ?? 0); k += 3) {
      const key = `${li}|${l.turns[k]}|${l.turns[k + 1]}`;
      if (!turnNextOf.has(key)) turnNextOf.set(key, new Set());
      turnNextOf.get(key).add(l.turns[k + 2]);
    }
  });
  const turnNext = new Map(); // 구간 번호 u → 이어 탈 수 있는 다음 역들(막지 않으면 없음)
  for (let e = 0; e < E && turnNextOf.size > 0; e += 1) {
    const s = turnNextOf.get(`${eLine[e]}|${eFrom[e]}|${eTo[e]}`);
    if (s) turnNext.set(e, s);
  }
  const canGo = (u, e) => !turnNext.has(u) || turnNext.get(u).has(eTo[e]);
  const lineSubway = Uint8Array.from(file.lines, (l) => (l.mode === 'subway' ? 1 : 0));

  const eService = new Int32Array(E).fill(-1);
  file.services.forEach((sv, si) => {
    for (let e = stopStart[sv.at]; e < stopStart[sv.at + 1]; e += 1) {
      if (eLine[e] === sv.line && eTo[e] === sv.next) eService[e] = si;
    }
  });

  const lines = file.lines.map(({ edges, turns, ...rest }) => rest);
  const lineIdx = new Map(lines.map((l, i) => [l.lineKey, i]));
  const lineFactorKey = lines.map(busFactorKeyOf);

  // eLocal[e] = 급행 구간 e(s→t)와 같은 이름 일반 노선에서 s를 떠나 되돌아가지 않고 t에 닿는 구간(없으면 -1). 급행 기다림은 둘의 배차를 합쳐 잰다.
  const eLocal = new Int32Array(E).fill(-1);
  const reaches = (x, t, depth) => {
    if (eTo[x] === t) return true;
    for (let y = contStart[x]; depth > 0 && y >= 0 && y < stopStart[eTo[x] + 1] && eLine[y] === eLine[x]; y += 1) {
      if (eTo[y] !== eFrom[x] && canGo(x, y) && reaches(y, t, depth - 1)) return true;
    }
    return false;
  };
  for (let e = 0; e < E; e += 1) {
    const l = lines[eLine[e]];
    const local = l.lineKey.endsWith(':급행') ? lineIdx.get(l.name) : undefined;
    for (let x = stopStart[eFrom[e]]; local !== undefined && x < stopStart[eFrom[e] + 1]; x += 1) {
      if (eLine[x] === local && reaches(x, eTo[e], 30)) { eLocal[e] = x; break; } // 30 = 급행이 지나는 역 수보다 넉넉히
    }
  }

  /** 점 p에서 r m 안 정류장 [번호, 거리][]. */
  function near(p, r) {
    const out = [];
    const row0 = Math.floor(p.lat / CELL_LAT);
    const col0 = Math.floor(p.lng / CELL_LNG);
    const dr = Math.ceil(r / CELL_M);
    const dc = Math.ceil(r / ((CELL_M * Math.cos((p.lat * Math.PI) / 180)) / REF_COS));
    for (let row = row0 - dr; row <= row0 + dr; row += 1) {
      for (let col = col0 - dc; col <= col0 + dc; col += 1) {
        const cell = grid.get(cellKey(row, col));
        if (!cell) continue;
        for (const i of cell) {
          const m = haversineM(p, { lat: lat[i], lng: lng[i] });
          if (m <= r) out.push([i, m]);
        }
      }
    }
    return out;
  }
  const transferNear = new Array(N); // 정류장별 도보 환승 이웃, 처음 쓸 때 채움(호출 사이 유지)

  // 간선 거점 = 지하철·버스 정류장이 아닌 정류장(overlayTrunk가 덧붙인 것. 지하철역에 붙인 간선 정류장은 걸어서·지하철로 닿으므로 거점이 아니다)
  let hubs; // 처음 쓸 때 채움. 수가 적어 선형 탐색
  /** 점 p에서 maxM 안 간선 거점 [번호, 거리][], 가까운 순 3곳까지. */
  function nearHubs(p, maxM) {
    hubs ??= file.stops.flatMap(([key], i) => (key.startsWith('subway:') || key.startsWith('bus:') ? [] : [i]));
    return hubs.map((i) => [i, haversineM(p, { lat: lat[i], lng: lng[i] })]).filter(([, m]) => m <= maxM).sort((a, b) => a[1] - b[1]).slice(0, 3);
  }

  const stopAt = (i) => {
    const [key, name] = file.stops[i];
    return { key, name, lat: lat[i], lng: lng[i] };
  };

  return {
    datasetId: file.datasetId,
    stopOf: (key) => (stopIdx.has(key) ? stopAt(stopIdx.get(key)) : undefined),
    _: {
      N, E, lat, lng, isSubway, passOnly, stopIdx, stopStart, eLine, eFrom, eTo, eX, eService, eLocal, contStart, canGo, reaches, lineSubway,
      lines, lineIdx, lineFactorKey, services: file.services, speedMps: file.speedMps, departureUnitSec: file.departureUnitSec ?? 1,
      near, nearHubs, transferNear, stopAt,
    },
  };
}

const DEFAULT_NETWORK_URL = new URL('./data/transit_network.json', import.meta.url);
let networkFile;

/** 번들 노선망 파일 원본 객체(한 번만 읽고 매번 같은 객체). 고치지 않는다 — 간선은 overlayTrunk가 새 객체로 얹는다. */
export function readNetworkFile() {
  networkFile ??= JSON.parse(readFileSync(DEFAULT_NETWORK_URL, 'utf8'));
  return networkFile;
}

const pathCache = new Map();
const objectCache = new WeakMap();

/**
 * @param {string|URL|object} source 파일 경로·URL(경로마다 한 번 읽고 캐시) 또는 NetworkFile 객체(객체마다 캐시 — 경로 캐시와 섞이지 않음)
 * @returns {{ datasetId: string, stopOf(key: string): Stop|undefined }}
 */
export function loadTransitNetwork(source = DEFAULT_NETWORK_URL) {
  if (typeof source === 'object' && !(source instanceof URL)) {
    if (!objectCache.has(source)) objectCache.set(source, indexNetwork(source));
    return objectCache.get(source);
  }
  const url = source instanceof URL ? source : pathToFileURL(resolve(source));
  // 기본 파일은 readNetworkFile() 객체를 거쳐 색인한다(객체 캐시 → 그 객체를 직접 넘겨도 같은 색인)
  if (!pathCache.has(url.href)) pathCache.set(url.href, loadTransitNetwork(url.href === DEFAULT_NETWORK_URL.href ? readNetworkFile() : JSON.parse(readFileSync(url, 'utf8'))));
  return pathCache.get(url.href);
}

/** 배열 이진 힙(비용 최소). 오래된 항목은 꺼낼 때 버린다. */
function createHeap() {
  const cost = [];
  const node = [];
  return {
    get size() { return cost.length; },
    push(c, v) {
      let i = cost.length;
      cost.push(c);
      node.push(v);
      while (i > 0) {
        const up = (i - 1) >> 1;
        if (cost[up] <= c) break;
        cost[i] = cost[up];
        node[i] = node[up];
        i = up;
      }
      cost[i] = c;
      node[i] = v;
    },
    /** 맨 위 상태 번호를 꺼낸다(비용은 dist에서 읽는다). */
    pop() {
      const top = node[0];
      const c = cost.pop();
      const v = node.pop();
      const n = cost.length;
      if (n > 0) {
        let i = 0;
        for (;;) {
          const l = 2 * i + 1;
          if (l >= n) break;
          const r = l + 1;
          const m = r < n && cost[r] < cost[l] ? r : l;
          if (cost[m] >= c) break;
          cost[i] = cost[m];
          node[i] = node[m];
          i = m;
        }
        cost[i] = c;
        node[i] = v;
      }
      return top;
    },
    topCost() { return cost[0]; },
  };
}

/**
 * @param {{ origin: {lat:number,lng:number}, destinations: {id:string,lat:number,lng:number}[], slot: {dayType:string,hour:number},
 *           params?: { waitRatio?: number, estimatedBusSpeedFactor?: { incheon?: number, gyeonggi?: number, express?: number },
 *             estimatedBusLongLeg?: { afterM?: number, minMps?: number }, transferPenaltySec?: number,
 *             modes?: 'subway'|'bus', trunkWindow?: { fromHour: number, toHour: number }, maxCostSec?: number,
 *             estimateAccess?: { origin: boolean, maxM: number, mps: number, detour: number, baseSec: number } } }} q
 *   params = 이 호출에서만 OWN_TRANSIT의 같은 이름 값을 덮어쓴다(보정 sweep용). 범위 밖이면 INVALID_PARAMS.
 *   trunkWindow = 간선(boardSec가 있는 노선)을 탈 수 있는 출발 시 범위(없으면 slot.hour 한 시간). maxCostSec = 탐색 상한(없으면 3시간).
 *   간선은 배차를 보지 않는다: 그 요일 종류 trips의 창 안 합이 0이면 못 타고, 아니면 기다림 = boardSec. modes가 주어지면 간선은 타지 않는다.
 *   estimateAccess = 걸어갈 정류장(accessMaxM)이 없는 곳을 maxM 안 간선 거점 가까운 3곳과 직선거리 × detour ÷ mps + baseSec 초로 잇는다.
 *   출발지 → 거점은 origin: true일 때만, 거점 → 후보는 origin 값과 상관없이. 없으면 어림으로 잇지 않는다(지금까지와 같음).
 * @returns {OwnTransitResult[]} 입력 순서대로
 */
export function ownTransitFrom(network, { origin, destinations, slot, params }) {
  const g = network._;
  const { N, E, isSubway, passOnly, stopStart, eLine, eFrom, eTo, eX, eService, eLocal, contStart, canGo, lineSubway, lines, lineFactorKey, services } = g;
  const d = dayIndexOf(slot);
  const { waitRatio, factor, longLeg, transferPenaltySec: XP, modes, maxCostSec, trunkWindow, estimateAccess: est } = paramsOf(params);
  const onlySubway = modes === undefined ? -1 : modes === 'subway' ? 1 : 0; // 이 값과 다른 종류 노선은 타지 않는다(-1 = 제한 없음)
  const h = slot.hour;
  const K = destinations.length;
  const ALIGHT = E;
  const WALKED = E + N;
  const CAND = E + 2 * N;

  // 이 시간대 노선별 추정 구간 속도(m/s, 없으면 0 = 추정 구간을 못 지남)
  const lineSpeed = lines.map((l, i) => (l.speedMps ?? hourly(g.speedMps[l.mode], d, h) ?? 0) * (lineFactorKey[i] ? factor[lineFactorKey[i]] : 1));
  const segOf = (e) => {
    const x = eX[e];
    if (typeof x === 'number') {
      const v = lineSpeed[eLine[e]];
      if (!(v > 0)) return null;
      const { afterM, minMps } = longLeg;
      return lines[eLine[e]].mode === 'bus' && x > afterM ? afterM / v + (x - afterM) / Math.max(v, minMps) : x / v;
    }
    return hourly(x, d, h);
  };
  const ownHeadway = (e) => hourly(eService[e] >= 0 ? services[eService[e]].headwaySec : lines[eLine[e]].headwaySec, d, h);
  // 급행 배차 = 그 역에서 다음 급행 정차역에 닿는 열차(급행 + 같은 방향 일반)의 합친 배차. 급행만으로 재면 드문 낮 급행(1호선 수원 46분)이
  // 늘 일반에 져서, 급행 차 안 시간으로 안내하는 카카오보다 크게 느렸다(2026-11-09, 설계 §9.14)
  const headwayOf = (e) => {
    const hw = ownHeadway(e);
    const local = eLocal[e] >= 0 && hw !== null ? ownHeadway(eLocal[e]) : null;
    return local ? (hw * local) / (hw + local) : hw;
  };
  // 노선별 간선 기다림: -1 = 간선 아님(배차로 탄다), 0 = 이 호출에서 못 타는 간선(창 안에 편이 없거나 modes가 주어짐), 그 밖 = boardSec
  const { fromHour = h, toHour = h } = trunkWindow ?? {};
  const trunkWait = lines.map((l) => {
    if (l.boardSec === undefined) return -1;
    let trips = 0;
    for (let k = fromHour; k <= toHour && modes === undefined; k += 1) trips += l.trips[d][k];
    return trips > 0 ? l.boardSec : 0;
  });

  const total = CAND + K;
  const dist = new Float64Array(total).fill(Infinity); // 고르는 비용 = 시간 + 환승 × XP
  const time = new Float64Array(total); // 그 경로의 실제 시간(결과에 쓰는 값)
  const prev = new Int32Array(total).fill(-1);
  const heap = createHeap();
  const relax = (v, c, from, t) => {
    if (c > maxCostSec || c >= dist[v]) return;
    dist[v] = c;
    time[v] = t;
    prev[v] = from;
    heap.push(c, v);
  };

  const originAccess = g.near(origin, OWN_TRANSIT.accessMaxM);
  for (const [s, m] of originAccess) relax(WALKED + s, walkSec(m), -1, walkSec(m));
  const estSec = (m) => Math.round((m * est.detour) / est.mps + est.baseSec);
  // 걸어갈 정류장이 없는 출발지: 간선 거점에 걸어서 온 것처럼(탈 수만 있음) 어림 시간으로 놓는다
  const originEst = est?.origin && originAccess.length === 0 ? g.nearHubs(origin, est.maxM) : [];
  for (const [s, m] of originEst) relax(WALKED + s, estSec(m), -1, estSec(m));
  const originHasAccess = originAccess.length + originEst.length > 0;
  const candAt = new Map(); // 정류장 → [후보 번호, 도보 초][]
  const candHasAccess = [];
  const candEst = []; // 후보가 어림으로만 이어졌는지
  const walkOnly = [];
  let pending = 0;
  destinations.forEach((dest, k) => {
    const acc = g.near(dest, OWN_TRANSIT.accessMaxM);
    for (const [s, m] of acc) {
      if (!candAt.has(s)) candAt.set(s, []);
      candAt.get(s).push([k, walkSec(m)]);
    }
    candEst[k] = false;
    for (const [s, m] of est && acc.length === 0 ? g.nearHubs(dest, est.maxM) : []) { // 걸어갈 정류장이 없는 후보: 거점에서 내려 어림 시간으로
      if (!candAt.has(s)) candAt.set(s, []);
      candAt.get(s).push([k, estSec(m)]);
      candEst[k] = true;
    }
    candHasAccess[k] = acc.length > 0 || candEst[k];
    const direct = haversineM(origin, dest);
    walkOnly[k] = direct <= OWN_TRANSIT.walkOnlyMaxM;
    if (walkOnly[k]) relax(CAND + k, walkSec(direct), -1, walkSec(direct));
    if (walkOnly[k] || (candHasAccess[k] && originHasAccess)) pending += 1;
  });

  const board = (s, c0, t0, u) => {
    for (let e = stopStart[s]; e < stopStart[s + 1]; e += 1) {
      const tw = trunkWait[eLine[e]];
      if (tw >= 0) { // 간선: 구간 시간은 그 요일 종류의 sec 그대로(null = 그 요일 종류에 안 다님)
        const sec = tw > 0 ? eX[e][d] : null;
        if (sec !== null) relax(e, c0 + tw + sec, u, t0 + tw + sec);
        continue;
      }
      if (onlySubway >= 0 && lineSubway[eLine[e]] !== onlySubway) continue;
      const hw = headwayOf(e);
      if (hw === null) continue;
      const sec = segOf(e);
      if (sec !== null) relax(e, c0 + waitRatio * hw + sec, u, t0 + waitRatio * hw + sec);
    }
  };

  while (pending > 0 && heap.size > 0) {
    const c = heap.topCost();
    const u = heap.pop();
    if (c > dist[u]) continue;
    if (u >= CAND) {
      pending -= 1;
    } else if (u < ALIGHT) {
      const t = eTo[u];
      const li = eLine[u];
      const back = lineSubway[li] ? eFrom[u] : -1; // 버스는 노선 배차라 회차 지점을 지나 계속 타도 된다
      for (let e = contStart[u]; e >= 0 && e < stopStart[t + 1] && eLine[e] === li; e += 1) {
        if (eTo[e] === back || !canGo(u, e)) continue;
        const sec = segOf(e);
        if (sec !== null) relax(e, c + sec, u, time[u] + sec);
      }
      if (!passOnly[t]) relax(ALIGHT + t, c, u, time[u]); // 서지 않는 지점에서는 내리지 못한다
    } else if (u < WALKED) {
      const s = u - ALIGHT;
      const tu = time[u];
      const xfer = isSubway[s] ? OWN_TRANSIT.stationTransferSec : 0;
      // 내린 뒤 다시 타는 길(같은 역에서 · 걸어서)에만 환승 벌점을 얹는다. 출발지에서 걸어 온 정류장(WALKED)에는 벌점이 없다.
      board(s, c + xfer + XP, tu + xfer, u);
      g.transferNear[s] ??= g.near({ lat: g.lat[s], lng: g.lng[s] }, OWN_TRANSIT.transferWalkMaxM).filter(([v]) => v !== s);
      for (const [v, m] of g.transferNear[s]) relax(WALKED + v, c + walkSec(m) + XP, u, tu + walkSec(m));
      for (const [k, sec] of candAt.get(s) ?? []) relax(CAND + k, c + sec, u, tu + sec);
    } else {
      board(u - WALKED, c, time[u], u);
    }
  }

  return destinations.map((dest, k) => {
    const { id } = dest;
    if (dist[CAND + k] === Infinity) {
      const reason = !originHasAccess || !candHasAccess[k] ? 'noAccess' : 'noRoute';
      return { ok: false, id, reason };
    }
    const chain = [];
    for (let v = CAND + k; v !== -1; v = prev[v]) chain.push(v);
    chain.reverse();

    const legs = [];
    const point = (p) => ({ lat: p.lat, lng: p.lng });
    let lastCost = 0;
    let lastPoint = point(origin);
    let lastStop = -1;
    let ride = null;
    let rideStart = 0;
    let plannedExtra = 0; // Σ(배차/2 − waitRatio × 배차)
    const walkLeg = (to, c) => legs.push({ mode: 'walk', durationSec: Math.round(c) - Math.round(lastCost), points: [lastPoint, to] });
    const estimateLeg = (to, c) => legs.push({ mode: 'estimate', estimated: true, durationSec: Math.round(c) - Math.round(lastCost), points: [lastPoint, to] });
    for (const v of chain) {
      const c = time[v];
      if (v >= CAND) {
        // 어림으로만 이어진 후보에 정류장에서 닿았으면 어림 구간(prev -1 = 출발지에서 바로 걸어 옴)
        (candEst[k] && prev[v] !== -1 ? estimateLeg : walkLeg)(point(dest), c);
      } else if (v >= WALKED) {
        const s = v - WALKED;
        const stop = g.stopAt(s);
        // 어림 출발이면 걸어갈 정류장이 없으므로 출발지에서 바로 온 정류장(prev -1)은 모두 어림 구간이다
        (originEst.length > 0 && prev[v] === -1 ? estimateLeg : walkLeg)(point(stop), c);
        [lastCost, lastPoint, lastStop] = [c, point(stop), s];
      } else if (v >= ALIGHT) {
        ride.durationSec = Math.round(c) - Math.round(rideStart);
        ride.points = ride.stops.map(point);
        legs.push(ride);
        ride = null;
        const s = v - ALIGHT;
        [lastCost, lastPoint, lastStop] = [c, point(g.stopAt(s)), s];
      } else {
        const e = v;
        if (!ride) {
          const line = lines[eLine[e]];
          const trunk = line.boardSec !== undefined; // 간선은 순위용·출발 안내용 기다림이 같다(boardSec) → plannedExtra 없음
          const hw = trunk ? null : headwayOf(e);
          ride = {
            mode: line.mode, lineKey: line.lineKey, name: line.name, grade: line.grade, estimated: false,
            stops: [g.stopAt(lastStop)], durationSec: 0, waitSec: trunk ? line.boardSec : waitRatio * hw,
            plannedWaitSec: trunk ? line.boardSec : hw / 2, headwaySec: hw, points: [],
          };
          rideStart = lastCost;
          if (!trunk) plannedExtra += hw / 2 - waitRatio * hw;
        }
        ride.stops.push(g.stopAt(eTo[e]));
        if (typeof eX[e] === 'number') ride.estimated = true;
      }
    }
    const rides = legs.filter((l) => l.mode !== 'walk' && l.mode !== 'estimate').length;
    return {
      ok: true, id, durationSec: Math.round(time[CAND + k]), plannedDurationSec: Math.round(time[CAND + k] + plannedExtra),
      transfers: Math.max(0, rides - 1), legs,
    };
  });
}

/** 출발지 accessMaxM 안에 노선망 정류장이 하나라도 있는지. */
export function hasTransitAccess(network, point) {
  return network._.near(point, OWN_TRANSIT.accessMaxM).length > 0;
}

/** 1.5 km(accessMaxM) 안에 정류장이 있거나 maxM 안에 간선 거점이 있는지(estimateAccess로 이을 수 있는 곳인지). */
export function hasEstimatedAccess(network, point, maxM) {
  return hasTransitAccess(network, point) || network._.nearHubs(point, maxM).length > 0;
}

/** 장거리 방의 노선망 밖 판정(계산·카드 경로 공통): 수도권 밖 사람은 어림 접근까지, 안 사람은 1.5 km. */
export function hasLongAccess(network, point, outside) {
  return outside ? hasEstimatedAccess(network, point, OWN_TRANSIT_LONG.access.maxM) : hasTransitAccess(network, point);
}

/** 같은 구간을 따라가 보는 최대 정류장 수. 실제 구간(수십 정류장)보다 넉넉히 잡는다. 더 긴 구간은 이 안에 닿는 노선만 모은다(고른 노선은 늘 있다). */
const CO_SERVING_MAX_STOPS = 60;

/**
 * 탈것 구간(`leg.lineKey`, 탄 정류장 = stops[0], 내린 정류장 = 마지막)과 같은 수단으로 같은 정류장에서 타서 되돌아가지 않고 같은 정류장에 닿는 노선들(표시용).
 * 고른 노선이 맨 앞, 나머지는 이름 순, 이름 중복 없음. 모르는 노선이면 빈 배열, 모르는 정류장이면 고른 노선만. 간선은 묶지 않는다(고른 노선만).
 * @returns {{ name: string, lineKey: string, mode: string, grade: string|null }[]}
 */
export function coServingLines(network, leg) {
  const g = network._;
  const chosen = g.lineIdx.get(leg.lineKey);
  if (chosen === undefined) return [];
  const a = g.stopIdx.get(leg.stops[0].key);
  const b = g.stopIdx.get(leg.stops[leg.stops.length - 1].key);
  const found = new Set([chosen]);
  if (a !== undefined && b !== undefined) {
    for (let x = g.stopStart[a]; x < g.stopStart[a + 1]; x += 1) {
      const li = g.eLine[x];
      const same = g.lineSubway[li] === g.lineSubway[chosen] && g.lines[li].boardSec === undefined && g.lines[chosen].boardSec === undefined;
      if (!found.has(li) && same && g.reaches(x, b, CO_SERVING_MAX_STOPS)) found.add(li);
    }
  }
  const others = [...found].filter((li) => li !== chosen).map((li) => g.lines[li]).sort((p, q) => (p.name < q.name ? -1 : p.name > q.name ? 1 : 0));
  const out = [];
  for (const l of [g.lines[chosen], ...others]) {
    if (!out.some((o) => o.name === l.name)) out.push({ name: l.name, lineKey: l.lineKey, mode: l.mode, grade: l.grade ?? null });
  }
  return out;
}

/** 도착 시각(ms)과 걸리는 초 → 출발 시각(ms). 걸리는 초는 순위용 durationSec가 아니라 plannedDurationSec(기다림 = 배차/2)를 넘긴다(2부). */
export function departAtOf(arriveAtMs, durationSec) {
  return arriveAtMs - durationSec * 1000;
}

/**
 * 지하철 측정 구간이면 승차역(stops[0]→stops[1]) 출발 시각 중 afterSec(운행일 0시부터 초) 이후 count개, 아니면 [](표시용).
 * @returns {{ sec: number, headsign: string|null }[]}
 */
export function nextDepartures(network, leg, slot, afterSec, count = 2) {
  if (leg.mode !== 'subway' || !leg.stops || leg.stops.length < 2) return [];
  const g = network._;
  const li = g.lineIdx.get(leg.lineKey);
  const a = g.stopIdx.get(leg.stops[0].key);
  const b = g.stopIdx.get(leg.stops[1].key);
  if (li === undefined || a === undefined || b === undefined) return [];
  let sv = null;
  for (let e = g.stopStart[a]; e < g.stopStart[a + 1]; e += 1) {
    if (g.eLine[e] === li && g.eTo[e] === b && g.eService[e] >= 0) sv = g.services[g.eService[e]];
  }
  if (!sv?.departures) return [];
  const di = dayIndexOf(slot);
  const list = sv.departures.length === 2 && di > 0 ? sv.departures[1] : sv.departures[di];
  const out = [];
  for (const t of list ?? []) {
    const sec = t * g.departureUnitSec;
    if (sec < afterSec) continue;
    out.push({ sec, headsign: sv.headsign ?? null });
    if (out.length === count) break;
  }
  return out;
}
