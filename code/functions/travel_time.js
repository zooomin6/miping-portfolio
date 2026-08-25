/**
 * 이동시간(경로탐색) 층 — 두 좌표 사이의 예상 이동시간 하나만 구한다.
 *
 * 중간지점 계산(`calculateMidpoint`)의 가장 아래 부품이고, **callable로 노출하지 않는다**
 * — 로그인만 하면 누구나 카카오 할당량을 태울 수 있기 때문이다. 설계 근거와 실측값은
 * docs/travel_time.md.
 *
 * **어댑터는 조회한 사실만 돌려준다**(docs/travel_time.md §5·§6-1). 폴백·재시도·
 * "같은 지점이면 0초" 같은 판단은 전부 정책 계층(`calculateMidpoint`)의 몫이다.
 *
 * 좌표는 `{ lat, lng }`로 받는다. ⚠️ 카카오는 요청을 **경도,위도** 순서로 받는다.
 *
 * `carDurationSec`·`transitDurationSec`은 **시간 하나만** 준다(중간지점 계산용).
 * `carRoute`·`transitRoute`는 그 형제로, **지도에 그릴 경로 좌표와 단계까지** 받는다
 * (docs/route.md). 시간만 필요한 계산이 무거운 응답을 받지 않도록 나눠 뒀다.
 */

import { thinPath } from './geo.js';

/** 응답 대기 상한. Cloud Functions는 요금 = 실행시간이라 매달리면 그대로 비용이다. */
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * 자가용 경로 기준. **기본값(`RECOMMEND`)에 의존하지 않는다** — 카카오가 기본값을 바꾸면
 * 우리 기준선이 조용히 흔들린다.
 *
 * 대중교통을 [routeCostSec] 최솟값으로 고르므로 자가용도 같은 뜻인 `TIME`으로 맞춘다 —
 * **자가용은 환승이 없어 비용이 곧 시간**이라 두 수단의 기준이 어긋나지 않는다.
 */
const CAR_PRIORITY = 'TIME';

/**
 * 대중교통 경로를 고를 때 **환승 1회를 몇 초로 칠지**([routeCostSec]).
 *
 * 값의 뜻은 *"환승 한 번을 피하려고 몇 분까지 더 탈 수 있나"* 다. 후보 순위 쪽의 같은 이름
 * 상수(`midpoint.js`)와 **뜻도 값도 같지만 하는 일이 다르다** — 저쪽은 *어느 후보를 1등으로
 * 줄지*, 이쪽은 *어느 경로를 태울지*다. 한쪽만 있으면 반쪽짜리라 둘 다 있어야 하고,
 * **한쪽만 고치면 두 층의 기준이 어긋난다.**
 *
 * 🔴 실제 환승 소요(도보+대기 5~10분)에 맞춘 값이다. 처음엔 20분이었는데 그건 측정하지
 * 않은 "불편함" 가중치를 얹은 것이었다(`midpoint.js`의 같은 상수 주석).
 *
 * ⚠️ 이 값을 바꾸면 `midpoint_cache.js`의 `ROUTE_CHOICE_VERSION`을 올려야 한다 —
 * 캐시에 옛 선택 결과가 남아 있다.
 */
const TRANSFER_PENALTY_SEC = 5 * 60;

/**
 * 시스템·설정·제한 오류. **"경로가 없다"와는 다르다** — 그건 `{ ok: false }`로 온다.
 *
 * @property {'limitExceeded'|'auth'|'upstreamHttp'|'timeout'|'invalidResponse'} kind
 *   `limitExceeded`는 **재시도 금지**다. 일일 쿼터면 재시도가 호출만 더 태운다.
 */
export class TravelTimeError extends Error {
  constructor({ kind, httpStatus = null, providerCode = null, message }) {
    super(message ?? `이동시간 조회 실패: ${kind}`);
    this.name = 'TravelTimeError';
    this.kind = kind;
    this.httpStatus = httpStatus;
    this.providerCode = providerCode;
  }
}

/** 대중교통 `status` → 제공자 중립 `reason`. `INVALID_REQUEST`는 우리 버그라 여기 없다. */
const TRANSIT_FAILURE_REASONS = {
  EQUAL_POINTS: 'samePoint',
  STARTNODES_NULL: 'unreachableEndpoint',
  ENDNODES_NULL: 'unreachableEndpoint',
  NO_RESULTS: 'noRoute',
};

