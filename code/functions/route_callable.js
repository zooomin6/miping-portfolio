/**
 * `getRoutes` callable — [route.js](route.js)를 Firebase·카카오에 배선한다.
 *
 * **판단은 하나도 여기 없다.** 권한·상한·제외 규칙은 전부 route.js에 있고(그래서 유닛
 * 테스트로 덮인다), 이 파일은 Firestore 읽기와 카카오 키 주입, 오류를 callable 코드로
 * 옮기는 일만 한다. [midpoint_callable.js](midpoint_callable.js)와 같은 구조다.
 *
 * ⚠️ route.js를 이 파일과 합치면 **유닛 테스트가 `npm install` 없이는 못 돈다** —
 * firebase 패키지를 임포트하는 순간 그렇게 된다. 나눠 둔 이유가 그것이다.
 */
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';

import { getAdhocRoutesCore, getRoutesCore } from './route.js';
import { MidpointError } from './midpoint.js';
import { firestoreRouteCache } from './route_cache.js';
import { carRoute, transitRoute } from './travel_time.js';

/**
 * 카카오 REST API 키. 계산 함수와 **같은 시크릿**을 쓴다(쿼터 풀만 다르다).
 *
 * ⚠️ 선언만으로는 주입되지 않는다 — 아래 `secrets: [...]`가 있어야 런타임에 값이 들어온다
 * (docs/midpoint.md §8-1).
 */
const kakaoRestApiKey = defineSecret('KAKAO_REST_API_KEY');

export const getRoutes = onCall(
  {
    // 리전을 클라이언트와 맞춰야 호출된다(kakao_auth.dart의 functionsRegion).
    region: 'asia-northeast3',
    maxInstances: 3,
    // 대중교통 응답이 한 건 161KB다(docs/travel_time.md §3-4). 8명 방이면 1.3MB를
    // 파싱하므로 기본 256MiB로는 위험하다 — 계산 함수와 같은 이유로 올린다.
    memory: '512MiB',
    timeoutSeconds: 60,
    secrets: [kakaoRestApiKey],
  },
  async (request) => {
    // getFirestore()를 모듈 최상단에서 부르면 index.js의 initializeApp()보다 먼저 돈다
    // (ESM 임포트가 먼저 평가된다). 반드시 핸들러 안에서 얻는다.
    const db = getFirestore();
    const apiKey = kakaoRestApiKey.value();

    const deps = {
      readRoom: (roomId) => readRoom(db, roomId),
      readParticipants: (roomId) => readParticipants(db, roomId),
      // 계산과 **같은 카운터**를 쓴다 — 같은 카카오 쿼터를 나눠 쓰기 때문이다.
      chargeCall: (roomId) => chargeCall(db, roomId),
      chargeAdhocCall: () => chargeAdhocCall(db),
      // ⚠️ `timestampFromMillis`를 빼먹으면 `expiresAt`이 안 들어가고 **TTL이 조용히
      //    동작하지 않는다**. 여기 담기는 것은 실제 이동 경로 좌표다(route_cache.js).
      cache: firestoreRouteCache(db, {
        timestampFromMillis: (ms) => Timestamp.fromMillis(ms),
      }),
      route: (from, to, options) => route(from, to, { ...options, apiKey }),
    };

    try {
      // `origins`가 오면 방 밖(장소검색 탭) 결과의 경로다 — 계산 callable과 같은 갈림길이다.
      const origins = request.data?.origins;
      if (Array.isArray(origins)) {
        return await getAdhocRoutesCore(
          {
            origins,
            to: request.data?.to,
            departureTime: request.data?.departureTime,
          },
          deps,
        );
      }

      return await getRoutesCore(
        {
          roomId: request.data?.roomId,
          callerUid: request.auth?.uid,
          to: request.data?.to,
          uids: request.data?.uids,
          departureTime: request.data?.departureTime,
        },
        deps,
      );
    } catch (error) {
      throw toHttpsError(error);
    }
  },
);

