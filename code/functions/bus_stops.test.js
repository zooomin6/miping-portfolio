/** bus_stops.js — 서울 우선순위·ID 분리·영구 캐시 회귀 테스트. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  busStopCacheKey,
  firestoreBusStopCache,
  resolveBusStop,
} from './bus_stops.js';

const query = { name: '강남역', lat: 37.4979, lng: 127.0276 };

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const response = responses.shift();
    assert.ok(response, `준비하지 않은 호출: ${url}`);
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      text: async () => JSON.stringify(response.body),
    };
  };
  impl.calls = calls;
  return impl;
}

const seoulSuccess = {
  msgHeader: { headerCd: '0', headerMsg: '정상적으로 처리되었습니다.' },
  msgBody: {
    itemList: [
      {
        stNm: '강남역',
        arsId: '22904',
        stId: '121900138',
        tmY: '37.498100',
        tmX: '127.027800',
      },
    ],
  },
};

const seoulEmpty = {
  msgHeader: { headerCd: '0', headerMsg: '정상적으로 처리되었습니다.' },
  msgBody: { itemList: [] },
};

const tagoSuccess = {
  response: {
    header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' },
    body: {
      items: {
        item: [
          {
            citycode: 23,
            nodeid: 'ICB121000541',
            nodenm: '강남역서초현대타워앞',
            gpslati: 37.49795,
            gpslong: 127.02765,
          },
        ],
      },
    },
  },
};

test('🔴 서울을 찾으면 TAGO를 호출하지 않는다', async () => {
  const fetchImpl = fakeFetch([{ body: seoulSuccess }]);

  const stop = await resolveBusStop(query, { apiKey: 'k', fetchImpl });

  assert.equal(stop.provider, 'seoul');
  assert.equal(fetchImpl.calls.length, 1);
  assert.match(fetchImpl.calls[0], /getStationByName/);
});

test('🔴 arsId(표시)와 stId(조회)를 다른 필드로 보존한다', async () => {
  const stop = await resolveBusStop(query, {
    apiKey: 'k',
    fetchImpl: fakeFetch([{ body: seoulSuccess }]),
  });

  assert.equal(stop.arsId, '22904');
  assert.equal(stop.stId, '121900138');
  assert.notEqual(stop.arsId, stop.stId);
});

test('서울에 없을 때만 TAGO 근접 정류소로 물러난다', async () => {
  const fetchImpl = fakeFetch([{ body: seoulEmpty }, { body: tagoSuccess }]);

  const stop = await resolveBusStop(query, { apiKey: 'k', fetchImpl });

  assert.equal(stop.provider, 'tago');
  assert.equal(stop.cityCode, 23);
  assert.equal(stop.nodeId, 'ICB121000541');
  assert.match(fetchImpl.calls[0], /getStationByName/);
  assert.match(fetchImpl.calls[1], /getCrdntPrxmtSttnList/);
});

test('500m 밖의 동명이 정류장은 서울 성공으로 인정하지 않는다', async () => {
  const farSeoul = structuredClone(seoulSuccess);
  farSeoul.msgBody.itemList[0].tmY = '37.600000';
  farSeoul.msgBody.itemList[0].tmX = '127.100000';
  const fetchImpl = fakeFetch([{ body: farSeoul }, { body: tagoSuccess }]);

  const stop = await resolveBusStop(query, { apiKey: 'k', fetchImpl });

  assert.equal(stop.provider, 'tago');
  assert.equal(fetchImpl.calls.length, 2);
});

test('영구 캐시에 있으면 외부 공급자를 호출하지 않는다', async () => {
  const cached = {
    provider: 'seoul',
    name: '강남역',
    lat: 37.4981,
    lng: 127.0278,
    arsId: '22904',
    stId: '121900138',
  };
  const fetchImpl = fakeFetch([]);
  const writes = [];
  const cache = {
    read: async () => cached,
    write: async (...args) => writes.push(args),
  };

  const stop = await resolveBusStop(query, { apiKey: 'k', fetchImpl, cache });

  assert.deepEqual(stop, cached);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(writes.length, 0);
});

test('찾은 정류소를 캐시에 쓴다', async () => {
  const writes = [];
  const cache = {
    read: async () => null,
    write: async (...args) => writes.push(args),
  };

  await resolveBusStop(query, {
    apiKey: 'k',
    fetchImpl: fakeFetch([{ body: seoulSuccess }]),
    cache,
  });

  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].stId, '121900138');
});

function fakeDb() {
  const store = new Map();
  return {
    store,
    collection: (collection) => ({
      doc: (id) => ({
        async get() {
          const key = `${collection}/${id}`;
          return { exists: store.has(key), data: () => store.get(key) };
        },
        async set(data) {
          store.set(`${collection}/${id}`, data);
        },
      }),
    }),
  };
}

test('Firestore 캐시는 TTL 없이 다시 읽는다', async () => {
  const db = fakeDb();
  const cache = firestoreBusStopCache(db, { now: () => 1234 });
  const value = {
    provider: 'seoul',
    name: '강남역',
    lat: 37.4981,
    lng: 127.0278,
    arsId: '22904',
    stId: '121900138',
  };

  await cache.write(query, value);
  assert.deepEqual(await cache.read(query), value);
  assert.equal(
    db.store.get(`busStopCache/${busStopCacheKey(query)}`).resolvedAt,
    1234,
  );
});

test('🔴 같은 100m 좌표라도 정류장 이름이 다르면 다른 캐시 칸이다', () => {
  const opposite = { ...query, name: '강남역.역삼세무서' };
  assert.notEqual(busStopCacheKey(query), busStopCacheKey(opposite));
});
