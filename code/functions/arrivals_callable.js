/**
 * `getArrivals` callable — 실시간 도착 어댑터와 버스 정류소 영구 매핑을 배선한다.
 *
 * 🔴 **도착정보에는 캐시가 없다.** Firestore를 쓰는 곳은 좌표→정류소 ID 매핑뿐이다.
 * `getRoutes` 응답이나 3시간짜리 routeCache에는 어떤 도착값도 넣지 않는다.
 */
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { getFirestore } from 'firebase-admin/firestore';

import {
  ArrivalsError,
  ArrivalsInputError,
  busArrivalsSeoul,
  busArrivalsTago,
  getArrivalsCore,
  subwayArrivals,
} from './arrivals.js';
import { firestoreBusStopCache, resolveBusStop } from './bus_stops.js';

/** 공공데이터포털 일반 키 — TAGO와 서울 버스 API가 함께 쓴다. */
const publicDataServiceKey = defineSecret('PUBLIC_DATA_SERVICE_KEY');

/** 서울 열린데이터광장 실시간 지하철 전용 키(포털 일반 키와 다르다). */
const seoulSubwayKey = defineSecret('SEOUL_SUBWAY_KEY');

export const getArrivals = onCall(
  {
    region: 'asia-northeast3',
    maxInstances: 3,
    timeoutSeconds: 20,
    secrets: [publicDataServiceKey, seoulSubwayKey],
  },
  async (request) => {
    // getFirestore()를 최상단에서 부르면 index.js initializeApp()보다 먼저 평가된다.
    const db = getFirestore();
    const portalKey = publicDataServiceKey.value();
    const subwayKey = seoulSubwayKey.value();
    const stopCache = firestoreBusStopCache(db);

    const deps = {
      subwayArrivals: (stationName) => subwayArrivals(stationName, { apiKey: subwayKey }),
      resolveBusStop: (query) => resolveBusStop(query, {
        apiKey: portalKey,
        cache: stopCache,
      }),
      busArrivalsSeoul: (stop) => busArrivalsSeoul(stop, { apiKey: portalKey }),
      busArrivalsTago: (stop) => busArrivalsTago(stop, { apiKey: portalKey }),
    };

    try {
      return await getArrivalsCore({ items: request.data?.items }, deps);
    } catch (error) {
      throw toHttpsError(error);
    }
  },
);

function toHttpsError(error) {
  if (error instanceof ArrivalsInputError) {
    return new HttpsError('invalid-argument', error.message);
  }

  console.error('[getArrivals] 실패', error);

  if (error instanceof ArrivalsError) {
    switch (error.kind) {
      case 'limitExceeded':
        return new HttpsError(
          'resource-exhausted',
          '오늘 실시간 도착정보 사용량을 다 썼어요. 내일 다시 시도해 주세요.',
        );
      case 'auth':
        return new HttpsError('failed-precondition', '도착정보 서비스 설정에 문제가 있어요.');
      case 'timeout':
      case 'upstreamHttp':
        return new HttpsError(
          'unavailable',
          '도착정보 서비스가 응답하지 않아요. 잠시 후 다시 시도해 주세요.',
        );
      default:
        break;
    }
  }
  return new HttpsError('internal', '실시간 도착정보를 불러오지 못했어요.');
}
