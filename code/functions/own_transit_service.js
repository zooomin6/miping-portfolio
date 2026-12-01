/**
 * 방이 우리 대중교통 계산을 쓸지 카카오를 쓸지 가르고, 시간대를 고르고, 출발지별 우리 시간표를 미리 만든다(firebase 없는 순수 모듈).
 * 켠 방에서는 대중교통 쌍을 카카오에 묻지 않는다. 자동차만 카카오모빌리티를 부른다.
 */
import { haversineM } from './geo.js';
import { OWN_TRANSIT, coServingLines, departAtOf, hasTransitAccess, ownTransitFrom } from './own_transit.js';
import { slotOf } from './transit_slot.js';
import { TRUNK_MODES } from './trunk.js';

/** 우리 대중교통 계산 스위치. true로 배포한다(켜져 있다). 되돌릴 때는 false로 바꿔 다시 배포하면 서버는 카카오로 잰다. 테스트는 `deps.ownTransitEnabled`로 켜고 끈다. */
export const OWN_TRANSIT_ENABLED = true;

/** 노선망이 닿지 않는(출발지 근처에 역·정류장이 없는) 대중교통 대상을 `excluded`로 옮긴다. 자동차는 판정 밖이다. */
export function screenCoverage({ targets, excluded }, network) {
  const kept = [];
  const out = [...excluded];
  for (const t of targets) {
    if (t.transportMode !== 'car' && !hasTransitAccess(network, t)) out.push({ uid: t.uid, reason: 'outOfCoverage' });
    else kept.push(t);
  }
  return { targets: kept, excluded: out };
}

/** 미래 약속(when)이 있으면 약속 시각의 시간대, 아니면 지금의 시간대. */
export function transitSlotFor({ meetingAtMillis, when, nowMs }) {
  return slotOf(when ? meetingAtMillis : nowMs);
}

/** 결과에 남기는 `algorithm.transit` 값. */
export function transitInfoOf(network, slot) {
  return { source: 'own', datasetId: network.datasetId, rulesVersion: OWN_TRANSIT.rulesVersion, slot };
}

/** 대중교통 출발지마다 ownTransitFrom을 한 번 불러 `${originId}|${stationId}` → 결과 표를 만든다. 자동차 출발지는 넣지 않는다. */
export function ownTravelTable(network, { origins, stations, slot }) {
  const destinations = stations.map((s) => ({ id: s.stationId, lat: s.lat, lng: s.lng }));
  const table = new Map();
  for (const o of origins) {
    if (o.transportMode === 'car') continue;
    for (const r of ownTransitFrom(network, { origin: { lat: o.lat, lng: o.lng }, destinations, slot })) table.set(`${o.originId}|${r.id}`, r);
  }
  return table;
}

/** measureRoutePairs의 `deps.travelTime` 자리에 꽂는다. 자동차는 카카오, 대중교통은 표에서 찾고(표의 실패·빈칸은 noRoute) 카카오를 부르지 않는다. */
export function ownTravelTimeAdapter(table, stationIdAt, kakaoTravelTime) {
  return async (from, to, opts) => {
    if (opts.mode === 'car') return kakaoTravelTime(from, to, opts);
    const r = table.get(`${from.originId}|${stationIdAt(to)}`);
    if (!r?.ok) return { ok: false, reason: 'noRoute' };
    return { ok: true, durationSec: r.durationSec, transfers: r.transfers, distanceM: Math.round(haversineM(from, to)) }; // 거리는 직선
  };
}

/** 약속 시각(ms)과 plannedDurationSec → 권장 출발 시각(ms). */
export function departAtMillisOf(meetingAtMillis, plannedDurationSec) {
  return departAtOf(meetingAtMillis, plannedDurationSec);
}

/** 지하철·간선 역 이름은 끝의 '역'을 뗀다('서울역'은 그대로). 괄호는 둔다. 버스는 그대로. */
export function stationLabel(name, mode) {
  return (mode === 'subway' || TRUNK_MODES.includes(mode)) && name !== '서울역' ? name.replace(/(?<=.)역$/, '') : name;
}

const lineTypeOf = (l) => (l.mode === 'subway' ? (l.lineKey.endsWith(':급행') ? '급행' : null) : l.grade ?? null);

/**
 * 우리 구간 → 카카오 구간 모양(travel_time.js transitLegOf)에 waitSec·estimated를 더한 것. `vehicles`는 같은 정류장 사이를 가는 노선 모두(표시용, 고른 노선이 맨 앞).
 * 어림 구간(`estimate`, 정류장이 없는 곳 ↔ 간선 거점)은 걷기 모양에 `estimated: true`, 간선 구간(기차·고속버스·항공)은 타는 구간 모양에 늘 `estimated: true`다.
 */
