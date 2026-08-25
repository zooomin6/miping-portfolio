/**
 * travel_time.js 유닛 테스트. 네트워크를 타지 않는다 — `fetchImpl`을 주입한다.
 *
 * 실행: cd functions && npm test   (Node 22 내장 node:test, 새 패키지 없음)
 *
 * 픽스처는 docs/travel_time.md §3의 실측 응답을 줄인 것이다.
 * 반환 계약(성공/탐색실패/throw 3갈래)은 같은 문서 §6-2·§6-3이 정의한다.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  carDurationSec,
  transitDurationSec,
  carRoute,
  transitRoute,
  TravelTimeError,
} from './travel_time.js';

const gangnam = { lat: 37.4979, lng: 127.0276 };
const hongdae = { lat: 37.5563, lng: 126.9236 };

/** 정해진 응답을 돌려주는 가짜 fetch. 마지막 호출의 url·options를 기록한다. */
function fakeFetch({ ok = true, status = 200, body = {} } = {}) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    return { ok, status, json: async () => body };
  };
  impl.calls = calls;
  return impl;
}

/** `await assert.rejects(...)`로 kind까지 확인한다 — HTTP만 맞고 kind가 틀리면 정책이 오판한다. */
function rejectsWithKind(kind) {
  return (error) => {
    assert.ok(error instanceof TravelTimeError, `TravelTimeError가 아니다: ${error}`);
    assert.equal(error.kind, kind);
    return true;
  };
}

// ─────────────────────────────── 자가용 ───────────────────────────────

// 강남역 → 홍대입구역 실측 응답(§3). summary만 남긴 모양.
const carSuccess = {
  routes: [
    {
      result_code: 0,
      result_msg: '길찾기 성공',
      summary: { distance: 17391, duration: 4215 },
    },
  ],
};

test('자가용 — 정상 응답에서 duration(초)과 distance(m)를 꺼낸다', async () => {
  const fetchImpl = fakeFetch({ body: carSuccess });

  const result = await carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  // transfers는 대중교통 전용이라 null이지만 자리는 맞춘다(§6-2).
  assert.deepEqual(result, {
    ok: true,
    durationSec: 4215,
    distanceM: 17391,
    transfers: null,
  });
});

test('자가용 — 좌표는 경도,위도 순서로 보낸다', async () => {
  const fetchImpl = fakeFetch({ body: carSuccess });

  await carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  // 뒤집히면 엉뚱한 곳으로 길을 찾는다 — 값이 그럴듯해서 눈으로는 안 잡힌다.
  const { url } = fetchImpl.calls[0];
  assert.match(url, /origin=127\.0276,37\.4979/);
  assert.match(url, /destination=126\.9236,37\.5563/);
});

test('자가용 — 경로 좌표를 빼려고 summary=true를 붙인다', async () => {
  const fetchImpl = fakeFetch({ body: carSuccess });

  await carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.match(fetchImpl.calls[0].url, /[?&]summary=true/);
});

test('자가용 — priority를 명시한다 (기본값에 의존하지 않는다)', async () => {
  // 카카오가 RECOMMEND의 정의를 바꾸면 우리 기준선이 조용히 흔들린다.
  // 대중교통을 이동비용으로 고르므로 자가용도 TIME으로 맞춘다 — 자가용은 환승이 없어
  // 비용이 곧 시간이다(§6-5).
  const fetchImpl = fakeFetch({ body: carSuccess });

  await carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.match(fetchImpl.calls[0].url, /[?&]priority=TIME/);
});

test('자가용 — departureTime이 없으면 현재 시각 엔드포인트를 쓴다', async () => {
  const fetchImpl = fakeFetch({ body: carSuccess });

  await carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.match(fetchImpl.calls[0].url, /\/v1\/directions\?/);
  assert.doesNotMatch(fetchImpl.calls[0].url, /departure_time/);
});

