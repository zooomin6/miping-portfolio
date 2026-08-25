/**
 * 실시간 도착정보 어댑터 — 세 공급자를 **한 모양**으로 바꾼다(docs/next-steps.md §6).
 *
 * 공급자가 셋인 것은 우리가 고른 게 아니라 실측 결과다:
 *
 * | 무엇 | 어디 | 왜 |
 * |---|---|---|
 * | 지하철 | 서울시 `swopenapi` | **수도권 전 노선**이 온다(공식 문서가 틀렸다 · §6-2) |
 * | 버스(경기·인천) | TAGO | 초 단위 `arrtime`을 준다 |
 * | 버스(서울) | `ws.bus.go.kr` | 🔴 **TAGO 도시코드에 서울이 없다**(§6-3) |
 *
 * **어댑터는 조회한 사실만 돌려준다** — travel_time.js와 같은 규약이다. *"운행종료 줄을
 * 감출지"*, *"시간표로 폴백할지"* 는 정책 계층의 몫이다.
 *
 * ⚠️ 이 파일은 firebase를 임포트하지 않는다 — `npm install` 없이 유닛 테스트가 돌아야 한다
 * (route.js / route_callable.js를 나눈 것과 같은 이유).
 *
 * 🔴 **경로 응답에 얹지 마라.** 경로는 3시간 캐시, 실시간은 캐시 불가다. 같은 응답에 담으면
 * 캐시가 깨지고 대중교통 쿼터 방어가 통째로 무너진다(§6-6).
 */

/** 응답 대기 상한. 실시간이라 오래 기다릴 이유가 없다 — 늦은 정보는 틀린 정보다. */
const DEFAULT_TIMEOUT_MS = 4000;

/** 한 정류장·역에서 받아올 최대 건수. 화면은 앞의 2~3건만 쓴다. */
const DEFAULT_ROWS = 10;

/**
 * 시스템·설정·제한 오류. **"도착 정보가 없다"와는 다르다** — 그건 `{ ok: false }`로 온다.
 *
 * `kind`를 travel_time.js와 **같은 어휘**로 맞춘다 — callable이 오류를 옮기는 표를
 * 두 벌 유지하지 않게 하려는 것이다.
 *
 * @property {'limitExceeded'|'auth'|'upstreamHttp'|'timeout'|'invalidResponse'} kind
 */
export class ArrivalsError extends Error {
  constructor({ kind, httpStatus = null, providerCode = null, message }) {
    super(message ?? `도착정보 조회 실패: ${kind}`);
    this.name = 'ArrivalsError';
    this.kind = kind;
    this.httpStatus = httpStatus;
    this.providerCode = providerCode;
  }
}

