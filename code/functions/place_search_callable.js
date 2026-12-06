/**
 * `searchPlaces` callable — [place_search.js](place_search.js)를 Firebase·카카오에 배선한다.
 * 판단은 하나도 여기 없다(route_callable.js와 같은 구조).
 *
 * 🔴 **로그인을 요구하지 않는다.** 장소검색 탭은 비회원도 쓴다 — 비회원은 IP 해시로 센다
 * (`callablePrincipal`).
 */
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { PlaceSearchError, searchPlacesCore } from './place_search.js';
import { callablePrincipal, chargeSharedDaily, RateLimitError } from './rate_limit.js';

/** 계산·경로 함수와 같은 시크릿. ⚠️ 아래 `secrets: [...]`가 있어야 런타임에 값이 들어온다. */
const kakaoRestApiKey = defineSecret('KAKAO_REST_API_KEY');

export const searchPlaces = onCall(
  { region: 'asia-northeast3', maxInstances: 10, secrets: [kakaoRestApiKey] },
  async (request) => {
    try {
      return await searchPlacesCore(
        { query: request.data?.query, principal: callablePrincipal(request) },
        {
          apiKey: kakaoRestApiKey.value(),
          fetchImpl: fetch,
          // 방 밖 계산과 같은 함수 전용 카운터 문서(`adhocUsage/{날짜}`)의 별도 필드를 쓴다.
          charge: (args) => {
            const db = getFirestore();
            return chargeSharedDaily(
              { ...args, sharedRef: db.collection('adhocUsage').doc(args.dateKey) },
              // ⚠️ 빼먹으면 회원번호 해시 문서에 expiresAt이 안 들어가 TTL이 조용히 동작하지 않는다.
              { db, timestampFromMillis: (ms) => Timestamp.fromMillis(ms) },
            );
          },
        },
      );
    } catch (error) {
      if (error instanceof RateLimitError) throw new HttpsError('resource-exhausted', error.message);
      if (error instanceof PlaceSearchError) throw new HttpsError(error.code, error.message);
      // 오류 객체 전체를 찍는다(route_callable.js와 같다) — charge의 Firestore 오류·카카오 상태만 담기고 검색어는 없다.
      console.error('[searchPlaces] 실패', error);
      throw new HttpsError('internal', '검색에 실패했어요. 잠시 후 다시 시도해 주세요.');
    }
  },
);