test('자가용 — departureTime을 주면 미래 엔드포인트로 간다', async () => {
  // 파라미터만 더하는 게 아니라 경로가 /v1/future/directions로 바뀐다.
  // 시각은 KST로 해석된다(실측: 0300 → 21분, 1800 → 55분).
  const fetchImpl = fakeFetch({ body: carSuccess });

  await carDurationSec(gangnam, hongdae, {
    apiKey: 'k',
    fetchImpl,
    departureTime: '202608071800',
  });

  const { url } = fetchImpl.calls[0];
  assert.match(url, /\/v1\/future\/directions\?/);
  assert.match(url, /departure_time=202608071800/);
  assert.match(url, /[?&]summary=true/); // 미래 엔드포인트에서도 동작한다
  assert.match(url, /[?&]priority=TIME/);
});

// 공식 레퍼런스의 result_code 중 자동차 길찾기에 해당하는 것들. 전부 "경로 없음"이라
// HTTP 200으로 온다 — 키·권한 오류는 여기가 아니라 HTTP 상태로 따로 온다.
const CAR_NO_ROUTE_CODES = {
  1: '길찾기 결과를 찾을 수 없음',
  101: '경유지 주변 도로를 탐색할 수 없음',
  102: '시작 지점 주변 도로를 탐색할 수 없음',
  103: '도착 지점 주변 도로를 탐색할 수 없음',
  104: '출발지와 도착지가 5m 이내',
  105: '시작 지점 주변 도로에 유고 정보',
  106: '도착 지점 주변 도로에 유고 정보',
  107: '경유지 주변 도로에 유고 정보',
};

for (const [code, msg] of Object.entries(CAR_NO_ROUTE_CODES)) {
  test(`자가용 — result_code=${code}(${msg})는 noRoute다`, async () => {
    const fetchImpl = fakeFetch({
      body: { routes: [{ result_code: Number(code), result_msg: msg }] },
    });

    const result = await carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

    // 공식 코드 표를 못 구해서 세분화하지 않는다(§6-2 ⚠️). 대신 원본 코드를
    // providerStatus로 남겨, 실제로 나오는 값을 모은 뒤 매핑을 채운다.
    assert.deepEqual(result, {
      ok: false,
      reason: 'noRoute',
      providerStatus: code,
    });
  });
}

test('자가용 — result_code는 0인데 summary가 없으면 invalidResponse다', async () => {
  // 조용히 undefined를 durationSec에 넣으면 정렬이 NaN으로 무너진다.
  const fetchImpl = fakeFetch({ body: { routes: [{ result_code: 0 }] } });

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('invalidResponse'),
  );
});

test('자가용 — routes 자체가 없으면 invalidResponse다', async () => {
  const fetchImpl = fakeFetch({ body: {} });

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('invalidResponse'),
  );
});

// ─────────────────────── HTTP 오류 → kind 매핑 (§6-3) ───────────────────────

test('HTTP 400 + code -10(한도 초과)은 limitExceeded다', async () => {
  // 🔴 여기가 이 표의 존재 이유다. 400을 "우리 요청 버그"로 뭉개면 쿼터 소진이 묻힌다.
  const fetchImpl = fakeFetch({
    ok: false,
    status: 400,
    body: { errorType: 'BadRequest', code: -10, message: 'API limit has been exceeded.' },
  });

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    (error) => {
      assert.equal(error.kind, 'limitExceeded');
      assert.equal(error.httpStatus, 400);
      assert.equal(error.providerCode, -10);
      return true;
    },
  );
});

test('HTTP 400인데 code가 -10이 아니면 upstreamHttp다 (요청 구성 오류)', async () => {
  const fetchImpl = fakeFetch({
    ok: false,
    status: 400,
    body: { errorType: 'BadRequest', code: -2, message: 'sx is required' },
  });

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('upstreamHttp'),
  );
});

test('HTTP 429는 limitExceeded다 (초당 제한)', async () => {
  const fetchImpl = fakeFetch({ ok: false, status: 429, body: {} });

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('limitExceeded'),
  );
});

