/**
 * arrivals.js 유닛 테스트. 네트워크를 타지 않는다 — `fetchImpl`을 주입한다.
 *
 * 실행: cd functions && npm test
 *
 * 🔴 픽스처는 **실측 응답**(`tool/tago_spike_out/`)을 줄인 것이다. 서울숲(수인분당선)은
 * `barvlDt=0`이 오는 쪽이라 *"초를 안 주는 노선"* 을 그대로 담고 있고, 강남역서초현대타워앞은
 * TAGO가 인천(23) 소속으로 주는 그 정류소다(docs/next-steps.md §6-3).
 *
 * 서울 버스도 2026-08-21 ⑦⑧ 주간 실측을 줄인 픽스처다. 숫자 문구 23칸은 모두
 * `분×60+초 === traTime`이었고, `곧 도착`은 19~115초 양수, 운행종료/출발대기는 0이었다.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ArrivalsInputError,
  ArrivalsError,
  busArrivalsSeoul,
  busArrivalsTago,
  encodeServiceKey,
  getArrivalsCore,
  subwayArrivals,
  subwayStationQuery,
} from './arrivals.js';

/** 정해진 본문을 돌려주는 가짜 fetch. `fetchText`가 `.text()`를 쓴다. */
function fakeFetch({ ok = true, status = 200, body = '' } = {}) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok,
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
  impl.calls = calls;
  return impl;
}

function rejectsWithKind(kind) {
  return (error) => {
    assert.ok(error instanceof ArrivalsError, `ArrivalsError가 아니다: ${error}`);
    assert.equal(error.kind, kind);
    return true;
  };
}

/** 픽스처의 `recptnDt`(KST) 그 순간. 보정이 0이 되는 기준점이다. */
const measuredAtMs = Date.parse('2026-08-19T23:24:50+09:00');
const at = (offsetSec) => () => measuredAtMs + offsetSec * 1000;

// ─────────────────────────────── 지하철 ───────────────────────────────

/** 서울숲(수인분당선) 실측 — 한 응답 안에서 recptnDt가 3분 넘게 벌어진다. */
const subwaySuccess = {
  errorMessage: { status: 200, code: 'INFO-000', message: '정상 처리되었습니다.', total: 3 },
  realtimeArrivalList: [
    {
      subwayId: '1075',
      subwayNm: null,
      updnLine: '상행',
      trainLineNm: '왕십리행 - 왕십리방면',
      statnNm: '서울숲',
      btrainSttus: '일반',
      barvlDt: '0',
      bstatnNm: '왕십리',
      recptnDt: '2026-08-19 23:24:50',
      arvlMsg2: '서울숲 진입',
      arvlCd: '0',
      lstcarAt: '0',
    },
    {
      subwayId: '1075',
      updnLine: '상행',
      trainLineNm: '왕십리행 - 왕십리방면',
      barvlDt: '0',
      recptnDt: '2026-08-19 23:24:50',
      arvlMsg2: '[5]번째 전역 (한티)',
      arvlCd: '99',
      lstcarAt: '1',
    },
    {
      subwayId: '1075',
      updnLine: '하행',
      trainLineNm: '죽전행 - 압구정로데오방면',
      barvlDt: '0',
      recptnDt: '2026-08-19 23:21:31',
      arvlMsg2: '전역 도착',
      arvlCd: '5',
      lstcarAt: '0',
    },
  ],
};

/** 남부터미널(3호선) — 서울교통공사 구간이라 barvlDt가 숫자로 온다(§6-2). */
const subwayWithSeconds = {
  errorMessage: { code: 'INFO-000', total: 1 },
  realtimeArrivalList: [
    {
      subwayId: '1003',
      updnLine: '하행',
      trainLineNm: '오금행 - 양재방면',
      barvlDt: '270',
      recptnDt: '2026-08-19 23:24:50',
      arvlMsg2: '2분 후 (교대)',
      arvlCd: '99',
      lstcarAt: '0',
    },
  ],
};

