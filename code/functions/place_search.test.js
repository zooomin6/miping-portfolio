import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  mergeSearchResults,
  searchPlacesCore,
  PlaceSearchError,
  PLACE_SEARCH_TOO_LONG_MESSAGE,
  PLACE_SEARCH_BAD_QUERY_MESSAGE,
} from './place_search.js';
import { RateLimitError } from './rate_limit.js';

// 강남역 근처 기준점. 위도 1도 ≈ 111km → 0.00018도 ≈ 20m.
const BASE = { lat: 37.4979, lng: 127.0276 };
const north = (m) => String(BASE.lat + m / 111_000);

const place = (overrides = {}) => ({
  place_name: '강남역',
  road_address_name: '',
  address_name: '서울 강남구 역삼동',
  x: String(BASE.lng),
  y: String(BASE.lat),
  ...overrides,
});
const address = (overrides = {}) => ({
  address_name: '서울 강남구 역삼동 858',
  road_address: null,
  x: String(BASE.lng),
  y: north(500),
  ...overrides,
});

describe('mergeSearchResults', () => {
  test('도로명이 같으면 주소 결과를 뺀다', () => {
    const result = mergeSearchResults(
      [place({ road_address_name: '서울 강남구 강남대로 396' })],
      [address({ road_address: { address_name: '서울 강남구  강남대로 396 ' }, y: north(200) })],
    );
    assert.equal(result.places.length, 1);
    assert.equal(result.addresses.length, 0);
  });

  test('30m 안의 주소 결과를 뺀다', () => {
    const result = mergeSearchResults([place()], [address({ y: north(20) })]);
    assert.equal(result.addresses.length, 0);
  });

  test('30m 밖의 주소 결과는 남긴다', () => {
    const result = mergeSearchResults([place()], [address({ y: north(50) })]);
    assert.equal(result.addresses.length, 1);
  });

  test('이름만 같은 다른 지점은 합치지 않는다', () => {
    const result = mergeSearchResults([place(), place({ y: north(5000) })], []);
    assert.equal(result.places.length, 2);
  });

  test('같은 건물의 다른 가게는 합치지 않는다', () => {
    const result = mergeSearchResults(
      [place({ place_name: 'A카페' }), place({ place_name: 'B식당', y: north(10) })],
      [],
    );
    assert.equal(result.places.length, 2);
  });

  test('road_address가 null인 주소 결과도 처리한다', () => {
    const result = mergeSearchResults(
      [place({ road_address_name: '서울 강남구 강남대로 396' })],
      [address({ road_address: null, y: north(500) })],
    );
    assert.equal(result.addresses.length, 1);
  });

  test('좌표를 못 읽는 주소 결과는 비교에서 빼고 남긴다', () => {
    const result = mergeSearchResults([place()], [address({ x: 'x', y: 'y' })]);
    assert.equal(result.addresses.length, 1);
  });
});

/** 가짜 fetch. [responses]는 'keyword'·'address' → { status, body }. */
function fakeFetch(responses, calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    const kind = String(url).includes('/keyword.json') ? 'keyword' : 'address';
    const { status = 200, body = { documents: [] } } = responses[kind] ?? {};
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
}

function deps(overrides = {}) {
  const charges = [];
  return {
    charges,
    apiKey: 'secret-kakao-key',
    fetchImpl: fakeFetch({}),
    charge: async (args) => {
      charges.push(args);
    },
    today: () => '2026-11-30',
    ...overrides,
  };
}