for (const status of [401, 403]) {
  test(`HTTP ${status}는 auth다`, async () => {
    const fetchImpl = fakeFetch({ ok: false, status, body: {} });

    await assert.rejects(
      () => carDurationSec(gangnam, hongdae, { apiKey: 'bad', fetchImpl }),
      rejectsWithKind('auth'),
    );
  });
}

test('HTTP 403 + code -3은 auth다 (카카오맵 사용 설정 미활성 진단용)', async () => {
  const fetchImpl = fakeFetch({ ok: false, status: 403, body: { code: -3 } });

  await assert.rejects(
    () => transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    (error) => {
      assert.equal(error.kind, 'auth');
      assert.equal(error.providerCode, -3);
      return true;
    },
  );
});

test('HTTP 500은 upstreamHttp다', async () => {
  const fetchImpl = fakeFetch({ ok: false, status: 500, body: {} });

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('upstreamHttp'),
  );
});

test('오류 body가 JSON이 아니어도 HTTP로 갈라낸다', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 401,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    },
  });

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('auth'),
  );
});

test('타임아웃은 kind=timeout으로 감싼다', async () => {
  const fetchImpl = async () => {
    const error = new Error('The operation was aborted due to timeout');
    error.name = 'TimeoutError';
    throw error;
  };

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('timeout'),
  );
});

test('네트워크 오류는 kind=upstreamHttp다', async () => {
  const fetchImpl = async () => {
    throw new TypeError('fetch failed');
  };

  await assert.rejects(
    () => carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('upstreamHttp'),
  );
});

test('요청에 타임아웃 signal이 붙는다', async () => {
  const fetchImpl = fakeFetch({ body: carSuccess });

  await carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl, timeoutMs: 1000 });

  assert.ok(fetchImpl.calls[0].options.signal instanceof AbortSignal);
});

// ────────────────────────────── 대중교통 ──────────────────────────────

// 강남역 → 홍대입구역 실측 응답(§3-3). steps·path는 우리가 안 쓰므로 뺐다.
const transitSuccess = {
  status: 'OK',
  routes: [
    {
      properties: { type: 'SUBWAY', totalDistance: 22336, totalTime: 2683, transfers: 0 },
    },
  ],
};

test('대중교통 — totalTime(초)·거리·환승을 꺼낸다', async () => {
  const fetchImpl = fakeFetch({ body: transitSuccess });

  const result = await transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  // 카카오맵은 초로 준다 — ODsay처럼 ×60 하면 45시간이 된다.
  assert.deepEqual(result, {
    ok: true,
    durationSec: 2683,
    distanceM: 22336,
    transfers: 0,
  });
});

test('🔴 대중교통 — 최속이 아니라 이동비용으로 고른다 (환승 1회 = 5분)', async () => {
  // 🔴 실측 응답 그대로다(§3-3, 15개 중 3개). 최속은 2,094초짜리인데 **환승이 2회**다.
  //    최속만 보면 34분·2환승을 태우게 된다 — 사용자가 "한 번에 가고 싶다"는 그 자리다.
  //    2,683 + 0 = 2,683  vs  2,094 + 2×300 = 2,694  →  44분·0환승이 이긴다.
  //
  // ⚠️ **여백이 11초뿐이다.** 페널티를 5분보다 낮추면 이 테스트가 가장 먼저 깨진다 —
  //    그때는 "환승을 사실상 무시하기로 했다"는 뜻이므로, 고치기 전에 그게 의도인지 본다.
  const fetchImpl = fakeFetch({
    body: {
      status: 'OK',
      routes: [
        { properties: { type: 'SUBWAY', totalTime: 2683, totalDistance: 22336, transfers: 0 } },
        { properties: { type: 'SUBWAY', totalTime: 2094, totalDistance: 19800, transfers: 2 } },
        { properties: { type: 'BUS', totalTime: 4908, totalDistance: 25100, transfers: 0 } },
      ],
    },
  });

  const result = await transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  // 거리·환승도 **고른 경로의 것**이어야 한다. 섞이면 "2,683초인데 환승 2회"가 된다.
  assert.deepEqual(result, {
    ok: true,
    durationSec: 2683,
    distanceM: 22336,
    transfers: 0,
  });
});