/**
 * 대중교통 단계 `properties.type` → 제공자 중립 `mode`. (경로선 색·아이콘이 이걸 본다)
 *
 * ⚠️ 카카오 문서가 *"세부 타입 명칭은 추가·변경·삭제될 수 있음"* 이라고 명시한다.
 * 모르는 타입은 버리지 않고 `transit`으로 그린다 — 선이 끊기는 것보다 낫다.
 */
const TRANSIT_STEP_MODES = {
  WALKING: 'walk',
  BUS: 'bus',
  SUBWAY: 'subway',
};

/**
 * HTTP 상태 + 카카오 숫자 코드 → `kind`.
 *
 * ⚠️ **HTTP만 보고 갈라서는 안 된다.** `-10`(한도 초과)이 **400**으로 온다 — 400을
 * "우리 요청 버그"로 처리하면 쿼터 소진이 조용히 묻힌다. 공식 문서도 `msg`가 아니라
 * 숫자 `code`로 분기하라고 명시한다(docs/travel_time.md §2-3).
 */
function kindFromHttp(status, code) {
  if (code === -10) return 'limitExceeded';
  if (code === -3 || code === -401 || code === -402) return 'auth';
  if (status === 429) return 'limitExceeded';
  if (status === 401 || status === 403) return 'auth';
  return 'upstreamHttp';
}

/**
 * 카카오 GET 한 번. 인증·타임아웃·HTTP 오류 매핑이 세 API에서 같아서 여기 모았다.
 *
 * @returns {Promise<object>} 파싱된 성공 응답 body
 * @throws {TravelTimeError}
 */