test('지하철 — 도착 목록을 정규화한다', async () => {
  const fetchImpl = fakeFetch({ body: subwaySuccess });

  const result = await subwayArrivals('서울숲', {
    apiKey: 'k',
    fetchImpl,
    now: at(0),
  });

  assert.equal(result.ok, true);
  assert.equal(result.arrivals.length, 3);
  assert.equal(result.arrivals[0].kind, 'subway');
  assert.equal(result.arrivals[0].lineId, '1075');
  assert.equal(result.arrivals[0].message, '서울숲 진입');
});

test('지하철 — 🔴 barvlDt=0은 0초가 아니라 "초를 모른다"다', async () => {
  // 코레일·민자 구간(수인분당·경의중앙·신분당)은 전부 0으로 온다. 0초로 읽으면
  // 그 노선 전체가 "지금 도착"이 되어 사용자를 뛰게 만든다.
  const fetchImpl = fakeFetch({ body: subwaySuccess });

  const result = await subwayArrivals('서울숲', { apiKey: 'k', fetchImpl, now: at(0) });

  assert.equal(result.arrivals[0].etaSec, null);
});

test('지하철 — 초를 주는 노선은 그대로 읽는다', async () => {
  const fetchImpl = fakeFetch({ body: subwayWithSeconds });

  const result = await subwayArrivals('남부터미널', {
    apiKey: 'k',
    fetchImpl,
    now: at(0),
  });

  assert.equal(result.arrivals[0].etaSec, 270);
});

test('지하철 — 🔴 recptnDt 보정을 행마다 한다 (응답 안에서 10분까지 벌어진다)', async () => {
  const fetchImpl = fakeFetch({ body: subwayWithSeconds });

  // 그 행이 만들어진 지 60초가 지났다 → 남은 시간은 270이 아니라 210초다.
  const result = await subwayArrivals('남부터미널', {
    apiKey: 'k',
    fetchImpl,
    now: at(60),
  });

  assert.equal(result.arrivals[0].etaSec, 210);
});

test('지하철 — 보정 결과가 음수로 내려가지 않는다', async () => {
  const fetchImpl = fakeFetch({ body: subwayWithSeconds });

  const result = await subwayArrivals('남부터미널', {
    apiKey: 'k',
    fetchImpl,
    now: at(600),
  });

  assert.equal(result.arrivals[0].etaSec, 0);
});

test('지하철 — 🔴 recptnDt를 KST로 읽는다 (서버는 UTC로 돈다)', async () => {
  // UTC로 읽으면 9시간 어긋나 보정이 etaSec를 전부 0으로 깎는다.
  const fetchImpl = fakeFetch({ body: subwayWithSeconds });

  const result = await subwayArrivals('남부터미널', {
    apiKey: 'k',
    fetchImpl,
    now: at(0),
  });

  assert.equal(result.arrivals[0].measuredAt, measuredAtMs);
  assert.equal(result.arrivals[0].etaSec, 270);
});

test('지하철 — 종착과 방면을 갈라 준다', async () => {
  const fetchImpl = fakeFetch({ body: subwayWithSeconds });

  const result = await subwayArrivals('남부터미널', { apiKey: 'k', fetchImpl, now: at(0) });

  assert.equal(result.arrivals[0].headsign, '오금행');
  assert.equal(result.arrivals[0].direction, '양재방면');
});

test('지하철 — 🔴 상/하행을 해석하지 않고 그대로 나른다 (2호선은 내선/외선)', async () => {
  const fetchImpl = fakeFetch({
    body: {
      errorMessage: { code: 'INFO-000' },
      realtimeArrivalList: [
        { subwayId: '1002', updnLine: '내선', trainLineNm: '성수행 - 건대입구방면', barvlDt: '120', recptnDt: '2026-08-19 23:24:50' },
      ],
    },
  });

  const result = await subwayArrivals('강남', { apiKey: 'k', fetchImpl, now: at(0) });

  assert.equal(result.arrivals[0].updownLabel, '내선');
});