test('🔴 대중교통 — routes[0]을 그대로 쓰지 않는다', async () => {
  // 카카오가 정렬 기준을 공개하지 않으므로 "추천순 첫 번째"는 계약이 될 수 없다(§6-5).
  // 위 테스트는 마침 routes[0]이 이기는 배치라, 순서를 안 믿는다는 건 따로 못 박는다.
  const fetchImpl = fakeFetch({
    body: {
      status: 'OK',
      routes: [
        { properties: { type: 'BUS', totalTime: 3600, totalDistance: 25000, transfers: 1 } },
        { properties: { type: 'SUBWAY', totalTime: 2400, totalDistance: 20000, transfers: 0 } },
      ],
    },
  });

  const result = await transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  // 3,600 + 300 = 3,900  vs  2,400 + 0 = 2,400
  assert.equal(result.durationSec, 2400);
  assert.equal(result.transfers, 0);
});

test('대중교통 — 환승을 줄이려고 무한정 느린 경로를 고르지는 않는다', async () => {
  // 페널티는 5분이지 무한이 아니다. 환승 1회를 피하려고 1시간을 더 타지는 않는다.
  const fetchImpl = fakeFetch({
    body: {
      status: 'OK',
      routes: [
        { properties: { type: 'SUBWAY', totalTime: 1800, totalDistance: 20000, transfers: 1 } },
        { properties: { type: 'BUS', totalTime: 5400, totalDistance: 30000, transfers: 0 } },
      ],
    },
  });

  const result = await transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  // 1,800 + 300 = 2,100  vs  5,400 + 0 = 5,400
  assert.equal(result.durationSec, 1800);
  assert.equal(result.transfers, 1);
});

test('대중교통 — totalTime이 없는 경로는 건너뛴다', async () => {
  const fetchImpl = fakeFetch({
    body: {
      status: 'OK',
      routes: [
        { properties: { type: 'BUS' } },
        { properties: { type: 'SUBWAY', totalTime: 2683, totalDistance: 22336, transfers: 0 } },
      ],
    },
  });

  const result = await transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.durationSec, 2683);
});

test('대중교통 — 쓸 수 있는 경로가 하나도 없으면 invalidResponse다', async () => {
  const fetchImpl = fakeFetch({
    body: { status: 'OK', routes: [{ properties: { type: 'BUS' } }] },
  });

  await assert.rejects(
    () => transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('invalidResponse'),
  );
});

test('대중교통 — status=OK인데 routes가 비면 noRoute다', async () => {
  const fetchImpl = fakeFetch({ body: { status: 'OK', routes: [] } });

  const result = await transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.deepEqual(result, { ok: false, reason: 'noRoute', providerStatus: 'OK' });
});

// status → reason 매핑(§6-2). 정책 계층이 카카오 코드 표를 몰라도 되게 하는 게 목적이다.
const TRANSIT_REASONS = {
  NO_RESULTS: 'noRoute', // 장거리(제주)가 여기로 떨어진다
  STARTNODES_NULL: 'unreachableEndpoint',
  ENDNODES_NULL: 'unreachableEndpoint',
  EQUAL_POINTS: 'samePoint',
};

for (const [status, reason] of Object.entries(TRANSIT_REASONS)) {
  test(`대중교통 — status=${status}는 ${reason}이다`, async () => {
    const fetchImpl = fakeFetch({ body: { status } });

    const result = await transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

    assert.deepEqual(result, { ok: false, reason, providerStatus: status });
  });
}

test('대중교통 — status=INVALID_REQUEST는 throw한다 (우리 요청 오류)', async () => {
  // 실패값으로 뭉개면 파라미터를 틀린 채 "아무도 못 온다"가 되고 원인을 못 찾는다.
  const fetchImpl = fakeFetch({ body: { status: 'INVALID_REQUEST' } });

  await assert.rejects(
    () => transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('upstreamHttp'),
  );
});