async function requestJson(url, { apiKey, timeoutMs, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `KakaoAK ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // AbortSignal.timeout()은 DOMException('TimeoutError')로 거부한다. 그 밖의 거부는
    // DNS·소켓 같은 네트워크 오류다 — 둘 다 재시도가 의미 있어서 kind로 구분해 둔다.
    const timedOut =
      error?.name === 'TimeoutError' || /timeout/i.test(error?.message ?? '');
    throw new TravelTimeError({
      kind: timedOut ? 'timeout' : 'upstreamHttp',
      message: `카카오 호출 실패: ${error?.message ?? error}`,
    });
  }

  if (!response.ok) {
    // 오류 body 형식이 도메인마다 다르고(dapi는 {errorType,message,code}, 모빌리티는
    // 미확인) 아예 JSON이 아닐 수도 있다. 코드를 못 읽어도 HTTP로는 갈라야 한다.
    let providerCode = null;
    try {
      providerCode = (await response.json())?.code ?? null;
    } catch {
      providerCode = null;
    }
    throw new TravelTimeError({
      kind: kindFromHttp(response.status, providerCode),
      httpStatus: response.status,
      providerCode,
      message:
        `카카오 호출 실패: HTTP ${response.status}` +
        (providerCode === null ? '' : ` code ${providerCode}`),
    });
  }

  try {
    return await response.json();
  } catch {
    throw new TravelTimeError({
      kind: 'invalidResponse',
      httpStatus: response.status,
      message: '카카오 응답이 JSON이 아니다',
    });
  }
}

/**
 * 자가용 — 카카오모빌리티 길찾기.
 *
 * @param {string} [options.departureTime] 출발 시각 `YYYYMMDDHHMM` (**KST**, 반드시 미래).
 *   주면 미래 운행 정보 엔드포인트로 간다. 같은 구간이 새벽 21분 / 퇴근시간 55분으로
 *   갈리므로(실측 §3-2), 약속 시각을 아는 경우 반드시 넘겨야 값이 맞는다.
 *
 * @returns {Promise<{ok: true, durationSec: number, distanceM: number, transfers: null}
 *                 | {ok: false, reason: string, providerStatus: string}>}
 * @throws {TravelTimeError} 키·권한·쿼터·타임아웃·스키마 오류
 */
export async function carDurationSec(
  from,
  to,
  { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, departureTime } = {},
) {
  // 🔴 `withGeometry: false` — 경로 좌표를 빼서 응답을 줄인다(제주 135KB → 0.5KB).
  // 중간지점 계산은 후보×참여자만큼 부르므로 여기서 켜면 안 된다(docs/route.md §7).
  const result = await fetchCarRoute(from, to, {
    apiKey,
    timeoutMs,
    fetchImpl,
    departureTime,
    withGeometry: false,
  });
  if (!result.ok) return result;

  // transfers는 대중교통 전용이다. 정책 계층이 두 수단을 같은 모양으로 다루도록 자리만 맞춘다.
  const { durationSec, distanceM } = result;
  return { ok: true, durationSec, distanceM, transfers: null };
}

/**
 * 자가용 요청 한 번 + 공통 검증. [carDurationSec]과 [carRoute]가 나눠 쓴다.
 *
 * 🔴 **`withGeometry`를 여기 한 곳에서만 정한다.** 두 함수가 각자 URL을 만들면
 * *"계산 쪽에서 `summary=true`를 지우면 안 된다"* 는 규칙이 두 갈래로 갈려, 한쪽만
 * 고쳐지며 조용히 응답이 수십 배 커진다.
 *
 * @returns {Promise<{ok: true, route: object, durationSec: number, distanceM: number}
 *                 | {ok: false, reason: string, providerStatus: string}>}
 */
async function fetchCarRoute(
  from,
  to,
  { apiKey, timeoutMs, fetchImpl, departureTime, withGeometry },
) {
  // 미래 시각은 파라미터 추가가 아니라 **별도 엔드포인트**다. 쿼터도 따로 센다
  // (현재 10,000/일 · 미래 5,000/일).
  const path = departureTime ? 'future/directions' : 'directions';
  const url =
    `https://apis-navi.kakaomobility.com/v1/${path}` +
    `?origin=${from.lng},${from.lat}` +
    `&destination=${to.lng},${to.lat}` +
    (departureTime ? `&departure_time=${departureTime}` : '') +
    `&priority=${CAR_PRIORITY}` +
    (withGeometry ? '' : '&summary=true');

  const body = await requestJson(url, { apiKey, timeoutMs, fetchImpl });

  const route = body?.routes?.[0];
  if (!route) {
    throw new TravelTimeError({
      kind: 'invalidResponse',
      message: '카카오모빌리티 응답에 routes가 없다',
    });
  }

  // result_code가 0이 아니면 전부 "경로 없음"이다 — HTTP는 200으로 온다.
  // 공식 코드 표를 아직 확보하지 못해(§9 ⑥) 세분화하지 않고 noRoute로 뭉치되,
  // **원본 코드를 로그와 providerStatus에 남겨** 실제로 나오는 값을 모은다.
  if (route.result_code !== 0) {
    console.warn(
      `[travel_time] 자가용 경로 없음 result_code=${route.result_code} result_msg=${route.result_msg}`,
    );
    return { ok: false, reason: 'noRoute', providerStatus: String(route.result_code) };
  }

  const durationSec = route.summary?.duration;
  const distanceM = route.summary?.distance;
  if (typeof durationSec !== 'number' || typeof distanceM !== 'number') {
    throw new TravelTimeError({
      kind: 'invalidResponse',
      message: '카카오모빌리티 summary에 duration/distance가 없다',
    });
  }

  return { ok: true, route, durationSec, distanceM };
}

/**
 * 대중교통 — 카카오맵 대중교통 경로 조회.
 *
 * 2026-07-21에 열린 카카오맵 신규 REST API다. 자가용과 **키를 공유**하지만
 * (`KAKAO_REST_API_KEY`) **쿼터 풀은 별개**다(대중교통 1,000/일).
 *
 * ⚠️ 파라미터 규약이 자가용과 다르다 — `origin`/`destination`이 아니라 좌표 4개를
 * 따로 받는다. 틀리게 보내면 내부 필드명(`sx is required`)이 와서 오류만 보고는
 * 못 고친다.
 *
 * @returns {Promise<{ok: true, durationSec: number, distanceM: number|null, transfers: number|null}
 *                 | {ok: false, reason: string, providerStatus: string}>}
 * @throws {TravelTimeError}
 */
export async function transitDurationSec(
  from,
  to,
  { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {},
) {
  const result = await fetchBestTransitRoute(from, to, { apiKey, timeoutMs, fetchImpl });
  if (!result.ok) return result;

  const { best } = result;
  return {
    ok: true,
    // 카카오맵은 초로 준다(ODsay는 분이었다). ERD travelTimes.durationSec와 같은 단위.
    durationSec: best.properties.totalTime,
    distanceM: best.properties.totalDistance ?? null,
    // 후보 순위에도 쓴다 — docs/midpoint.md §3-3.
    transfers: best.properties.transfers ?? null,
  };
}

/**
 * 대중교통 요청 한 번 + 경로 선택. [transitDurationSec]과 [transitRoute]가 나눠 쓴다.
 *
 * 🔴 **경로 선택 규칙을 여기 한 곳에 둔다.** 시간은 이 규칙으로 재면서 선은 `routes[0]`으로
 * 그리면 *"34분이라더니 다른 길"* 이 된다(docs/route.md §7).
 *
 * @returns {Promise<{ok: true, best: object}
 *                 | {ok: false, reason: string, providerStatus: string}>}
 */
async function fetchBestTransitRoute(from, to, { apiKey, timeoutMs, fetchImpl }) {
  // 좌표계는 WGS84가 기본값이라 input_coord/output_coord를 안 넘긴다.
  const url =
    'https://dapi.kakao.com/v2/routing/publictraffic' +
    `?start_x=${from.lng}&start_y=${from.lat}` +
    `&end_x=${to.lng}&end_y=${to.lat}`;

  const body = await requestJson(url, { apiKey, timeoutMs, fetchImpl });
  const status = body?.status;

  // INVALID_REQUEST만 "경로 없음"이 아니라 **우리 요청 구성 오류**다. 실패값으로 뭉개면
  // 파라미터를 틀린 채로 전원 이동시간이 사라지는 걸 못 알아챈다.
  if (status === 'INVALID_REQUEST') {
    throw new TravelTimeError({
      kind: 'upstreamHttp',
      providerCode: status,
      message: '카카오맵 대중교통 요청이 거부됐다 (INVALID_REQUEST)',
    });
  }

  if (status !== 'OK') {
    const reason = TRANSIT_FAILURE_REASONS[status];
    if (!reason) {
      throw new TravelTimeError({
        kind: 'invalidResponse',
        providerCode: status ?? null,
        message: `카카오맵 대중교통 응답의 status를 모른다: ${status}`,
      });
    }
    // 장거리(제주)는 NO_RESULTS로 떨어진다 — 자가용이 같은 구간을 "성공"으로 주는 것과 반대다.
    return { ok: false, reason, providerStatus: status };
  }

  const routes = body.routes ?? [];
  if (routes.length === 0) {
    return { ok: false, reason: 'noRoute', providerStatus: 'OK' };
  }

  const usable = routes.filter((r) => typeof r?.properties?.totalTime === 'number');
  if (usable.length === 0) {
    throw new TravelTimeError({
      kind: 'invalidResponse',
      message: '카카오맵 대중교통 응답에 totalTime이 있는 경로가 없다',
    });
  }

  // 🔴 `routes[0]`이 아니라 **우리가 정의한 값으로 직접 고른다.** 카카오가 정렬 기준을
  // 공개하지 않아 "추천순 첫 번째"는 관찰일 뿐 계약이 아니다 — 실측에서 routes[0](2,683초)과
  // 최속(2,094초)이 10분 가까이 벌어졌다(§3-3). 순서가 바뀌면 조용히 흔들린다.
  const best = usable.reduce((winner, r) =>
    routeCostSec(r) < routeCostSec(winner) ? r : winner,
  );

  return { ok: true, best };
}

/**
 * 경로 하나의 비용 — 실이동시간에 환승을 시간으로 환산해 더한다.
 *
 * 🔴 **최속만 보면 환승 4번짜리를 집어온다.** 카카오는 같은 구간에 경로를 여러 개 주는데,
 * 가장 빠른 것은 대개 여러 번 갈아타는 경로다. *"조금 늦어도 한 번에 가는 게 낫다"* 는
 * 요구가 여기서 잡힌다 — **후보 순위에서 환승에 벌점을 줘봐야 이미 늦다.** 그건 후보를
 * 깎을 뿐이고, 사용자가 실제로 타는 경로는 이 함수가 정한다.
 *
 * `transfers`가 없는 응답은 0으로 본다 — 벌점을 못 매길 뿐 경로를 버리지는 않는다.
 */
function routeCostSec(route) {
  const transfers = route.properties.transfers ?? 0;
  return route.properties.totalTime + transfers * TRANSFER_PENALTY_SEC;
}

// ── 경로 좌표·단계 (지도에 선을 그리고 앱 안에서 길찾기를 보여주기 위한 것) ──────
//
// 위의 `*DurationSec`과 **같은 API를 부르지만 응답을 더 받는다.** 계산은 후보×참여자만큼
// 부르므로 그쪽은 좌표를 버리고, 경로 조회만 켠다(docs/route.md §7 첫 줄의 함정).

/**
 * 자가용 `vertexes` → 좌표 목록.
 *
 * 🔴 평탄 배열이고 **경도가 먼저**다 — `[lng, lat, lng, lat, …]`(실측 §3-4 ①).
 * 짝이 안 맞는 꼬리와 숫자가 아닌 칸은 버린다.
 */
function pointsFromVertexes(vertexes) {
  const points = [];
  for (let i = 0; i + 1 < vertexes.length; i += 2) {
    if (typeof vertexes[i] === 'number' && typeof vertexes[i + 1] === 'number') {
      points.push({ lat: vertexes[i + 1], lng: vertexes[i] });
    }
  }
  return points;
}

/**
 * 대중교통 `path.points` → 좌표 목록.
 *
 * 🔴 원소가 `{x,y}`도 `{lat,lng}`도 아니라 **`[lng, lat]` 2원소 배열**이다(실측 §3-4 ⑥).
 * 자가용과 순서가 같아 규칙이 하나다 — 뒤집으면 **오류 없이** 선이 지구 반대편에 그려진다.
 */
function pointsFromPairs(pairs) {
  const points = [];
  for (const pair of pairs) {
    if (Array.isArray(pair) && typeof pair[0] === 'number' && typeof pair[1] === 'number') {
      points.push({ lat: pair[1], lng: pair[0] });
    }
  }
  return points;
}

/**
 * 대중교통 단계 하나 → leg 하나. 못 읽는 단계는 `null`이다(호출자가 걸러낸다).
 *
 * 화면이 *"9호선 급행 · 신논현 → 당산 6정거장"* 을 조립할 재료를 그대로 나른다.
 * ⚠️ `guidance`는 카카오가 만든 문장인데 `'신논현신논현역 환승'` 처럼 어색한 경우가 있어
 * **폴백으로만** 둔다(§3-4 ⑥).
 */
function transitLegOf(step) {
  const props = step?.properties;
  if (!props) return null;

  const mode = TRANSIT_STEP_MODES[props.type];
  if (!mode) {
    // 카카오가 세부 타입을 추가·변경할 수 있다고 명시한다(§2-1). 선이 끊기는 것보다
    // 일반화해 그리는 편이 낫다 — 대신 로그에 남겨 실제로 나오는 값을 모은다.
    console.warn(`[travel_time] 모르는 대중교통 단계 타입: ${props.type}`);
  }

  // 🔴 WALKING에는 vehicles 키가 **아예 없다**(실측 §3-4 ⑥). 있다고 보면 도보에서 터진다.
  //
  // 🔴 **목록을 통째로 내보낸다.** 예전에는 첫·끝·개수와 첫 탈것만 남기고 버렸는데, 그 한 곳
  // 때문에 `6개 정류장 펼치기`·`같은 경로 버스 여러 대`·`빠른 환승 5-4`(조인 키가 `stops[1]`)
  // 세 화면이 동시에 막혀 있었다(docs/next-steps.md §5). 추가 호출은 0이다 — 같은 응답에
  // 이미 와 있다. 실측에서 정류장은 최대 27개, 같은 정류장의 버스는 최대 14대였다.
  const stops = (Array.isArray(props.stops) ? props.stops : [])
    .map((stop) => stop?.name)
    .filter((name) => typeof name === 'string');
  const vehicles = (Array.isArray(props.vehicles) ? props.vehicles : [])
    .filter((vehicle) => typeof vehicle?.name === 'string')
    .map((vehicle) => ({ name: vehicle.name, type: vehicle.type ?? null }));

  return {
    mode: mode ?? 'transit',
    durationSec: typeof props.time === 'number' ? props.time : null,
    distanceM: typeof props.distance === 'number' ? props.distance : null,
    points: thinPath(pointsFromPairs(step.path?.points ?? [])),
    // 요약 필드는 그대로 둔다 — 화면 대부분이 대표 노선 한 줄만 쓴다. ⚠️ 셋 다 위의
    // 걸러낸 목록에서 뽑는다. 원본에서 뽑으면 `stopCount`와 `stops.length`가 어긋나
    // *"6개 정류장"* 을 눌렀을 때 5개가 펼쳐진다.
    line: vehicles[0]?.name ?? null,
    lineType: vehicles[0]?.type ?? null,
    fromStop: stops[0] ?? null,
    toStop: stops[stops.length - 1] ?? null,
    stopCount: stops.length,
    stops,
    vehicles,
    guidance: props.guidance ?? null,
  };
}

/**
 * 자가용 경로 — 시간·거리 + **지도에 그릴 좌표**.
 *
 * leg는 **하나**다. 도로 단위 분절(`서초대로`·`강남대로`…)을 그대로 내보내지 않는 이유는
 * 둘이다 — ① 개수가 실시간 교통에 따라 달라진다(같은 구간에서 30개 → 17개, §3-4 ⑦),
 * ② 자가용은 단계 목록을 보여주지 않는다. 턴바이턴은 `guides`에 있지만 운전 내비용이라
 * 이 앱에 맞지 않는다(docs/route.md §3-1).
 *
 * @returns {Promise<{ok: true, durationSec: number, distanceM: number, transfers: null,
 *                    fareValue: number|null, legs: object[]}
 *                 | {ok: false, reason: string, providerStatus: string}>}
 * @throws {TravelTimeError}
 */
export async function carRoute(
  from,
  to,
  { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, departureTime } = {},
) {
  const result = await fetchCarRoute(from, to, {
    apiKey,
    timeoutMs,
    fetchImpl,
    departureTime,
    withGeometry: true,
  });
  if (!result.ok) return result;

  const { route, durationSec, distanceM } = result;
  const vertexes = (route.sections ?? []).flatMap((section) =>
    (section.roads ?? []).flatMap((road) => road.vertexes ?? []),
  );

  return {
    ok: true,
    durationSec,
    distanceM,
    transfers: null,
    // 통행료. 택시요금(`fare.taxi`)은 우리 화면과 무관하다.
    fareValue: route.summary?.fare?.toll ?? null,
    legs: [
      {
        mode: 'car',
        durationSec,
        distanceM,
        points: thinPath(pointsFromVertexes(vertexes)),
      },
    ],
  };
}

/**
 * 대중교통 경로 — 시간·환승·요금 + **구간별 좌표와 노선 정보**.
 *
 * 이 하나로 지도의 선과 앱 안 길찾기 목록이 **둘 다** 나온다. 같은 응답에 좌표와 노선이
 * 함께 오므로 상세를 보여주는 데 **추가 호출이 없다**(§3-4 ③).
 *
 * @returns {Promise<{ok: true, durationSec: number, distanceM: number|null,
 *                    transfers: number|null, fareValue: number|null, legs: object[]}
 *                 | {ok: false, reason: string, providerStatus: string}>}
 * @throws {TravelTimeError}
 */
export async function transitRoute(
  from,
  to,
  { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {},
) {
  const result = await fetchBestTransitRoute(from, to, { apiKey, timeoutMs, fetchImpl });
  if (!result.ok) return result;

  const { best } = result;

  return {
    ok: true,
    durationSec: best.properties.totalTime,
    distanceM: best.properties.totalDistance ?? null,
    transfers: best.properties.transfers ?? null,
    fareValue: best.properties.fare?.value ?? null,
    // 🔴 단계는 `sections` 아래가 아니라 `routes[].steps`에 있다(실측 §3-4 ②).
    legs: (best.steps ?? []).map(transitLegOf).filter((leg) => leg !== null),
  };
}