export function routeLegOf(leg, network) {
  if (leg.mode === 'walk' || leg.mode === 'estimate') { // 어림 구간은 걷기 모양에 mode·estimated만 다르다
    return {
      mode: leg.mode, durationSec: leg.durationSec, distanceM: Math.round(haversineM(leg.points[0], leg.points[1])), points: leg.points,
      line: null, lineType: null, fromStop: null, toStop: null, stopCount: 0, stops: [], vehicles: [], guidance: null,
      waitSec: 0, estimated: leg.mode === 'estimate',
    };
  }
  const lineType = lineTypeOf(leg);
  const trunk = TRUNK_MODES.includes(leg.mode); // 간선은 같이 서는 노선을 찾지 않고, 시간은 평균이라 estimated
  const vehicles = (trunk ? [leg] : [leg, ...coServingLines(network, leg).filter((l) => l.lineKey !== leg.lineKey)]).map((l) => ({ name: l.name, type: lineTypeOf(l) }));
  const stops = leg.stops.map((s) => stationLabel(s.name, leg.mode));
  return {
    mode: leg.mode, durationSec: leg.durationSec, distanceM: null, points: leg.stops.map(({ lat, lng }) => ({ lat, lng })),
    line: leg.name, lineType, fromStop: stops[0], toStop: stops[stops.length - 1], stopCount: stops.length, stops,
    vehicles, guidance: null, waitSec: Math.round(leg.waitSec), estimated: trunk || Boolean(leg.estimated),
  };
}

/** ownTransitFrom 결과 한 건 → `transitRoute`와 같은 모양의 경로. 실패(noAccess·noRoute)는 모두 noRoute. */
export function ownRouteOf(result, network) {
  if (!result.ok) return { ok: false, reason: 'noRoute' };
  return {
    ok: true, durationSec: result.durationSec, plannedDurationSec: result.plannedDurationSec, distanceM: null, transfers: result.transfers,
    fareValue: null, legs: result.legs.map((leg) => routeLegOf(leg, network)),
  };
}

/** 성공 결과의 구간에 간선(열차·고속버스·항공)이나 거리 어림(estimate)이 하나라도 있는가. */
export function usesTrunk(result) {
  return Boolean(result.ok) && result.legs.some((l) => l.mode === 'estimate' || TRUNK_MODES.includes(l.mode));
}

/** 다른 경로 종류와 카드 순서. */
export const ALTERNATIVE_KINDS = ['fastest', 'subwayOnly', 'busOnly', 'fewestTransfers'];

/** 환승 최소 계산의 환승 1회 비용(초). 고르는 비용에만 쓰고 결과 시간에는 넣지 않는다. */
export const FEWEST_TRANSFERS_PENALTY_SEC = 3600;

const KIND_PARAMS = {
  fastest: undefined,
  subwayOnly: { modes: 'subway' },
  busOnly: { modes: 'bus' },
  fewestTransfers: { transferPenaltySec: FEWEST_TRANSFERS_PENALTY_SEC },
};

/** 같은 길 판정 키: 타는 구간의 lineKey 순서(걷기는 무시). ownTransitFrom 원결과에서 만든다(ownRouteOf 모양에는 lineKey가 없다). */
export function rideKeyOf(result) {
  return result.legs.filter((l) => l.mode !== 'walk').map((l) => l.lineKey).join('|');
}

/**
 * 한 출발지 → 한 후보까지 다른 경로 최대 4장. 4번 계산(기본·지하철만·버스만·환승 최소) 뒤 길이 없는 것은 빼고,
 * 같은 길은 `ALTERNATIVE_KINDS` 앞 순서 카드 한 장으로 합쳐 꼬리표를 모두 단다. 순서 = 각 카드의 첫 꼬리표 순서.
 * 'fastest'는 순위에 쓰는 기본 계산 결과다. 고르는 비용이 시간 + 환승 × 페널티라 제한 계산이 시간은 더 짧을 수 있는데, 그런 카드는 뺀다(가장 빠름이 늘 가장 짧다).
 */
export function otherRoutesOf(network, { origin, to, slot }) {
  const cards = [];
  let fastestSec = null;
  for (const kind of ALTERNATIVE_KINDS) {
    const [result] = ownTransitFrom(network, { origin, destinations: [{ id: 'to', lat: to.lat, lng: to.lng }], slot, params: KIND_PARAMS[kind] });
    if (!result.ok) continue;
    if (kind === 'fastest') fastestSec = result.durationSec;
    else if (fastestSec !== null && result.durationSec < fastestSec) continue;
    const key = rideKeyOf(result);
    const same = cards.find((c) => c.key === key);
    if (same) same.tags.push(kind);
    else cards.push({ key, tags: [kind], route: ownRouteOf(result, network) });
  }
  // 걷기만 하는 길(탈것 없음, key '')은 네 계산이 모두 같은 걷기를 내 꼬리표가 다 붙는다 — "지하철만·버스만"이
  // 거짓이 되므로 'fastest' 하나만 남긴다(2026-11-27 설계). 새 꼬리표는 만들지 않는다: 옛 앱이 모르는 값을 글자 그대로 보인다.
  return cards.map(({ key, tags, route }) => ({
    tags: key === '' && tags[0] === 'fastest' ? ['fastest'] : tags,
    route,
  }));
}