test('대중교통 — 모르는 status는 invalidResponse다', async () => {
  // 카카오가 status를 추가하면 조용히 noRoute로 뭉개지 않고 드러내야 한다.
  const fetchImpl = fakeFetch({ body: { status: 'SOMETHING_NEW' } });

  await assert.rejects(
    () => transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('invalidResponse'),
  );
});

test('대중교통 — 좌표는 start_x=경도, start_y=위도로 보낸다', async () => {
  const fetchImpl = fakeFetch({ body: transitSuccess });

  await transitDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  // 자가용과 파라미터 규약이 다르다. 틀리면 내부 필드명(sx)으로 오류가 와서 안 보인다.
  const { url } = fetchImpl.calls[0];
  assert.match(url, /start_x=127\.0276&start_y=37\.4979/);
  assert.match(url, /end_x=126\.9236&end_y=37\.5563/);
});

test('대중교통 — 인증은 KakaoAK 헤더다 (장소검색과 같은 키)', async () => {
  const fetchImpl = fakeFetch({ body: transitSuccess });

  await transitDurationSec(gangnam, hongdae, { apiKey: 'mykey', fetchImpl });

  assert.equal(fetchImpl.calls[0].options.headers.Authorization, 'KakaoAK mykey');
});

// ─────────────────── 경로 좌표·단계 (carRoute · transitRoute) ───────────────────
//
// 여기서 못 박는 것은 **좌표 순서**다. 카카오는 경도를 먼저 주므로 뒤집어 읽으면
// 위도 127도·경도 37도가 되어 선이 지구 반대편에 그려지는데, **오류는 안 난다.**
// 나머지는 실측 응답 모양(docs/travel_time.md §3-4)을 픽스처로 고정한다.

/** 자가용 실측 모양 — sections[].roads[].vertexes가 평탄 배열 [lng, lat, …]. */
const carRouteSuccess = {
  routes: [
    {
      result_code: 0,
      result_msg: '길찾기 성공',
      summary: { distance: 17117, duration: 3069, fare: { taxi: 20800, toll: 1200 } },
      sections: [
        {
          roads: [
            { name: '서초대로', vertexes: [127.0276, 37.4979, 127.0277, 37.4980] },
            { name: '강남대로', vertexes: [127.0278, 37.4981] },
          ],
        },
      ],
    },
  ],
};

/** 대중교통 실측 모양 — routes[].steps[].properties + path.points([lng, lat] 배열). */
const transitRouteSuccess = {
  status: 'OK',
  routes: [
    {
      properties: {
        type: 'SUBWAY',
        totalTime: 2105,
        totalDistance: 16972,
        transfers: 2,
        fare: { value: 2350 },
      },
      steps: [
        {
          properties: {
            guidance: '신분당선 (강남 > 신논현)',
            type: 'SUBWAY',
            distance: 900,
            time: 102,
            stops: [{ name: '강남' }, { name: '신논현' }],
            vehicles: [{ name: '신분당선', type: '일반' }],
          },
          path: { points: [[127.0281, 37.4981], [127.0249, 37.5045]] },
        },
        {
          // 🔴 도보에는 vehicles 키가 아예 없다(실측).
          properties: {
            guidance: '신논현신논현역 환승',
            type: 'WALKING',
            distance: 141,
            time: 220,
            stops: [{ name: '신논현' }, { name: '신논현' }],
          },
          path: { points: [[127.0249, 37.5045]] },
        },
        {
          // 🔴 같은 정류장을 지나는 버스가 여러 대 온다(실측 3-transit.json route 7·9는
          // 3대, 4-transit-near.json은 14대). 첫 대만 남기면 화면이 *"이 버스만 온다"* 로
          // 읽힌다. 중간 정류장도 여기서 나온다 — `6개 정류장 ⌄` 펼치기의 재료다.
          properties: {
            guidance: '5714 (구로디지털단지역 > 홍대입구역)',
            type: 'BUS',
            distance: 3200,
            time: 780,
            stops: [
              { name: '구로디지털단지역' },
              { name: '신도림역' },
              { name: '영등포구청역' },
              { name: '홍대입구역' },
            ],
            vehicles: [
              { name: '5714', type: '지선' },
              { name: '603', type: '간선' },
            ],
          },
          path: { points: [[126.9012, 37.5152], [126.9236, 37.5563]] },
        },
      ],
    },
  ],
};

