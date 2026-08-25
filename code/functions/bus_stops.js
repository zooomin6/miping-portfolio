/**
 * 버스 승차 좌표 → 공급자 정류소 ID (docs/next-steps.md §6-3-1).
 *
 * 카카오는 정류장 이름만 주고, 도착 API는 별도 ID를 받는다:
 *
 *   서울       arsId(화면 번호) + stId(도착 조회)
 *   경기·인천  cityCode + nodeId(TAGO 도착 조회)
 *
 * 🔴 **서울을 먼저 찾고 없을 때만 TAGO로 간다.** TAGO 근접 검색은 강남역에서도 인천
 * 광역버스 소속 정류장을 돌려준다. 순서를 뒤집으면 서울 정류장을 인천 것으로 확정한다.
 *
 * 정류장은 움직이지 않으므로 매핑에는 TTL이 없다. 실시간 도착값은 이 파일에 저장하지 않는다.
 *
 * ⚠️ firebase를 임포트하지 않는다. Firestore는 [firestoreBusStopCache]의 `db`로 주입한다.
 */
import { createHash } from 'node:crypto';

import { ArrivalsError, encodeServiceKey } from './arrivals.js';
import { geoKey, haversineM } from './geo.js';

const BUS_STOP_COLLECTION = 'busStopCache';
const DEFAULT_TIMEOUT_MS = 4000;
const MAX_DISTANCE_M = 500;

/** 좌표와 정류장 이름을 함께 넣는다. 큰 역의 길 건너 정류장을 같은 칸으로 합치면 안 된다. */
export function busStopCacheKey({ name, lat, lng }) {
  const normalizedName = String(name ?? '').replace(/\s+/g, '').trim();
  const point = { lat: Number(lat), lng: Number(lng) };
  return createHash('sha256')
    .update(`${geoKey(point)}:${normalizedName}`)
    .digest('hex');
}

/** TTL 없는 Firestore 영구 캐시. `busStopCache/{해시}`는 보안 규칙에서 클라이언트를 막는다. */
export function firestoreBusStopCache(db, { now = () => Date.now() } = {}) {
  const stops = db.collection(BUS_STOP_COLLECTION);

  return {
    async read(query) {
      const snapshot = await stops.doc(busStopCacheKey(query)).get();
      if (!snapshot.exists) return null;
      return cachedStopOf(snapshot.data());
    },

    async write(query, value) {
      await stops.doc(busStopCacheKey(query)).set({
        ...value,
        queryName: query.name,
        queryLat: query.lat,
        queryLng: query.lng,
        resolvedAt: now(),
      });
    },
  };
}

function cachedStopOf(data) {
  if (data?.provider === 'seoul' && data.stId) {
    return {
      provider: 'seoul',
      name: data.name ?? null,
      lat: asNumber(data.lat),
      lng: asNumber(data.lng),
      // 🔴 arsId는 표시용, stId는 도착 조회용이다. 하나로 합치지 않는다.
      arsId: data.arsId ?? null,
      stId: data.stId,
    };
  }
  if (data?.provider === 'tago' && data.cityCode && data.nodeId) {
    return {
      provider: 'tago',
      name: data.name ?? null,
      lat: asNumber(data.lat),
      lng: asNumber(data.lng),
      cityCode: data.cityCode,
      nodeId: data.nodeId,
    };
  }
  // 옛 문서나 반쯤 쓰인 문서를 정류소로 인정하지 않는다.
  return null;
}

/**
 * 정류소를 하나 찾는다. 캐시 → 서울 → TAGO 순서다.
 *
 * @returns 서울/TAGO 매핑 또는 null. 못 찾은 값은 영구 캐시하지 않는다.
 */