/** 방 문서. 없으면 null — 정책 판단은 route.js가 한다. */
async function readRoom(db, roomId) {
  const snapshot = await db.collection('rooms').doc(roomId).get();
  return snapshot.exists ? snapshot.data() : null;
}

/**
 * 참여자 → 정책이 아는 모양. **서버가 직접 읽는다** — 그래서 클라이언트가 보낸 `uids`에
 * 참여자가 아닌 값이 섞여도 위험하지 않다.
 */
async function readParticipants(db, roomId) {
  const snapshot = await db.collection('rooms').doc(roomId).collection('participants').get();
  return snapshot.docs.map((doc) => {
    const data = doc.data();
    return {
      uid: doc.id,
      // ERD는 startLat/startLng, 계산·경로는 lat/lng다. 변환은 여기 한 곳뿐이다.
      lat: typeof data.startLat === 'number' ? data.startLat : null,
      lng: typeof data.startLng === 'number' ? data.startLng : null,
      transportMode: data.transportMode ?? 'publicTransit',
    };
  });
}

/**
 * 방별 하루 호출 수를 하나 올리고 **올린 뒤의 값**을 돌려준다.
 *
 * 읽고-쓰면 동시 호출에서 새어 나간다 → `increment` 한 줄이다(docs/midpoint.md §9 함정 6).
 * 계산 함수와 **같은 문서**를 쓴다(`rooms/{id}/usage/{KST 날짜}`).
 */
async function chargeCall(db, roomId) {
  const ref = db.collection('rooms').doc(roomId).collection('usage').doc(kstDateKey());
  await ref.set(
    { count: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() },
    { merge: true },
  );
  const snapshot = await ref.get();
  return snapshot.data()?.count ?? 1;
}

/**
 * 방 밖 조회의 **전역** 하루 호출 수. 계산 callable과 같은 문서(`adhocUsage/{KST 날짜}`)를
 * 쓴다 — 방 안에서 계산과 조회가 방별 카운터를 나눠 쓰는 것과 같은 이유다.
 */
async function chargeAdhocCall(db) {
  const ref = db.collection('adhocUsage').doc(kstDateKey());
  await ref.set(
    { count: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() },
    { merge: true },
  );
  const snapshot = await ref.get();
  return snapshot.data()?.count ?? 1;
}

/** `2026-08-12` (KST). 서버는 UTC로 돌아서 그냥 쓰면 한국 자정과 9시간 어긋난다. */
function kstDateKey(now = new Date()) {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 교통수단에 맞는 경로 어댑터로 보낸다.
 *
 * ⚠️ 대중교통은 `departureTime`을 안 받는다 — 카카오맵 API에 그 파라미터가 없어 **항상
 * 현재 기준**이다(docs/travel_time.md §3-2). 화면이 그 전제를 밝혀야 한다.
 */
function route(from, to, { mode, departureTime, apiKey }) {
  return mode === 'car'
    ? carRoute(from, to, { apiKey, departureTime })
    : transitRoute(from, to, { apiKey });
}

/**
 * 오류 → callable 코드. **사용자에게 보이는 문구는 원인을 숨기고, 로그에는 남긴다.**
 * 앱이 이 코드로 재시도 가능 여부를 가른다(route_repository.dart).
 */
function toHttpsError(error) {
  if (error instanceof MidpointError) {
    return new HttpsError(error.code, error.message);
  }

  console.error('[getRoutes] 실패', error);

  switch (error?.kind) {
    case 'limitExceeded':
      return new HttpsError(
        'resource-exhausted',
        '오늘 지도 서비스 사용량을 다 썼어요. 내일 다시 시도해 주세요.',
      );
    case 'auth':
      return new HttpsError('failed-precondition', '지도 서비스 설정에 문제가 있어요.');
    case 'timeout':
    case 'upstreamHttp':
      return new HttpsError(
        'unavailable',
        '지도 서비스가 응답하지 않아요. 잠시 후 다시 시도해 주세요.',
      );
    default:
      return new HttpsError('internal', '경로를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.');
  }
}