test('carRoute — 🔴 vertexes를 [lng, lat] 순서로 읽는다', async () => {
  const fetchImpl = fakeFetch({ body: carRouteSuccess });

  const result = await carRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.deepEqual(result.legs[0].points[0], { lat: 37.4979, lng: 127.0276 });
});

test('carRoute — 🔴 경로 좌표를 받으려고 summary=true를 붙이지 않는다', async () => {
  const fetchImpl = fakeFetch({ body: carRouteSuccess });

  await carRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.ok(!fetchImpl.calls[0].url.includes('summary=true'));
});

test('carRoute — 계산용 carDurationSec은 여전히 summary=true다 (응답이 커지면 안 된다)', async () => {
  const fetchImpl = fakeFetch({ body: carSuccess });

  await carDurationSec(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.ok(fetchImpl.calls[0].url.includes('summary=true'));
});

test('carRoute — roads를 하나의 leg로 잇는다 (도로 분절 수는 실시간으로 달라진다)', async () => {
  const fetchImpl = fakeFetch({ body: carRouteSuccess });

  const result = await carRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.legs.length, 1);
  assert.equal(result.legs[0].mode, 'car');
  assert.equal(result.legs[0].points.length, 3);
});

test('carRoute — 시간·거리·통행료를 돌려준다 (택시요금은 아니다)', async () => {
  const fetchImpl = fakeFetch({ body: carRouteSuccess });

  const result = await carRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.durationSec, 3069);
  assert.equal(result.distanceM, 17117);
  assert.equal(result.fareValue, 1200);
});

test('carRoute — 경로가 없으면 시간 조회와 같은 실패 규약이다', async () => {
  const fetchImpl = fakeFetch({
    body: { routes: [{ result_code: 104, result_msg: '출발지와 도착지가 5m 이내' }] },
  });

  const result = await carRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'noRoute');
});

test('transitRoute — 🔴 path.points를 [lng, lat] 순서로 읽는다', async () => {
  const fetchImpl = fakeFetch({ body: transitRouteSuccess });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.deepEqual(result.legs[0].points[0], { lat: 37.4981, lng: 127.0281 });
});

test('transitRoute — 🔴 단계는 routes[].steps에서 읽는다 (sections 아래가 아니다)', async () => {
  const fetchImpl = fakeFetch({ body: transitRouteSuccess });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.legs.length, 3);
  assert.deepEqual(
    result.legs.map((leg) => leg.mode),
    ['subway', 'walk', 'bus'],
  );
});

test('transitRoute — 노선·정류장을 화면이 조립할 수 있게 나른다', async () => {
  const fetchImpl = fakeFetch({ body: transitRouteSuccess });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.legs[0].line, '신분당선');
  assert.equal(result.legs[0].lineType, '일반');
  assert.equal(result.legs[0].fromStop, '강남');
  assert.equal(result.legs[0].toStop, '신논현');
  assert.equal(result.legs[0].stopCount, 2);
});

test('transitRoute — 🔴 중간 정류장 목록을 버리지 않는다 (`6개 정류장` 펼치기)', async () => {
  const fetchImpl = fakeFetch({ body: transitRouteSuccess });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.deepEqual(result.legs[2].stops, [
    '구로디지털단지역',
    '신도림역',
    '영등포구청역',
    '홍대입구역',
  ]);
});