test('지하철 — 전역 개수와 막차 표시를 읽는다', async () => {
  const fetchImpl = fakeFetch({ body: subwaySuccess });

  const result = await subwayArrivals('서울숲', { apiKey: 'k', fetchImpl, now: at(0) });

  assert.equal(result.arrivals[1].stopsAway, 5);
  assert.equal(result.arrivals[1].isLastTrain, true);
  assert.equal(result.arrivals[0].isLastTrain, false);
});

test('지하철 — 데이터가 없으면 오류가 아니라 noArrivals다', async () => {
  const fetchImpl = fakeFetch({
    body: { errorMessage: { code: 'INFO-200', message: '해당하는 데이터가 없습니다.' } },
  });

  const result = await subwayArrivals('없는역', { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'noArrivals');
});

test('지하철 — 목록이 비어도 noArrivals다 (막차 이후)', async () => {
  const fetchImpl = fakeFetch({
    body: { errorMessage: { code: 'INFO-000' }, realtimeArrivalList: [] },
  });

  const result = await subwayArrivals('서울숲', { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'noArrivals');
});

test('지하철 — 🔴 일일 트래픽 초과는 재시도 금지로 갈라낸다', async () => {
  // 서울시 지하철 API의 일일 한도를 아직 공식 확인하지 못했다 — 실제로 걸리면 이 코드다.
  const fetchImpl = fakeFetch({
    body: { errorMessage: { code: 'ERROR-337', message: '일별 트래픽 요청 제한을 넘었습니다.' } },
  });

  await assert.rejects(
    () => subwayArrivals('강남', { apiKey: 'k', fetchImpl }),
    rejectsWithKind('limitExceeded'),
  );
});

test('지하철 — 인증키 오류는 auth다 (재시도해도 같다)', async () => {
  const fetchImpl = fakeFetch({
    body: { errorMessage: { code: 'INFO-100', message: '인증키가 유효하지 않습니다.' } },
  });

  await assert.rejects(
    () => subwayArrivals('강남', { apiKey: 'k', fetchImpl }),
    rejectsWithKind('auth'),
  );
});

test('지하철 — 모르는 코드도 원본을 담아 던진다', async () => {
  const fetchImpl = fakeFetch({
    body: { errorMessage: { code: 'ERROR-999', message: '처음 보는 오류' } },
  });

  await assert.rejects(
    () => subwayArrivals('강남', { apiKey: 'k', fetchImpl }),
    (error) => {
      assert.equal(error.kind, 'upstreamHttp');
      assert.equal(error.providerCode, 'ERROR-999');
      return true;
    },
  );
});

test('지하철 — 역 이름의 괄호 주석을 떼고 부른다', async () => {
  // 카카오는 `교대(법원.검찰청)`처럼 준다.
  const fetchImpl = fakeFetch({ body: subwaySuccess });

  await subwayArrivals('교대(법원.검찰청)', { apiKey: 'k', fetchImpl });

  assert.match(fetchImpl.calls[0].url, new RegExp(encodeURIComponent('교대') + '$'));
});

test('subwayStationQuery — 괄호만 떼고 `역`은 남긴다 (안 재본 것은 고치지 않는다)', () => {
  assert.equal(subwayStationQuery('교대(법원.검찰청)'), '교대');
  assert.equal(subwayStationQuery('서울역'), '서울역');
  assert.equal(subwayStationQuery('  '), null);
  assert.equal(subwayStationQuery(null), null);
});

// ─────────────────────────── 버스 · 경기·인천 (TAGO) ───────────────────────────

/** 강남역서초현대타워앞 실측 — 인천(23) 소속으로 온다(§6-3). */
const tagoSuccess = {
  response: {
    header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' },
    body: {
      totalCount: 2,
      items: {
        item: [
          {
            arrprevstationcnt: 1,
            arrtime: 229,
            nodeid: 'ICB121000541',
            nodenm: '강남역서초현대타워앞',
            routeid: 'ICB165000160',
            routeno: 9100,
            routetp: '광역버스',
            vehicletp: '일반차량',
          },
          {
            arrprevstationcnt: 4,
            arrtime: 776,
            routeid: 'ICB165000161',
            routeno: 'M6439',
            routetp: '광역버스',
          },
        ],
      },
    },
  },
};

const gangnamStop = { cityCode: 23, nodeId: 'ICB121000541' };

test('버스(TAGO) — arrtime을 초 그대로 읽는다', async () => {
  const fetchImpl = fakeFetch({ body: tagoSuccess });

  const result = await busArrivalsTago(gangnamStop, { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, true);
  assert.equal(result.arrivals[0].etaSec, 229);
  assert.equal(result.arrivals[0].stopsAway, 1);
  assert.equal(result.arrivals[0].kind, 'bus');
});

test('버스(TAGO) — 🔴 노선번호가 숫자로도 문자로도 온다', async () => {
  // 9100은 숫자, M6439는 문자열이다. 한쪽만 보면 화면에 `null`이 찍힌다.
  const fetchImpl = fakeFetch({ body: tagoSuccess });

  const result = await busArrivalsTago(gangnamStop, { apiKey: 'k', fetchImpl });

  assert.equal(result.arrivals[0].line, '9100');
  assert.equal(result.arrivals[1].line, 'M6439');
});

test('버스(TAGO) — 1건이면 배열이 아니라 객체로 온다', async () => {
  const fetchImpl = fakeFetch({
    body: {
      response: {
        header: { resultCode: '00' },
        body: { totalCount: 1, items: { item: { arrtime: 100, routeno: 740 } } },
      },
    },
  });

  const result = await busArrivalsTago(gangnamStop, { apiKey: 'k', fetchImpl });

  assert.equal(result.arrivals.length, 1);
  assert.equal(result.arrivals[0].line, '740');
});

test('버스(TAGO) — 곧 올 차가 없으면 noArrivals다 (오류가 아니다)', async () => {
  const fetchImpl = fakeFetch({
    body: {
      response: {
        header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' },
        body: { totalCount: 0, items: '' },
      },
    },
  });

  const result = await busArrivalsTago(gangnamStop, { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'noArrivals');
});

test('버스(TAGO) — 🔴 오류는 JSON을 요청해도 XML로 온다', async () => {
  // `_type=json`을 줘도 포털 오류는 XML이다. JSON.parse만 하면 invalidResponse로
  // 뭉개져 "미신청"이라는 진짜 원인이 사라진다.
  const fetchImpl = fakeFetch({
    body:
      '<OpenAPI_ServiceResponse><cmmMsgHeader>' +
      '<errMsg>SERVICE ERROR</errMsg>' +
      '<returnAuthMsg>NO_OPENAPI_SERVICE_ERROR</returnAuthMsg>' +
      '<returnReasonCode>12</returnReasonCode>' +
      '</cmmMsgHeader></OpenAPI_ServiceResponse>',
  });

  await assert.rejects(
    () => busArrivalsTago(gangnamStop, { apiKey: 'k', fetchImpl }),
    (error) => {
      assert.equal(error.kind, 'auth');
      assert.equal(error.providerCode, 12);
      return true;
    },
  );
});

test('버스(TAGO) — 트래픽 초과는 재시도 금지다', async () => {
  const fetchImpl = fakeFetch({
    body:
      '<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg>' +
      '<returnReasonCode>22</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>',
  });

  await assert.rejects(
    () => busArrivalsTago(gangnamStop, { apiKey: 'k', fetchImpl }),
    rejectsWithKind('limitExceeded'),
  );
});

test('버스(TAGO) — 정류소 ID가 없으면 호출하지 않는다', async () => {
  const fetchImpl = fakeFetch({ body: tagoSuccess });

  const result = await busArrivalsTago({ cityCode: null, nodeId: null }, {
    apiKey: 'k',
    fetchImpl,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unknownStop');
  assert.equal(fetchImpl.calls.length, 0);
});

test('encodeServiceKey — 🔴 이미 인코딩된 키를 또 인코딩하지 않는다', () => {
  // %2B가 %252B가 되면 오류 없이 인증만 실패한다.
  assert.equal(encodeServiceKey('abc%2Bdef'), 'abc%2Bdef');
  assert.equal(encodeServiceKey('abc+def'), 'abc%2Bdef');
});

// ─────────────────────────── 버스 · 서울 ───────────────────────────

test('버스(서울) — 🔴 한 줄에 담긴 버스 두 대를 둘로 펼치고 traTime만 ETA로 쓴다', async () => {
  // 서울은 다음 두 대를 arrmsg1/arrmsg2로 한 행에 담는다. 한 행 = 한 대로 읽으면
  // 두 번째 차가 통째로 사라진다.
  const fetchImpl = fakeFetch({
    body: {
      msgHeader: { headerCd: '0', headerMsg: '정상적으로 처리되었습니다.' },
      msgBody: {
        itemList: [
          {
            rtNm: '741',
            arrmsg1: '13분42초후[3번째 전]',
            arrmsg2: '21분43초후[4번째 전]',
            traTime1: '822',
            traTime2: '1303',
          },
        ],
      },
    },
  });

  const result = await busArrivalsSeoul({ stId: '121900138' }, { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, true);
  assert.equal(result.arrivals.length, 2);
  assert.equal(result.arrivals[0].line, '741');
  assert.equal(result.arrivals[0].etaSec, 822);
  assert.equal(result.arrivals[0].stopsAway, 3);
  assert.equal(result.arrivals[1].etaSec, 1303);
});

test('버스(서울) — `곧 도착`도 traTime 양수를 보존한다', async () => {
  const fetchImpl = fakeFetch({
    body: {
      msgHeader: { headerCd: '0' },
      msgBody: {
        itemList: { rtNm: '360', arrmsg1: '곧 도착', traTime1: '19' },
      },
    },
  });

  const result = await busArrivalsSeoul({ stId: '121000011' }, { apiKey: 'k', fetchImpl });

  assert.equal(result.arrivals[0].etaSec, 19);
  assert.equal(result.arrivals[0].message, '곧 도착');
});

test('버스(서울) — 🔴 traTime="0"은 곧 도착이 아니라 운행종료/출발대기다', async () => {
  const fetchImpl = fakeFetch({
    body: {
      msgHeader: { headerCd: '0' },
      msgBody: {
        itemList: {
          rtNm: '740',
          dir: '덕은동종점',
          arrmsg1: '운행종료',
          traTime1: '0',
        },
      },
    },
  });

  const result = await busArrivalsSeoul({ stId: '121900138' }, { apiKey: 'k', fetchImpl });

  assert.equal(result.arrivals.length, 1);
  assert.equal(result.arrivals[0].etaSec, null);
  assert.equal(result.arrivals[0].message, '운행종료');
  assert.equal(result.arrivals[0].direction, '덕은동종점');
});

test('버스(서울) — 빈 문장은 버린다', async () => {
  const fetchImpl = fakeFetch({
    body: {
      msgHeader: { headerCd: '0' },
      msgBody: { itemList: [{ rtNm: '740', arrmsg1: '출발대기', arrmsg2: '' }] },
    },
  });

  const result = await busArrivalsSeoul({ stId: '121900138' }, { apiKey: 'k', fetchImpl });

  assert.equal(result.arrivals.length, 1);
});

test('버스(서울) — 도착이 하나도 없으면 noArrivals다', async () => {
  const fetchImpl = fakeFetch({
    body: { msgHeader: { headerCd: '0' }, msgBody: { itemList: [] } },
  });

  const result = await busArrivalsSeoul({ stId: '121900138' }, { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'noArrivals');
});

test('버스(서울) — 🔴 arsId를 넣었을 때 오는 오류를 삼키지 않는다', async () => {
  // `올바르지 않은 API 요청`이 온다 — stId 대신 arsId를 넣은 실수를 조용히 넘기면
  // "이 정류장은 실시간이 없다"로 잘못 읽힌다.
  const fetchImpl = fakeFetch({
    body: {
      msgHeader: { headerCd: '4', headerMsg: '올바르지 않은 API 요청입니다.' },
      msgBody: null,
    },
  });

  await assert.rejects(
    () => busArrivalsSeoul({ stId: '22904' }, { apiKey: 'k', fetchImpl }),
    (error) => {
      assert.equal(error.kind, 'upstreamHttp');
      assert.equal(error.providerCode, '4');
      return true;
    },
  );
});

test('버스(서울) — stId가 없으면 호출하지 않는다', async () => {
  const fetchImpl = fakeFetch({ body: {} });

  const result = await busArrivalsSeoul({ stId: null }, { apiKey: 'k', fetchImpl });

  assert.equal(result.ok, false);
  assert.equal(fetchImpl.calls.length, 0);
});

// ─────────────────────────── 공통 ───────────────────────────

test('타임아웃은 timeout kind다 (재시도가 의미 있다)', async () => {
  const impl = async () => {
    const error = new Error('The operation was aborted due to timeout');
    error.name = 'TimeoutError';
    throw error;
  };

  await assert.rejects(
    () => subwayArrivals('강남', { apiKey: 'k', fetchImpl: impl }),
    rejectsWithKind('timeout'),
  );
});

test('HTTP 429는 limitExceeded다', async () => {
  const fetchImpl = fakeFetch({ ok: false, status: 429, body: '' });

  await assert.rejects(
    () => subwayArrivals('강남', { apiKey: 'k', fetchImpl }),
    rejectsWithKind('limitExceeded'),
  );
});

test('🔴 키를 URL에 그대로 넣는 공급자라도 로그에 남기지 않는다', async () => {
  // 서울시 API는 키가 **경로에** 들어간다. 오류 메시지에 URL을 담으면 키가 로그로 샌다
  // (docs/travel_time.md §10).
  const fetchImpl = fakeFetch({ ok: false, status: 500, body: 'boom' });

  await assert.rejects(
    () => subwayArrivals('강남', { apiKey: 'SECRET-KEY', fetchImpl }),
    (error) => {
      assert.ok(!error.message.includes('SECRET-KEY'), `키가 새어 나갔다: ${error.message}`);
      return true;
    },
  );
});

// ─────────────────────────── getArrivals 정책 ───────────────────────────

function coreDeps({ subwayResult, seoulResult, tagoResult, stop } = {}) {
  const calls = [];
  return {
    calls,
    subwayArrivals: async (name) => {
      calls.push(['subway', name]);
      return subwayResult ?? { ok: false, reason: 'noArrivals' };
    },
    resolveBusStop: async (query) => {
      calls.push(['resolve', query]);
      return stop ?? null;
    },
    busArrivalsSeoul: async (resolved) => {
      calls.push(['seoul', resolved]);
      return seoulResult ?? { ok: false, reason: 'noArrivals' };
    },
    busArrivalsTago: async (resolved) => {
      calls.push(['tago', resolved]);
      return tagoResult ?? { ok: false, reason: 'noArrivals' };
    },
  };
}

test('getArrivals — 지하철 노선 ID로 현재 구간만 고르고 빠른 순서로 정렬한다', async () => {
  const deps = coreDeps({
    subwayResult: {
      ok: true,
      arrivals: [
        { lineId: '1002', etaSec: 30 },
        { lineId: '1009', etaSec: 240 },
        { lineId: '1009', etaSec: 90 },
      ],
    },
  });

  const result = await getArrivalsCore(
    { items: [{ mode: 'subway', stopName: '신논현', lines: ['9호선'] }] },
    deps,
  );

  assert.deepEqual(result.results[0].arrivals.map((item) => item.etaSec), [90, 240]);
  assert.deepEqual(deps.calls, [['subway', '신논현']]);
});

test('getArrivals — 서울 매핑이면 stId를 서울 도착 어댑터로 보낸다', async () => {
  const stop = { provider: 'seoul', arsId: '22904', stId: '121900138' };
  const deps = coreDeps({
    stop,
    seoulResult: { ok: true, arrivals: [{ line: '146', etaSec: 227 }] },
  });

  const result = await getArrivalsCore(
    {
      items: [
        {
          mode: 'bus',
          stopName: '강남역',
          lat: 37.4979,
          lng: 127.0276,
          lines: ['146'],
        },
      ],
    },
    deps,
  );

  assert.equal(result.results[0].arrivals[0].etaSec, 227);
  assert.deepEqual(deps.calls[1], ['seoul', stop]);
  assert.equal(deps.calls.some(([provider]) => provider === 'tago'), false);
});

test('getArrivals — TAGO 매핑이면 cityCode/nodeId를 TAGO 도착 어댑터로 보낸다', async () => {
  const stop = { provider: 'tago', cityCode: 23, nodeId: 'ICB121000541' };
  const deps = coreDeps({
    stop,
    tagoResult: { ok: true, arrivals: [{ line: '9100', etaSec: 229 }] },
  });

  const result = await getArrivalsCore(
    {
      items: [
        {
          mode: 'bus',
          stopName: '강남역서초현대타워앞',
          lat: 37.4979,
          lng: 127.0276,
          lines: ['9100'],
        },
      ],
    },
    deps,
  );

  assert.equal(result.results[0].arrivals[0].etaSec, 229);
  assert.deepEqual(deps.calls[1], ['tago', stop]);
});

test('getArrivals — 정류소를 못 매핑하면 있는 척하지 않는다', async () => {
  const result = await getArrivalsCore(
    {
      items: [
        { mode: 'bus', stopName: '없는정류장', lat: 37.5, lng: 127, lines: ['1'] },
      ],
    },
    coreDeps(),
  );

  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].reason, 'unknownStop');
});

test('getArrivals — 요청한 노선이 응답에 없으면 noArrivals다', async () => {
  const deps = coreDeps({
    stop: { provider: 'seoul', stId: '121900138' },
    seoulResult: { ok: true, arrivals: [{ line: '740', etaSec: 100 }] },
  });

  const result = await getArrivalsCore(
    {
      items: [
        { mode: 'bus', stopName: '강남역', lat: 37.5, lng: 127, lines: ['146'] },
      ],
    },
    deps,
  );

  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].providerStatus, 'noMatchingLine');
});

test('getArrivals — 버스 좌표가 없으면 공급자를 부르기 전에 거부한다', async () => {
  const deps = coreDeps();

  await assert.rejects(
    () => getArrivalsCore(
      { items: [{ mode: 'bus', stopName: '강남역', lines: ['146'] }] },
      deps,
    ),
    ArrivalsInputError,
  );
  assert.equal(deps.calls.length, 0);
});

test('getArrivals — 빈 목록과 9개 초과 요청을 거부한다', async () => {
  await assert.rejects(
    () => getArrivalsCore({ items: [] }, coreDeps()),
    ArrivalsInputError,
  );
  await assert.rejects(
    () => getArrivalsCore(
      {
        items: Array.from({ length: 9 }, () => ({
          mode: 'subway',
          stopName: '강남',
          lines: ['2호선'],
        })),
      },
      coreDeps(),
    ),
    ArrivalsInputError,
  );
});

test('getArrivals — 노선 이름 없이 다른 노선 도착을 있는 척 돌려주지 않는다', async () => {
  await assert.rejects(
    () => getArrivalsCore(
      { items: [{ mode: 'subway', stopName: '강남', lines: [] }] },
      coreDeps(),
    ),
    ArrivalsInputError,
  );
});
