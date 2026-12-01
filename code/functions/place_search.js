/**
 * 장소·주소 검색 — 앱 대신 서버가 카카오를 부르고, 같은 곳을 한 줄로 합친다.
 *
 * 🔴 **카카오 결과는 저장·캐시하지 않는다.** 받은 그대로 전달만 한다.
 * 로그에는 HTTP 상태만 남긴다(검색어는 사용자가 친 주소일 수 있다).
 *
 * ⚠️ firebase를 임포트하지 않는다 — 가짜 fetch·charge로 테스트된다(route.js와 같은 구조).
 * 설계: docs/superpowers/specs/2026-11-29-prelaunch-update-search-share-design.md §2.
 */
import { haversineM } from './geo.js';
import { kstDateKey } from './usage_log.js';

export const PLACE_SEARCH_MAX_QUERY = 100;
/** principal(uid 해시·IP 해시)별 KST 하루. NAT로 IP를 나눠 쓰는 사람들 때문에 넉넉하게 둔다. */
export const PLACE_SEARCH_PRINCIPAL_DAILY_LIMIT = 500;
/** 서비스 전체 KST 하루(검색 1회 = 카카오 2콜). IP 위조 같은 우회까지 막는 마지막 안전망. */
export const PLACE_SEARCH_SHARED_DAILY_LIMIT = 20_000;
export const PLACE_SEARCH_SHARED_FIELD = 'searchCount';
export const SAME_PLACE_RADIUS_M = 30;
export const PLACE_SEARCH_TOO_LONG_MESSAGE = '검색어가 너무 길어요. 100자 안으로 줄여 주세요.';
export const PLACE_SEARCH_BAD_QUERY_MESSAGE = '검색어를 확인해 주세요.';
export const PLACE_SEARCH_PRINCIPAL_MESSAGE = '오늘 검색을 너무 많이 했어요. 내일 다시 시도해 주세요.';
export const PLACE_SEARCH_SHARED_MESSAGE = '지금은 검색을 쓸 수 없어요. 내일 다시 시도해 주세요.';
const UNAVAILABLE_MESSAGE = '검색에 실패했어요. 잠시 후 다시 시도해 주세요.';
const KAKAO_TIMEOUT_MS = 3000;

export class PlaceSearchError extends Error {
  /** @param {'invalid-argument'|'unavailable'} code */
  constructor(code, message) {
    super(message);
    this.name = 'PlaceSearchError';
    this.code = code;
  }
}

const normalizeRoad = (value) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

function pointOf(doc) {
  const lat = Number(doc?.y);
  const lng = Number(doc?.x);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/**
 * 주소 결과가 장소 결과와 같은 곳(도로명 같음 또는 30m 안)이면 주소 결과를 뺀다.
 * 장소끼리는 합치지 않는다 — 같은 건물의 다른 가게, 이름만 같은 다른 지점이 사라지면 안 된다.
 */
export function mergeSearchResults(places, addresses) {
  const placeRoads = new Set(places.map((p) => normalizeRoad(p.road_address_name)).filter(Boolean));
  const placePoints = places.map(pointOf).filter(Boolean);

  const kept = addresses.filter((doc) => {
    const road = normalizeRoad(doc.road_address?.address_name);
    if (road && placeRoads.has(road)) return false;
    const point = pointOf(doc);
    if (!point) return true;
    return !placePoints.some((p) => haversineM(p, point) <= SAME_PLACE_RADIUS_M);
  });
  return { places, addresses: kept };
}

async function kakaoSearch(kind, query, size, { apiKey, fetchImpl }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), KAKAO_TIMEOUT_MS);
  try {
    const url = new URL(`https://dapi.kakao.com/v2/local/search/${kind}.json`);
    url.searchParams.set('query', query);
    url.searchParams.set('size', String(size));
    const response = await fetchImpl(url.toString(), {
      headers: { Authorization: `KakaoAK ${apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) {
      console.error(`[placeSearch] ${kind} HTTP`, response.status);
      throw new Error(`kakao ${kind} ${response.status}`);
    }
    const body = await response.json();
    return Array.isArray(body?.documents) ? body.documents : [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param deps `apiKey`, `fetchImpl`, `charge(args)` — args는 rate_limit.js의
 *   `chargeSharedDaily` 첫 인자에서 `sharedRef`만 뺀 것. `today()` — KST 날짜 키.
 * @returns {{ places: object[], addresses: object[] }} 카카오 원본 문서
 */
export async function searchPlacesCore({ query, principal }, deps) {
  if (typeof query !== 'string') {
    throw new PlaceSearchError('invalid-argument', PLACE_SEARCH_BAD_QUERY_MESSAGE);
  }
  const trimmed = query.trim();
  if (trimmed.length > PLACE_SEARCH_MAX_QUERY) {
    throw new PlaceSearchError('invalid-argument', PLACE_SEARCH_TOO_LONG_MESSAGE);
  }
  if (trimmed === '') return { places: [], addresses: [] };

  await deps.charge({
    principal,
    action: 'placeSearch',
    dateKey: (deps.today ?? kstDateKey)(),
    principalLimit: PLACE_SEARCH_PRINCIPAL_DAILY_LIMIT,
    sharedField: PLACE_SEARCH_SHARED_FIELD,
    sharedLimit: PLACE_SEARCH_SHARED_DAILY_LIMIT,
    principalMessage: PLACE_SEARCH_PRINCIPAL_MESSAGE,
    sharedMessage: PLACE_SEARCH_SHARED_MESSAGE,
  });

  const [keyword, address] = await Promise.allSettled([
    kakaoSearch('keyword', trimmed, 15, deps),
    kakaoSearch('address', trimmed, 10, deps),
  ]);
  // 한쪽만 실패하면 나머지는 보여 준다(설계 §2). 다만 원인은 남긴다 — HTTP 오류는 위에서 찍지만
  // 타임아웃(AbortError)·네트워크·JSON 파싱 실패는 여기서만 보인다. 검색어는 넣지 않는다.
  for (const [kind, settled] of [['keyword', keyword], ['address', address]]) {
    if (settled.status === 'rejected') {
      console.error(`[placeSearch] ${kind} 실패`, settled.reason?.name, settled.reason?.message);
    }
  }
  if (keyword.status === 'rejected' && address.status === 'rejected') {
    throw new PlaceSearchError('unavailable', UNAVAILABLE_MESSAGE);
  }
  return mergeSearchResults(
    keyword.status === 'fulfilled' ? keyword.value : [],
    address.status === 'fulfilled' ? address.value : [],
  );
}