/** 응답 본문을 문자열로 받는다. 파싱은 공급자마다 다르다(JSON 아닌 오류가 섞여 온다). */
async function fetchText(url, { timeoutMs, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut =
      error?.name === 'TimeoutError' || /timeout/i.test(error?.message ?? '');
    throw new ArrivalsError({
      kind: timedOut ? 'timeout' : 'upstreamHttp',
      message: `도착정보 호출 실패: ${error?.message ?? error}`,
    });
  }

  const text = await response.text();
  if (!response.ok) {
    throw new ArrivalsError({
      kind: response.status === 429 ? 'limitExceeded' : 'upstreamHttp',
      httpStatus: response.status,
      message: `도착정보 호출 실패: HTTP ${response.status}`,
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

/** 포털·서울 API 모두 **1건이면 배열이 아니라 객체**로 준다. 늘 배열로 만든다. */
function toArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

/** 숫자로 읽는다. 공급자가 `"37.496640"`처럼 문자열로 섞어 보내는 필드가 있다(실측 §6-3). */
function asNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// ─────────────────────────── 지하철 (서울시) ───────────────────────────

/**
 * 서울시 실시간 도착 오류 코드 → `kind`.
 *
 * `INFO-200`(데이터 없음)은 여기 없다 — 그건 오류가 아니라 *"지금 올 열차가 없다"* 다.
 *
 * 🔴 **`ERROR-337`이 일일 트래픽 초과다.** 서울시 지하철 API의 일일 한도를 아직 공식으로
 * 확인하지 못했는데(§확인 필요), 실제로 걸리면 이 코드로 온다 — 그때 로그에서 바로
 * 드러나도록 `limitExceeded`로 갈라 둔다. 재시도는 금지다.
 */
const SEOUL_SUBWAY_ERROR_KINDS = {
  'INFO-100': 'auth', // 인증키가 유효하지 않다
  'INFO-300': 'auth', // 등록되지 않은 인증키
  'ERROR-300': 'invalidResponse', // 필수값 누락 = 우리 요청 버그
  'ERROR-336': 'invalidResponse', // 요청 건수 초과 = 우리 요청 버그
  'ERROR-337': 'limitExceeded', // 일일 트래픽 초과
  'ERROR-500': 'upstreamHttp',
  'ERROR-601': 'upstreamHttp',
};

/**
 * 지하철 도착 — 서울시 `realtimeStationArrival`. **수도권 전 노선**이 온다.
 *
 * @param {string} stationName 역 이름. 카카오가 주는 승차 정류장 이름을 그대로 넣는다.
 * @returns {Promise<{ok: true, arrivals: object[]} | {ok: false, reason: string, providerStatus: string}>}
 * @throws {ArrivalsError}
 */
export async function subwayArrivals(
  stationName,
  {
    apiKey,
    now = () => Date.now(),
    rows = DEFAULT_ROWS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
  } = {},
) {
  const station = subwayStationQuery(stationName);
  if (!station) return { ok: false, reason: 'unknownStop', providerStatus: 'emptyName' };

  const url =
    `http://swopenapi.seoul.go.kr/api/subway/${apiKey}/json/realtimeStationArrival` +
    `/0/${rows}/${encodeURIComponent(station)}`;

  const body = parseJson(await fetchText(url, { timeoutMs, fetchImpl }), '서울시 지하철');
  const code = body?.errorMessage?.code ?? null;

  if (code !== null && code !== 'INFO-000') {
    if (code === 'INFO-200') {
      return { ok: false, reason: 'noArrivals', providerStatus: code };
    }
    // 모르는 코드는 `upstreamHttp`로 뭉치되 **원본을 남긴다** — 실제로 나오는 값을 모아야
    // 표를 늘릴 수 있다(travel_time.js의 `result_code`와 같은 규율).
    const kind = SEOUL_SUBWAY_ERROR_KINDS[code] ?? 'upstreamHttp';
    console.warn(
      `[arrivals] 서울시 지하철 오류 code=${code} message=${body?.errorMessage?.message}`,
    );
    throw new ArrivalsError({
      kind,
      providerCode: code,
      message: `서울시 지하철 도착정보 오류: ${code}`,
    });
  }

  const list = toArray(body?.realtimeArrivalList);
  if (list.length === 0) {
    return { ok: false, reason: 'noArrivals', providerStatus: code ?? 'empty' };
  }

  const nowMs = now();
  return { ok: true, arrivals: list.map((row) => subwayArrivalOf(row, nowMs)) };
}

/**
 * 역 이름 정리. 카카오는 `'교대(법원.검찰청)'`처럼 **괄호 주석을 붙여** 준다.
 *
 * ⚠️ **끝의 `'역'`은 떼지 않는다.** `'서울역'`이 이 API에서 `'서울'`인지 `'서울역'`인지
 * 확인하지 않았다 — 안 재본 것을 추측으로 고치면 조용히 빈 결과가 나온다(§6-6의 교훈).
 * 빈 결과는 `noArrivals`로 오므로, 실제로 문제가 되면 그때 실측하고 여기에 규칙을 더한다.
 */
export function subwayStationQuery(name) {
  if (typeof name !== 'string') return null;
  const cleaned = name.replace(/\([^)]*\)/g, '').trim();
  return cleaned === '' ? null : cleaned;
}

/**
 * 도착 한 건. **`barvlDt` 보정을 행마다 한다.**
 *
 * 🔴 한 응답 안에서 `recptnDt`가 `23:21:31`~`23:24:50`으로 벌어진다(실측 §6-2) — 응답
 * 전체에 한 번 보정하면 절반이 틀린다. `barvlDt`는 *"그 행을 만든 시각 기준 남은 초"* 라
 * `barvlDt - (지금 - recptnDt)`가 실제 남은 시간이다. 이건 판단이 아니라 **공급자 값의
 * 의미를 해독하는 것**이라 어댑터가 한다.
 */
function subwayArrivalOf(row, nowMs) {
  const measuredAt = parseKstTimestamp(row?.recptnDt);
  const raw = asNumber(row?.barvlDt);

  // 🔴 `0`은 "곧 도착"이 아니라 **"이 노선은 초를 안 준다"** 는 뜻이다(코레일·민자 구간).
  // 0을 0초로 읽으면 수인분당선 전부가 "지금 도착"이 된다.
  let etaSec = null;
  if (raw !== null && raw > 0) {
    const elapsedSec = measuredAt === null ? 0 : Math.max(0, (nowMs - measuredAt) / 1000);
    etaSec = Math.max(0, Math.round(raw - elapsedSec));
  }

  // `'왕십리행 - 왕십리방면'` → 종착 · 방면. 공급자가 이미 갈라 놓은 것을 쓴다.
  const [headsign = null, direction = null] = String(row?.trainLineNm ?? '')
    .split(' - ')
    .map((part) => part.trim() || null);

  return {
    kind: 'subway',
    // ⚠️ **`subwayNm`은 실측에서 null이었다.** 노선 이름은 카카오 경로의 `leg.line`을 쓰고,
    // 여기서는 ID만 신뢰한다(색·노선 구분은 ID가 정본이다 · §5).
    line: row?.subwayNm ?? null,
    lineId: row?.subwayId ?? null,
    headsign,
    direction,
    // 🔴 **상/하행으로만 파싱하면 2호선에서 조용히 빈다** — 순환선은 `내선`/`외선`이다.
    // 그래서 해석하지 않고 공급자 문자열을 그대로 나른다(§6-2 함정).
    updownLabel: row?.updnLine ?? null,
    etaSec,
    stopsAway: parseStopsAway(row?.arvlMsg2),
    message: row?.arvlMsg2 ?? null,
    // `0`진입 `1`도착 `2`출발 `3`전역출발 `4`전역진입 `5`전역도착 `99`운행중
    statusCode: row?.arvlCd ?? null,
    isLastTrain: String(row?.lstcarAt ?? '') === '1',
    measuredAt,
  };
}

/**
 * `'[5]번째 전역 (한티)'` · `'3분 47초후[2번째 전]'` → 5 · 2. 없으면 null.
 *
 * ⚠️ 두 공급자가 **괄호 위치가 다르다** — 서울시 지하철은 숫자를 `[5]`로 감싸고 서울 버스는
 * `[2번째 전]`로 감싼다. `\]?`가 그 차이를 흡수한다.
 */
function parseStopsAway(message) {
  const matched = String(message ?? '').match(/(\d+)\]?\s*번째/);
  return matched ? Number(matched[1]) : null;
}

/**
 * `'2026-08-19 23:24:50'`(KST) → epoch ms.
 *
 * 🔴 **`new Date(문자열)`로 그냥 파싱하면 안 된다.** 이 문자열에 시간대가 없어서 서버가
 * UTC로 읽고 **9시간 어긋난다** — Cloud Functions는 UTC로 돈다(route_callable.js의
 * `kstDateKey`가 같은 이유로 있다). 보정에 쓰는 값이라 9시간이면 전부 0이 된다.
 */
function parseKstTimestamp(text) {
  const matched = String(text ?? '').match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/,
  );
  if (!matched) return null;
  const [, year, month, day, hour, minute, second] = matched;
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}+09:00`);
}

// ─────────────────────────── 버스 · 경기·인천 (TAGO) ───────────────────────────

/**
 * 공공데이터포털 `returnReasonCode` → `kind`.
 *
 * ⚠️ **`12`는 미신청과 주소 오타가 똑같이 낸다**(§6-5) — 설정 문제로 묶고 로그에 남긴다.
 */
const PORTAL_ERROR_KINDS = {
  12: 'auth', // NO_OPENAPI_SERVICE_ERROR — 미신청 또는 오퍼레이션 주소 오타
  20: 'auth', // SERVICE_ACCESS_DENIED
  22: 'limitExceeded', // 일일 트래픽 초과
  30: 'auth', // 등록되지 않은 인증키
  31: 'auth', // 활용기간 만료
  32: 'auth', // 등록되지 않은 도메인·IP
};

/**
 * 포털 키는 Encoding·Decoding 두 형태로 배포된다.
 *
 * 🔴 Encoding 키를 다시 인코딩하면 `%2B`가 `%252B`가 되어 **오류 없이 인증만 실패한다.**
 * 이미 인코딩된 키에는 `%`가 있으므로 그걸로 가린다(tool/tago_spike.mjs와 같은 규칙).
 */
export function encodeServiceKey(key) {
  return String(key ?? '').includes('%') ? key : encodeURIComponent(key ?? '');
}

/**
 * 포털 응답 파싱. **오류는 `_type=json`을 줘도 XML로 온다** — 그래서 텍스트로 받아 가린다.
 */
function parsePortalBody(text) {
  if (text.trimStart().startsWith('<')) {
    const code = asNumber(text.match(/<returnReasonCode>(.*?)<\/returnReasonCode>/)?.[1]);
    const message = text.match(/<errMsg>(.*?)<\/errMsg>/)?.[1] ?? 'XML 오류 응답';
    console.warn(`[arrivals] 포털 오류 code=${code} msg=${message}`);
    throw new ArrivalsError({
      kind: PORTAL_ERROR_KINDS[code] ?? 'upstreamHttp',
      providerCode: code,
      message: `공공데이터포털 오류: ${message} (${code})`,
    });
  }

  const body = parseJson(text, 'TAGO');
  const header = body?.response?.header;
  // 포털은 HTTP 200에 오류를 실어 보내기도 한다.
  if (header && header.resultCode !== '00') {
    console.warn(
      `[arrivals] TAGO 오류 resultCode=${header.resultCode} msg=${header.resultMsg}`,
    );
    throw new ArrivalsError({
      kind: PORTAL_ERROR_KINDS[asNumber(header.resultCode)] ?? 'upstreamHttp',
      providerCode: header.resultCode,
      message: `TAGO 오류: ${header.resultMsg}`,
    });
  }
  return body;
}

/**
 * 버스 도착 — TAGO `getSttnAcctoArvlPrearngeInfoList`. **경기·인천 등, 서울은 안 된다.**
 *
 * @param {object} stop `{ cityCode, nodeId }` — bus_stops의 좌표 → 정류소 매핑 결과.
 * @returns {Promise<{ok: true, arrivals: object[]} | {ok: false, reason: string, providerStatus: string}>}
 * @throws {ArrivalsError}
 */
export async function busArrivalsTago(
  { cityCode, nodeId },
  { apiKey, rows = DEFAULT_ROWS, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {},
) {
  if (!cityCode || !nodeId) {
    return { ok: false, reason: 'unknownStop', providerStatus: 'missingId' };
  }

  const url =
    'https://apis.data.go.kr/1613000/ArvlInfoInqireService/getSttnAcctoArvlPrearngeInfoList' +
    `?serviceKey=${encodeServiceKey(apiKey)}&_type=json&numOfRows=${rows}` +
    `&cityCode=${encodeURIComponent(cityCode)}&nodeId=${encodeURIComponent(nodeId)}`;

  const body = parsePortalBody(await fetchText(url, { timeoutMs, fetchImpl }));
  const list = toArray(body?.response?.body?.items?.item);
  if (list.length === 0) {
    // 막차 이후이거나 그 정류소에 곧 올 차가 없다 — 오류가 아니다.
    return { ok: false, reason: 'noArrivals', providerStatus: 'NORMAL SERVICE' };
  }

  return { ok: true, arrivals: list.map(tagoArrivalOf) };
}

function tagoArrivalOf(row) {
  return {
    kind: 'bus',
    // ⚠️ `routeno`가 숫자로 온다(`9100`). 마을버스·광역(`M6439`)은 문자열이라 둘 다 받는다.
    line: row?.routeno === undefined || row?.routeno === null ? null : String(row.routeno),
    lineId: row?.routeid ?? null,
    headsign: null, // TAGO는 종착을 주지 않는다
    direction: null,
    updownLabel: null,
    // 🔴 TAGO의 `arrtime`은 **호출 시점 기준 초**다 — 서울시 지하철과 달리 보정할
    // 기준 시각(`recptnDt`)이 없다. 그래서 보정하지 않는다.
    etaSec: asNumber(row?.arrtime),
    stopsAway: asNumber(row?.arrprevstationcnt),
    message: null, // 문장은 앱이 만든다(`3분 후 · 2정류장 전`)
    statusCode: null,
    isLastTrain: false,
    // 등급(`광역버스`·`일반차량`) — 색을 정하는 데 쓴다(line_colors.dart).
    lineType: row?.routetp ?? null,
    measuredAt: null,
  };
}

// ─────────────────────────── 버스 · 서울 (ws.bus.go.kr) ───────────────────────────

/**
 * 버스 도착 — 서울시 `getLowArrInfoByStId`. **서울 전용**이다.
 *
 * 🔴 **`arsId`가 아니라 `stId`를 넣는다.** 화면에 보이는 번호는 `arsId`(22904)인데 이
 * 오퍼레이션은 `stId`(121900138)를 받는다 — `arsId`를 넣으면 `올바르지 않은 API 요청`이
 * 온다(§6-3-1, 실제로 겪었다).
 *
 * 2026-08-21 주간 실측에서 `13분42초후[3번째 전]` + `traTime1="822"`가 함께 왔다.
 * 숫자 문구 23칸은 전부 `분×60+초 === traTime`이었고, `곧 도착`도 traTime은 양수였다.
 *
 * @returns {Promise<{ok: true, arrivals: object[]} | {ok: false, reason: string, providerStatus: string}>}
 * @throws {ArrivalsError}
 */
export async function busArrivalsSeoul(
  { stId },
  { apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {},
) {
  if (!stId) return { ok: false, reason: 'unknownStop', providerStatus: 'missingId' };

  const url =
    'http://ws.bus.go.kr/api/rest/arrive/getLowArrInfoByStId' +
    `?serviceKey=${encodeServiceKey(apiKey)}&resultType=json` +
    `&stId=${encodeURIComponent(stId)}`;

  const body = parseJson(await fetchText(url, { timeoutMs, fetchImpl }), '서울 버스');
  const headerCode = String(body?.msgHeader?.headerCd ?? '');

  // ⚠️ **정상 코드 하나만 통과시킨다.** 서울 버스 API의 코드 표를 확보하지 못했으므로
  // (§확인 필요) 나머지는 뭉쳐 던지되 **원본 코드를 로그와 providerCode에 남겨** 실제로
  // 나오는 값을 모은다 — travel_time.js가 `result_code`에 쓴 것과 같은 방법이다.
  if (headerCode !== '0') {
    console.warn(
      `[arrivals] 서울 버스 오류 headerCd=${headerCode} msg=${body?.msgHeader?.headerMsg}`,
    );
    throw new ArrivalsError({
      kind: 'upstreamHttp',
      providerCode: headerCode || null,
      message: `서울 버스 도착정보 오류: ${body?.msgHeader?.headerMsg ?? headerCode}`,
    });
  }

  const list = toArray(body?.msgBody?.itemList);
  // 🔴 **한 줄에 버스 두 대가 들어 있다.** 서울은 `arrmsg1`/`arrmsg2`로 다음 두 대를 한
  // 행에 담는다 — TAGO처럼 한 행 = 한 대로 읽으면 두 번째 차가 통째로 사라진다.
  const arrivals = list.flatMap(seoulArrivalsOf);
  if (arrivals.length === 0) {
    return { ok: false, reason: 'noArrivals', providerStatus: headerCode };
  }

  return { ok: true, arrivals };
}

function seoulArrivalsOf(row) {
  const base = {
    kind: 'bus',
    line: row?.rtNm ?? null,
    lineId: row?.busRouteId ?? null,
    headsign: null,
    direction: row?.dir ?? null, // ⑧ 실측 필드. `'방배동'` 같은 방면이 온다.
    updownLabel: null,
    statusCode: null,
    isLastTrain: false,
    lineType: row?.routeType ?? null,
    measuredAt: null,
  };

  // 🔴 2026-08-21 주간 실측에서 `traTime1/2` 필드가 둘 다 확인됐다. ETA는 이 필드만 쓴다 —
  // arrmsg의 시간 문구는 파싱하지 않는다. 다만 `곧 도착`·`운행종료`·`출발대기` 같은 상태와
  // `[3번째 전]`은 그대로 나른다. 뒤 두 상태에는 문자열 `"0"`이 오므로 양수만 ETA다.
  return [
    { message: row?.arrmsg1 ?? null, seconds: row?.traTime1 },
    { message: row?.arrmsg2 ?? null, seconds: row?.traTime2 },
  ]
    .filter((slot) => slot.message !== null && slot.message !== '')
    .map((slot) => ({
      ...base,
      etaSec: positiveSeconds(slot.seconds),
      stopsAway: parseStopsAway(slot.message),
      message: slot.message,
    }));
}

function positiveSeconds(value) {
  const seconds = asNumber(value);
  return seconds !== null && seconds > 0 ? seconds : null;
}

// ─────────────────────────── getArrivals 정책 ───────────────────────────

/** 한 화면에서 허용할 탈것 구간 수. 비정상 요청으로 공급자 호출이 폭증하는 것을 막는다. */
const MAX_REQUEST_ITEMS = 8;

/** 앱 요청 계약 오류. 공급자 오류와 달리 재시도해도 같으므로 callable이 invalid-argument로 옮긴다. */
export class ArrivalsInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ArrivalsInputError';
  }
}

/**
 * 한 경로의 탈것 구간들에 대한 실시간 도착정보.
 *
 * 🔴 이 함수에는 도착정보 캐시 의존성이 아예 없다. `getRoutes`의 3시간 캐시와 섞지 않고,
 * 호출할 때마다 공급자를 다시 부른다. 영구 캐시는 버스 좌표→정류소 ID 매핑뿐이다.
 *
 * @param items `{ mode, stopName, lat?, lng?, lines? }[]`
 * @param deps `subwayArrivals` · `resolveBusStop` · `busArrivalsSeoul` · `busArrivalsTago`
 * @returns 입력과 같은 순서의 `{ok, arrivals}` / `{ok:false, reason}` 목록
 */
export async function getArrivalsCore({ items }, deps) {
  const queries = normalizeArrivalQueries(items);

  const results = await Promise.all(
    queries.map(async (query) => {
      let result;
      if (query.mode === 'subway') {
        result = await deps.subwayArrivals(query.stopName);
      } else {
        const stop = await deps.resolveBusStop(query);
        if (!stop) {
          return { ok: false, reason: 'unknownStop', providerStatus: 'notMapped' };
        }
        result = stop.provider === 'seoul'
          ? await deps.busArrivalsSeoul(stop)
          : await deps.busArrivalsTago(stop);
      }

      return matchingArrivals(result, query);
    }),
  );

  return { results };
}

function normalizeArrivalQueries(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_REQUEST_ITEMS) {
    throw new ArrivalsInputError(`items는 1~${MAX_REQUEST_ITEMS}개여야 합니다.`);
  }

  return items.map((item) => {
    const mode = item?.mode;
    if (mode !== 'subway' && mode !== 'bus') {
      throw new ArrivalsInputError('mode는 subway 또는 bus여야 합니다.');
    }
    const stopName = typeof item?.stopName === 'string' ? item.stopName.trim() : '';
    if (!stopName) throw new ArrivalsInputError('stopName이 필요합니다.');

    const lines = toArray(item?.lines)
      .filter((line) => typeof line === 'string' && line.trim() !== '')
      .map((line) => line.trim())
      .slice(0, 16);
    if (lines.length === 0) {
      throw new ArrivalsInputError('노선 이름이 필요합니다.');
    }

    if (mode === 'subway') return { mode, stopName, lines };

    const lat = asNumber(item?.lat);
    const lng = asNumber(item?.lng);
    if (
      lat === null ||
      lng === null ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      throw new ArrivalsInputError('버스 승차 좌표가 필요합니다.');
    }
    return { mode, stopName, lines, lat, lng };
  });
}

function matchingArrivals(result, query) {
  if (!result?.ok) return result;

  const arrivals = result.arrivals
    .filter((arrival) => matchesRequestedLine(arrival, query))
    .sort((a, b) => etaSortValue(a) - etaSortValue(b));
  if (arrivals.length === 0) {
    return { ok: false, reason: 'noArrivals', providerStatus: 'noMatchingLine' };
  }
  return { ok: true, arrivals };
}

function etaSortValue(arrival) {
  return typeof arrival?.etaSec === 'number' ? arrival.etaSec : Number.MAX_SAFE_INTEGER;
}

function matchesRequestedLine(arrival, query) {
  if (query.lines.length === 0) return true;
  if (query.mode === 'bus') {
    const actual = normalizeLineName(arrival?.line);
    return query.lines.some((line) => normalizeLineName(line) === actual);
  }

  // 서울시 지하철 응답의 subwayNm은 실측에서 null이고 subwayId가 정본이다.
  const requestedIds = query.lines.map(subwayIdOf).filter((id) => id !== null);
  if (requestedIds.length === 0) return false;
  return requestedIds.includes(String(arrival?.lineId ?? ''));
}

function normalizeLineName(value) {
  return String(value ?? '').replace(/\s+/g, '').toLowerCase();
}

/** 카카오 노선명 → 서울시 실시간 API subwayId. 표기 흔들림은 접두사·공백만 흡수한다. */
function subwayIdOf(value) {
  const name = normalizeLineName(value).replace(/^수도권/, '');
  const numbered = name.match(/^([1-9])호선$/)?.[1];
  if (numbered) return `100${numbered}`;
  return {
    중앙선: '1061',
    경의중앙선: '1063',
    공항철도: '1065',
    공항철도선: '1065',
    경춘선: '1067',
    수인분당선: '1075',
    신분당선: '1077',
    경강선: '1081',
    우이신설선: '1092',
    서해선: '1093',
    'gtx-a': '1032',
    'gtx-a선': '1032',
  }[name] ?? null;
}