test('transitRoute — 🔴 stopCount와 stops.length가 어긋나지 않는다', async () => {
  const fetchImpl = fakeFetch({ body: transitRouteSuccess });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  // 어긋나면 *"6개 정류장"* 을 눌렀을 때 5개가 펼쳐진다 — 화면에서만 드러나는 종류의 버그다.
  for (const leg of result.legs) {
    assert.equal(leg.stopCount, leg.stops.length);
  }
});

test('transitRoute — 🔴 같은 구간의 버스를 전부 나른다 (첫 대만 남기지 않는다)', async () => {
  const fetchImpl = fakeFetch({ body: transitRouteSuccess });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.deepEqual(result.legs[2].vehicles, [
    { name: '5714', type: '지선' },
    { name: '603', type: '간선' },
  ]);
  // 요약 필드는 여전히 첫 대다 — 화면 대부분이 대표 노선 한 줄만 쓴다.
  assert.equal(result.legs[2].line, '5714');
  assert.equal(result.legs[2].lineType, '지선');
});

test('transitRoute — 🔴 도보 구간에 vehicles가 없어도 터지지 않는다', async () => {
  const fetchImpl = fakeFetch({ body: transitRouteSuccess });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.legs[1].mode, 'walk');
  assert.equal(result.legs[1].line, null);
  assert.equal(result.legs[1].lineType, null);
  // 목록은 null이 아니라 빈 배열이다 — 화면이 길이만 보고 접기·펼치기를 정한다.
  assert.deepEqual(result.legs[1].vehicles, []);
});

test('transitRoute — stops 키가 아예 없는 단계도 빈 배열이다', async () => {
  const fetchImpl = fakeFetch({
    body: {
      status: 'OK',
      routes: [
        {
          properties: { totalTime: 600 },
          steps: [
            {
              properties: { type: '트램', time: 600, distance: 3000 },
              path: { points: [[127.03, 37.5]] },
            },
          ],
        },
      ],
    },
  });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.deepEqual(result.legs[0].stops, []);
  assert.deepEqual(result.legs[0].vehicles, []);
  assert.equal(result.legs[0].stopCount, 0);
});

test('transitRoute — 시간·환승·요금을 돌려준다', async () => {
  const fetchImpl = fakeFetch({ body: transitRouteSuccess });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.durationSec, 2105);
  assert.equal(result.transfers, 2);
  assert.equal(result.fareValue, 2350);
});

test('transitRoute — 모르는 단계 타입도 버리지 않고 그린다 (선이 끊기면 안 된다)', async () => {
  const fetchImpl = fakeFetch({
    body: {
      status: 'OK',
      routes: [
        {
          properties: { totalTime: 600 },
          steps: [
            {
              properties: { type: '트램', time: 600, distance: 3000 },
              path: { points: [[127.03, 37.5]] },
            },
          ],
        },
      ],
    },
  });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.legs[0].mode, 'transit');
  assert.equal(result.legs[0].points.length, 1);
});

test('transitRoute — 🔴 시간 조회와 같은 경로를 고른다', async () => {
  // 선은 routes[0]으로 그리고 시간은 다른 규칙으로 재면 "34분이라더니 다른 길"이 된다.
  // (여기 픽스처엔 transfers가 없어 비용 = 시간이다)
  const fetchImpl = fakeFetch({
    body: {
      status: 'OK',
      routes: [
        {
          properties: { totalTime: 2683 },
          steps: [{ properties: { type: 'BUS' }, path: { points: [[127.1, 37.1]] } }],
        },
        {
          properties: { totalTime: 2094 },
          steps: [{ properties: { type: 'SUBWAY' }, path: { points: [[127.2, 37.2]] } }],
        },
      ],
    },
  });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.durationSec, 2094);
  assert.deepEqual(result.legs[0].points[0], { lat: 37.2, lng: 127.2 });
});

test('transitRoute — 실패 규약은 시간 조회와 같다', async () => {
  const fetchImpl = fakeFetch({ body: { status: 'NO_RESULTS' } });

  const result = await transitRoute(gangnam, hongdae, { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'noRoute');
});