export async function resolveBusStop(
  query,
  {
    apiKey,
    cache = null,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {},
) {
  const normalized = normalizeQuery(query);
  if (!normalized) return null;

  const cached = await cache?.read(normalized);
  if (cached) return cached;

  // 🔴 TAGO보다 반드시 먼저다. 강남역 TAGO 결과는 인천 소속 광역버스 정류장이다.
  const seoul = await findSeoulBusStop(normalized, { apiKey, fetchImpl, timeoutMs });
  if (seoul) {
    await cache?.write(normalized, seoul);
    return seoul;
  }

  const tago = await findTagoBusStop(normalized, { apiKey, fetchImpl, timeoutMs });
  if (tago) await cache?.write(normalized, tago);
  return tago;
}

function normalizeQuery(query) {
  const name = typeof query?.name === 'string' ? query.name.trim() : '';
  const lat = asNumber(query?.lat);
  const lng = asNumber(query?.lng);
  if (!name || lat === null || lng === null) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { name, lat, lng };
}

/** 서울 정류소 이름 검색 뒤 요청 좌표에서 500m 안의 가장 가까운 정류소를 고른다. */
export async function findSeoulBusStop(
  query,
  { apiKey, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const url =
    'http://ws.bus.go.kr/api/rest/stationinfo/getStationByName' +
    `?serviceKey=${encodeServiceKey(apiKey)}&resultType=json` +
    `&stSrch=${encodeURIComponent(query.name)}`;
  const body = parseJson(
    await fetchText(url, { fetchImpl, timeoutMs }),
    '서울 버스 정류소',
  );
  const headerCode = String(body?.msgHeader?.headerCd ?? '');
  if (headerCode !== '0') {
    console.warn(
      `[bus_stops] 서울 정류소 오류 headerCd=${headerCode} msg=${body?.msgHeader?.headerMsg}`,
    );
    throw new ArrivalsError({
      kind: 'upstreamHttp',
      providerCode: headerCode || null,
      message: `서울 버스 정류소 오류: ${body?.msgHeader?.headerMsg ?? headerCode}`,
    });
  }

  const rows = toArray(body?.msgBody?.itemList)
    .map(seoulStopOf)
    .filter((stop) => stop !== null && stop.stId);
  return nearestWithin(rows, query);
}

function seoulStopOf(row) {
  // ⑦ 실측: 경위도는 tmX/tmY다. posX/posY는 위경도가 아닌 서울 TM 좌표다.
  const lat = asNumber(row?.tmY);
  const lng = asNumber(row?.tmX);
  if (lat === null || lng === null) return null;
  return {
    provider: 'seoul',
    name: row?.stNm ?? null,
    lat,
    lng,
    arsId: row?.arsId ?? null,
    stId: row?.stId ?? null,
  };
}

/** 서울에서 못 찾았을 때만 호출하는 TAGO 반경 500m 검색. */
export async function findTagoBusStop(
  query,
  { apiKey, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const url =
    'https://apis.data.go.kr/1613000/BusSttnInfoInqireService/getCrdntPrxmtSttnList' +
    `?serviceKey=${encodeServiceKey(apiKey)}&_type=json&numOfRows=20` +
    `&gpsLati=${query.lat}&gpsLong=${query.lng}`;
  const text = await fetchText(url, { fetchImpl, timeoutMs });
  const body = parsePortalBody(text);
  const rows = toArray(body?.response?.body?.items?.item)
    .map(tagoStopOf)
    .filter((stop) => stop !== null && stop.cityCode && stop.nodeId);
  return nearestWithin(rows, query);
}

function tagoStopOf(row) {
  const lat = asNumber(row?.gpslati);
  const lng = asNumber(row?.gpslong);
  if (lat === null || lng === null) return null;
  return {
    provider: 'tago',
    name: row?.nodenm ?? null,
    lat,
    lng,
    cityCode: row?.citycode ?? null,
    nodeId: row?.nodeid ?? null,
  };
}

function nearestWithin(stops, query) {
  if (stops.length === 0) return null;
  const ranked = stops
    .map((stop) => ({ stop, distanceM: haversineM(query, stop) }))
    .sort((a, b) => a.distanceM - b.distanceM);
  return ranked[0].distanceM <= MAX_DISTANCE_M ? ranked[0].stop : null;
}

async function fetchText(url, { fetchImpl, timeoutMs }) {
  let response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || /timeout/i.test(error?.message ?? '');
    throw new ArrivalsError({
      kind: timedOut ? 'timeout' : 'upstreamHttp',
      message: `버스 정류소 호출 실패: ${error?.message ?? error}`,
    });
  }

  const text = await response.text();
  if (!response.ok) {
    throw new ArrivalsError({
      kind: response.status === 429 ? 'limitExceeded' : 'upstreamHttp',
      httpStatus: response.status,
      message: `버스 정류소 호출 실패: HTTP ${response.status}`,
    });
  }
  return text;
}

function parseJson(text, provider) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ArrivalsError({
      kind: 'invalidResponse',
      message: `${provider} 응답이 JSON이 아니다`,
    });
  }
}

function parsePortalBody(text) {
  if (text.trimStart().startsWith('<')) {
    const code = asNumber(text.match(/<returnReasonCode>(.*?)<\/returnReasonCode>/)?.[1]);
    const message = text.match(/<errMsg>(.*?)<\/errMsg>/)?.[1] ?? 'XML 오류 응답';
    const kind = code === 22 ? 'limitExceeded' : [12, 20, 30, 31, 32].includes(code) ? 'auth' : 'upstreamHttp';
    throw new ArrivalsError({
      kind,
      providerCode: code,
      message: `공공데이터포털 오류: ${message} (${code})`,
    });
  }

  const body = parseJson(text, 'TAGO 버스 정류소');
  const header = body?.response?.header;
  if (header && header.resultCode !== '00') {
    throw new ArrivalsError({
      kind: 'upstreamHttp',
      providerCode: header.resultCode,
      message: `TAGO 버스 정류소 오류: ${header.resultMsg}`,
    });
  }
  return body;
}

function toArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function asNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