describe('searchPlacesCore', () => {
  test('빈 검색어는 카카오를 부르지 않고 빈 결과', async () => {
    const calls = [];
    const d = deps({ fetchImpl: fakeFetch({}, calls) });
    const result = await searchPlacesCore({ query: '   ', principal: 'guest_x' }, d);
    assert.deepEqual(result, { places: [], addresses: [] });
    assert.equal(calls.length, 0);
    assert.equal(d.charges.length, 0);
  });

  test('100자 초과는 invalid-argument', async () => {
    await assert.rejects(
      () => searchPlacesCore({ query: 'a'.repeat(101), principal: 'guest_x' }, deps()),
      (error) =>
        error instanceof PlaceSearchError &&
        error.code === 'invalid-argument' &&
        error.message === PLACE_SEARCH_TOO_LONG_MESSAGE,
    );
  });

  test('문자열이 아니면 invalid-argument', async () => {
    await assert.rejects(
      () => searchPlacesCore({ query: 123, principal: 'guest_x' }, deps()),
      (error) =>
        error instanceof PlaceSearchError &&
        error.code === 'invalid-argument' &&
        error.message === PLACE_SEARCH_BAD_QUERY_MESSAGE,
    );
  });

  test('제한을 넘으면 RateLimitError를 그대로 던지고 카카오를 부르지 않는다', async () => {
    const calls = [];
    const d = deps({
      fetchImpl: fakeFetch({}, calls),
      charge: async () => {
        throw new RateLimitError('많아요');
      },
    });
    await assert.rejects(() => searchPlacesCore({ query: '강남', principal: 'guest_x' }, d), RateLimitError);
    assert.equal(calls.length, 0);
  });

  test('charge는 principal·placeSearch·오늘 날짜·500·searchCount·20000으로 부른다', async () => {
    const d = deps();
    await searchPlacesCore({ query: '강남', principal: 'guest_abc' }, d);
    assert.equal(d.charges.length, 1);
    const [args] = d.charges;
    assert.equal(args.principal, 'guest_abc');
    assert.equal(args.action, 'placeSearch');
    assert.equal(args.dateKey, '2026-11-30');
    assert.equal(args.principalLimit, 500);
    assert.equal(args.sharedField, 'searchCount');
    assert.equal(args.sharedLimit, 20_000);
    assert.equal(typeof args.principalMessage, 'string');
    assert.equal(typeof args.sharedMessage, 'string');
  });

  test('한쪽만 실패하면 나머지를 돌려준다', async () => {
    const d = deps({
      fetchImpl: fakeFetch({
        keyword: { body: { documents: [place()] } },
        address: { status: 500 },
      }),
    });
    const result = await searchPlacesCore({ query: '강남', principal: 'guest_x' }, d);
    assert.equal(result.places.length, 1);
    assert.deepEqual(result.addresses, []);
  });

  test('둘 다 실패하면 unavailable', async () => {
    const d = deps({ fetchImpl: fakeFetch({ keyword: { status: 429 }, address: { status: 429 } }) });
    await assert.rejects(
      () => searchPlacesCore({ query: '강남', principal: 'guest_x' }, d),
      (error) => error instanceof PlaceSearchError && error.code === 'unavailable',
    );
  });

  test('응답에 키가 없다', async () => {
    const d = deps({
      fetchImpl: fakeFetch({
        keyword: { body: { documents: [place()] } },
        address: { body: { documents: [address()] } },
      }),
    });
    const result = await searchPlacesCore({ query: '강남', principal: 'guest_x' }, d);
    assert.equal(JSON.stringify(result).includes('secret-kakao-key'), false);
  });

  test('카카오에 KakaoAK 헤더와 검색어를 보낸다', async () => {
    const calls = [];
    const d = deps({ fetchImpl: fakeFetch({}, calls) });
    await searchPlacesCore({ query: ' 강남 역 ', principal: 'guest_x' }, d);
    assert.equal(calls.length, 2);
    const keyword = new URL(calls.find((c) => c.url.includes('/keyword.json')).url);
    const addr = new URL(calls.find((c) => c.url.includes('/address.json')).url);
    assert.equal(keyword.pathname, '/v2/local/search/keyword.json');
    assert.equal(keyword.searchParams.get('query'), '강남 역');
    assert.equal(keyword.searchParams.get('size'), '15');
    assert.equal(addr.pathname, '/v2/local/search/address.json');
    assert.equal(addr.searchParams.get('size'), '10');
    for (const call of calls) {
      assert.equal(call.init.headers.Authorization, 'KakaoAK secret-kakao-key');
    }
  });
});
