// Firestore 보안 규칙 테스트 (에뮬레이터).
//
// 실행 — 프로젝트 루트에서 (먼저 `cd rules-test && npm install`):
//   firebase emulators:exec --only firestore "node --test rules-test/rules.test.mjs"
//
// ⚠️ 디렉터리(`rules-test/`)를 넘기면 Node 22 + Windows에서 모듈로 오인해 실패한다.
//    파일을 직접 가리킬 것.
//
// ⚠️ `flutter test`로는 안 돈다. Dart가 아니라 Node이고, JVM(에뮬레이터)이 필요하다.
//
// 왜 이게 필요한가: 앱 테스트가 쓰는 `fake_cloud_firestore`는 **보안 규칙을 무시한다.**
// 그래서 flutter test가 전부 초록이어도 규칙은 하나도 검증되지 않는다. 실제로 그 탓에
// "들어가려면 읽어야 하고 읽으려면 멤버여야 하는" 순환 버그가 실기기 실측에서야 잡혔다
// (roadmap §10-2). 아래 '입장 전 내 문서 get' 테스트가 그 재현 케이스다.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';

const here = dirname(fileURLToPath(import.meta.url));

const HOST = 'kakao_host';
const GUEST = 'kakao_guest';
const STRANGER = 'kakao_stranger';
const ROOM = 'room1';

/**
 * 방 정원. ⚠️ `RoomRepository.maxParticipants`·`functions/room_write.js`의
 * `MAX_PARTICIPANTS`와 **같은 값이어야 한다.**
 *
 * 🔄 규칙에는 더 이상 정원 검사가 없다(2026-08-24 — 방 문서 수정을 통째로 닫았다).
 * 여기서는 시드용 값으로만 쓰고, 정원 경계 검증은 `functions/room_write.test.js`가 한다.
 */
const CAPACITY = 6;

let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'miping-rules-test',
    firestore: {
      rules: readFileSync(join(here, '..', 'firestore.rules'), 'utf8'),
    },
  });
});

after(() => testEnv.cleanup());
beforeEach(() => testEnv.clearFirestore());

/** 로그인한 사용자로 본 Firestore. */
const as = (uid) => testEnv.authenticatedContext(uid).firestore();
/** 로그인하지 않은 상태. */
const anon = () => testEnv.unauthenticatedContext().firestore();

/** 규칙을 끄고 미리 데이터를 심는다(테스트 준비는 규칙 대상이 아니다). */
async function seed({
  members = [HOST],
  status = 'WAITING',
  maxParticipants = CAPACITY,
} = {}) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'rooms', ROOM), {
      name: '캡스톤',
      hostUid: HOST,
      inviteCode: 'ABC234',
      status,
      // null이면 필드를 아예 넣지 않는다 — 규칙의 get(..., 8) 기본값을 검증하려고.
      ...(maxParticipants === null ? {} : { maxParticipants }),
      memberUids: members,
    });
    for (const uid of members) {
      // 🔴 `checked`(체크)는 2026-08-19에 방 공유 상태로 돌아왔다. 옛 `pinned`는 여전히
      // 안 쓴다 — 값이 낡아 있다(docs/midpoint-room-shared.md §1).
      await setDoc(doc(db, 'rooms', ROOM, 'participants', uid), {
        nickname: uid,
        startAddress: '강남역',
        startLat: 37.4979,
        startLng: 127.0276,
        transportMode: 'publicTransit',
        checked: true,
        ready: false,
      });
    }
    // 방 전체가 나눠 쓰는 후보 6곳. 함수만 쓰고 멤버가 읽는다.
    await setDoc(doc(db, 'rooms', ROOM, 'midpoint', 'current'), {
      resultId: '1755600000000',
      candidates: [{ lat: 37.4979, lng: 127.0276, maxTravelTime: 2400 }],
      excluded: [],
      basis: [{ uid: HOST, lat: 37.5, lng: 126.95, transportMode: 'publicTransit' }],
    });
    await setDoc(doc(db, 'rooms', ROOM, 'candidates', 'c1'), {
      name: '강남역',
      lat: 37.4979,
      lng: 127.0276,
      maxTravelTime: 2400,
      rank: 1,
    });
    await setDoc(
      doc(db, 'rooms', ROOM, 'candidates', 'c1', 'travelTimes', HOST),
      { durationSec: 1200, transportMode: 'publicTransit' },
    );
    await setDoc(doc(db, 'rooms', ROOM, 'nearbyPlaces', 'p1'), {
      name: '어느 카페',
      category: '카페',
    });
  });
}

describe('로그인 여부', () => {
  it('비로그인은 방을 못 읽는다', async () => {
    await seed();
    await assertFails(getDoc(doc(anon(), 'rooms', ROOM)));
  });

  it('비로그인은 방을 못 만든다', async () => {
    await assertFails(
      setDoc(doc(anon(), 'rooms', 'new'), {
        hostUid: HOST,
        memberUids: [HOST],
      }),
    );
  });
});

describe('rooms 읽기', () => {
  it('멤버는 자기 방을 읽는다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(getDoc(doc(as(GUEST), 'rooms', ROOM)));
  });

  it('남의 방은 못 읽는다', async () => {
    await seed();
    await assertFails(getDoc(doc(as(STRANGER), 'rooms', ROOM)));
  });

  it('내 방 목록 쿼리는 된다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      getDocs(
        query(
          collection(as(GUEST), 'rooms'),
          where('memberUids', 'array-contains', GUEST),
        ),
      ),
    );
  });

  // 🔴 **뒤집혔다**(2026-08-24). limit(1) 특례가 '코드로 입장'을 위해 열려 있었는데,
  // 규칙은 where의 *필드*를 못 봐서 **임의 필드 쿼리가 전부 통과했다** —
  // `where('name', ...).limit(1)`로 남의 방을 하나씩 훑고 그 문서의 `inviteCode`를 얻을 수
  // 있었다. 코드로 방을 찾는 일은 이제 `joinRoomByCode` 함수가 한다.
  it('🔴 초대코드 조회도 거부된다 (limit(1) 특례 제거)', async () => {
    await seed();
    await assertFails(
      getDocs(
        query(
          collection(as(STRANGER), 'rooms'),
          where('inviteCode', '==', 'ABC234'),
          limit(1),
        ),
      ),
    );
  });

  it('🔴 임의 필드 쿼리도 limit(1)로 뚫리지 않는다', async () => {
    // 특례가 남아 있던 동안 실제로 가능했던 공격이다 — 방 이름을 찍어 맞히면
    // 그 문서에 든 inviteCode가 그대로 나왔다.
    await seed();
    await assertFails(
      getDocs(
        query(
          collection(as(STRANGER), 'rooms'),
          where('name', '==', '캡스톤'),
          limit(1),
        ),
      ),
    );
  });

  it('limit 없는 전체 조회는 거부된다', async () => {
    await seed();
    await assertFails(getDocs(collection(as(STRANGER), 'rooms')));
  });
});

describe('rooms 만들기', () => {
  // 🔴 **뒤집혔다**(2026-08-24). 방 생성은 `createRoom` 함수 전용이다 — 서버가 방 문서·방장
  // 참여자·초대코드 예약을 **한 트랜잭션**으로 만든다. 클라이언트가 직접 만들면 예약 문서가
  // 없는 방이 생겨 초대코드 유일성이 깨진다(functions/room_write.js).
  it('🔴 나를 방장으로 세워도 방을 직접 못 만든다', async () => {
    await assertFails(
      setDoc(doc(as(HOST), 'rooms', 'new'), {
        name: '캡스톤',
        hostUid: HOST,
        inviteCode: 'XYZ789',
        status: 'WAITING',
        maxParticipants: CAPACITY,
        memberUids: [HOST],
      }),
    );
  });

  it('남을 방장으로 세우면 거부', async () => {
    await assertFails(
      setDoc(doc(as(HOST), 'rooms', 'new'), {
        hostUid: STRANGER,
        memberUids: [STRANGER],
      }),
    );
  });

  it('처음부터 남을 멤버로 넣으면 거부', async () => {
    await assertFails(
      setDoc(doc(as(HOST), 'rooms', 'new'), {
        hostUid: HOST,
        memberUids: [HOST, GUEST],
      }),
    );
  });

  // 방 삭제는 `leaveRoom` 함수가 한다. 규칙을 열어줘도 클라이언트는 서브컬렉션을
  // 못 지워서 participants·candidates가 고아로 남는다(functions/leave_room.js).
  it('🔴 멤버라도 방을 직접 못 지운다 (삭제는 함수가 한다)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(deleteDoc(doc(as(HOST), 'rooms', ROOM)));
  });
});

describe('rooms 입장(update)', () => {
  // 🔴 **뒤집혔다**(2026-08-24). 예전 `isJoining()`은 **초대코드를 검사하지 않아서**
  // roomId만 알면 코드 없이 가입됐다. 입장은 `joinRoomByCode` 함수 전용이 됐다.
  it('🔴 나를 memberUids에 추가할 수 없다 (코드 없이 가입되던 구멍)', async () => {
    await seed();
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM), {
        memberUids: arrayUnion(GUEST),
      }),
    );
  });

  it('입장하면서 방 이름을 같이 바꾸면 거부', async () => {
    await seed();
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM), {
        memberUids: arrayUnion(GUEST),
        name: '내가바꾼이름',
      }),
    );
  });

  it('남을 대신 넣어주는 건 거부', async () => {
    await seed();
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM), {
        memberUids: arrayUnion(STRANGER),
      }),
    );
  });

  // ⚠️ **정원 검사가 규칙에서 사라졌다**(2026-08-24). 여기 있던 경계 테스트 넷
  //    (정원 찬 방 / 정원 직전 / maxParticipants 없는 옛 방 / 저장된 정원 8 우선)은
  //    규칙이 방 문서 수정을 아예 안 열어 주므로 **전부 "거부"로 수렴해 의미가 없어졌다.**
  //
  //    그 그물은 `functions/room_write.test.js`로 옮겼다:
  //      '정원이 차면 roomFull이고 아무것도 늘지 않는다'
  //      '방 문서에 박힌 정원이 우선이다 (옛 방은 8명)'
  //      'maxParticipants 필드가 없는 방은 기본 정원으로 본다'
  //    규칙이 이중 방어를 하지 않게 된 대가이므로, 저 셋을 지우면 정원 검사가 무방비가 된다.
  it('🔴 정원과 무관하게 방 문서 수정 자체가 거부된다', async () => {
    await seed({
      members: Array.from({ length: CAPACITY - 1 }, (_, i) => `kakao_m${i}`),
    });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM), {
        memberUids: arrayUnion(GUEST),
      }),
    );
  });
});

// 🔴 **약속 설정도 서버로 갔다**(2026-08-24, `setMeeting` 함수). 여기 있던 네 테스트
// (멤버는 정할 수 있다 / 방 밖 사람은 못 한다 / 빈 이름·지난 시각 거부 / 방 이름 동시 변경
// 거부)는 규칙이 방 문서 수정을 아예 안 열어 주므로 **전부 "거부"로 수렴했다.**
//
// 이유는 participants 쪽에 있다: 새 약속은 전원을 미참석으로 초기화해야 하는데,
// 그러려면 **남의 참여자 문서에 쓰는 예외**가 필요했다. 그 예외로 아무 멤버나 남을 임의로
// 불참 처리할 수 있어서, 초기화를 트랜잭션으로 하는 서버로 옮겼다.
//
// 이름 길이·미래 시각 검증은 `functions/room_write.test.js`가 덮는다:
//   '약속 시각이 과거이거나 숫자가 아니면 invalid-argument다'
//   '약속 이름 길이 제한은 규칙과 같다'
//   '🔴 방 멤버가 아니면 약속을 정할 수 없다'
describe('rooms 약속 설정(update)', () => {
  it('🔴 방 멤버라도 약속을 직접 못 쓴다 (setMeeting 함수 전용)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM), {
        meetingName: '금요일 저녁',
        meetingAt: Timestamp.fromDate(new Date(Date.now() + 86_400_000)),
        meetingUpdatedAt: serverTimestamp(),
        status: 'WAITING',
      }),
    );
  });

  it('방 이름·방장도 못 바꾼다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM), { name: '가로챈 방' }),
    );
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM), { hostUid: GUEST }),
    );
  });

  // 🔴 후보가 나온 뒤에만 추천이 열린다(votes의 isVotingOpen). 그 값을 클라이언트가
  // 직접 올릴 수 있으면 후보가 없는데 추천이 열려 집계가 흔들린다.
  it('🔴 status를 직접 VOTING으로 올릴 수 없다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM), { status: 'VOTING' }),
    );
  });
});

describe('participants', () => {
  // 이 두 개가 오늘 실측에서 잡힌 순환 버그의 회귀 그물이다.
  it('입장 전이라도 내 문서는 읽을 수 있다 (순환 방지)', async () => {
    await seed();
    await assertSucceeds(
      getDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST)),
    );
  });

  it('멤버가 아니면 남의 문서는 못 읽는다', async () => {
    await seed();
    await assertFails(
      getDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', HOST)),
    );
  });

  it('멤버는 참여자 목록을 읽는다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      getDocs(collection(as(GUEST), 'rooms', ROOM, 'participants')),
    );
  });

  it('비멤버는 참여자 목록을 못 읽는다', async () => {
    await seed();
    await assertFails(
      getDocs(collection(as(STRANGER), 'rooms', ROOM, 'participants')),
    );
  });

  // 🔴 **뒤집혔다**(2026-08-24). 예전에는 `participantUid == me()`만 보고 생성을 열어
  // 줬는데, 그게 **방에 가입하지 않은 사람이 roomId만 알면 자기 문서를 심을 수 있는**
  // 구멍이었다. `checked`를 빼면 앱과 서버가 참석으로 읽어(기본값 true) 비회원 좌표가
  // 중간지점을 끌어당겼다. 참여자 문서는 이제 서버만 만든다(createRoom · joinRoomByCode).
  it('🔴 내 uid로도 참여자 문서를 못 만든다 (비회원이 문서를 심던 구멍)', async () => {
    await seed();
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        nickname: '게스트',
      }),
    );
  });

  it('🔴 방 멤버여도 참여자 문서를 못 만든다', async () => {
    // 멤버 조건을 붙여도 안 되는 것이 요점이다 — 생성은 memberUids 갱신과 한 트랜잭션이라야
    // 둘이 어긋나지 않는다(functions/room_write.js).
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        nickname: '게스트',
        checked: false,
      }),
    );
  });

  it('남의 uid로 참여자 문서를 만들면 거부', async () => {
    await seed();
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', STRANGER), {
        nickname: '사칭',
      }),
    );
  });

  // 🔴 **위치는 자기 것만 고친다**(2026-08-20). 2026-07-29의 "방 멤버면 참여자
  // 문서를 서로 고칠 수 있다"를 좁힌 것이다(로드맵 Phase 3 결정) — 남이 내 출발지를
  // 바꿔 놓으면 *"왜 내 이동시간이 이렇지"* 를 되짚을 수가 없었다. 화면도 같이
  // 좁혔다: 연필은 내 카드에만 뜨고 남의 카드는 `i`로 읽기만 한다.
  it('🔴 멤버라도 남의 위치·교통수단은 못 고친다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', HOST), {
        startAddress: '강남역',
        transportMode: 'car',
      }),
    );
  });

  it('내 위치·교통수단은 고칠 수 있다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        startAddress: '강남역',
        transportMode: 'car',
      }),
    );
  });

  // 🔴 **뒤집혔다**(2026-08-24). 새 약속의 전원 초기화 때문에 열어 뒀던 예외인데,
  // 그 틈으로 **아무 멤버나 남을 임의로 불참 처리**할 수 있었다. 초기화는 이제
  // `setMeeting` 함수가 트랜잭션으로 한다(functions/room_write.js의 setMeetingCore).
  it('🔴 멤버라도 남의 참석을 끌 수 없다 (임의 불참 처리 구멍)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', HOST), {
        checked: false,
      }),
    );
  });

  it('입장하면서 바로 참석 상태로 만들 수는 없다', async () => {
    await seed();
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        nickname: '게스트',
        checked: true,
        startLat: 37.5,
        startLng: 127.0,
      }),
    );
  });

  // ── 화이트리스트: 정당한 조합은 반드시 통과해야 한다 ──────────────────
  //
  // 🔴 **이 셋은 그물이 아예 없던 자리다.** ④를 하면서 가장 깨지기 쉬운 경로인데
  // 테스트가 없었다(전수 조사에서 발견). 규칙이 `is string`/`is number`만 요구하면
  // '주소 비우기'가 즉시 막히는데, 그걸 잡아 줄 테스트가 없었다는 뜻이다.

  it('🔴 주소 비우기 — null 세 개 + checked:false 가 통과한다', async () => {
    // updateParticipant(clearAddress: true)가 보내는 조합. **필드를 지우는 게 아니라
    // 실제 null을 쓴다**(room_repository.dart) → 규칙이 null을 허용해야 한다.
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        startAddress: null,
        startLat: null,
        startLng: null,
        checked: false,
      }),
    );
  });

  it('🔴 좌표 없이 주소만 저장하는 것도 통과한다', async () => {
    // 연필 팝업에서 검색 결과를 고르지 않고 글자만 넣은 경우 — 좌표가 null로 간다.
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        startAddress: '서울 강남구 역삼동',
        startLat: null,
        startLng: null,
        checked: false,
      }),
    );
  });

  it('🔴 참석 끄기(checked 단독)가 통과한다', async () => {
    // room_detail_tab의 체크 해제가 보내는 유일한 조합이다.
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        checked: false,
      }),
    );
  });

  it('🔴 죽은 필드(ready·pinned)가 남은 옛 문서도 고칠 수 있다', async () => {
    // 실측 DB에 ready 26개·pinned 13개가 남아 있다(functions/tools/audit_rooms.mjs).
    // 규칙이 `keys().hasOnly(...)`로 **문서 전체**를 검사하면 이 문서들이 전부 수정
    // 불가가 된다 → 반드시 `affectedKeys()`(변경분)만 봐야 한다.
    await seed({ members: [HOST, GUEST] });
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(
        doc(ctx.firestore(), 'rooms', ROOM, 'participants', GUEST),
        { pinned: true },
      );
    });

    await assertSucceeds(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        nickname: '새 이름',
      }),
    );
  });

  // ── 화이트리스트: 밖에 있는 것은 막아야 한다 ──────────────────────────

  it('🔴 joinedAt은 못 고친다 (입장 순서 = 팔레트 칸)', async () => {
    // 고칠 수 있으면 색 순서를 조작할 수 있다(Room.paletteSlotOf).
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        joinedAt: serverTimestamp(),
      }),
    );
  });

  it('🔴 화이트리스트 밖의 필드는 못 쓴다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        점수: 9999,
      }),
    );
  });

  it('🔴 자료형이 어긋난 값은 거부된다', async () => {
    await seed({ members: [HOST, GUEST] });
    const ref = doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST);

    await assertFails(updateDoc(ref, { nickname: 12345 }));
    await assertFails(updateDoc(ref, { nickname: '' })); // 빈 이름
    await assertFails(updateDoc(ref, { startLat: '37.5' }));
    await assertFails(updateDoc(ref, { startAddress: true }));
    await assertFails(updateDoc(ref, { checked: 'yes' }));
    await assertFails(updateDoc(ref, { transportMode: 'bicycle' }));
  });

  it('멤버라도 남의 참석을 켤 수는 없다', async () => {
    await seed({ members: [HOST, GUEST] });
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(
        doc(ctx.firestore(), 'rooms', ROOM, 'participants', HOST),
        { checked: false },
      );
    });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', HOST), {
        checked: true,
      }),
    );
  });

  it('좌표가 없으면 참석을 켤 수 없다', async () => {
    await seed({ members: [HOST, GUEST] });
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(
        doc(ctx.firestore(), 'rooms', ROOM, 'participants', GUEST),
        { checked: false, startLat: null, startLng: null },
      );
    });

    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        checked: true,
      }),
    );
  });

  it('좌표와 참석을 같은 저장으로 켤 수 있다', async () => {
    await seed({ members: [HOST, GUEST] });
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(
        doc(ctx.firestore(), 'rooms', ROOM, 'participants', GUEST),
        { checked: false, startLat: null, startLng: null },
      );
    });

    await assertSucceeds(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        startAddress: '홍대입구역',
        startLat: 37.5563,
        startLng: 126.9236,
        checked: true,
      }),
    );
  });

  // 🔴 체크에 위치를 얹어 보내는 우회를 막는다 — `hasOnly`가 아니라 `hasAny`로
  // 적으면 이 한 줄이 통과한다.
  it('🔴 남의 체크에 위치를 얹어 보내면 거부된다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', HOST), {
        checked: false,
        startAddress: '남이 정한 위치',
      }),
    );
  });

  // 닉네임은 처음부터 본인 전용이었다 — 남이 내 이름을 바꾸면 사칭이 된다.
  it('멤버라도 남의 닉네임은 못 고친다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', HOST), {
        nickname: '사칭',
      }),
    );
  });

  it('내 닉네임은 고칠 수 있다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      updateDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST), {
        nickname: '게스트',
      }),
    );
  });

  it('비멤버는 참여자를 못 고친다', async () => {
    await seed();
    await assertFails(
      updateDoc(doc(as(STRANGER), 'rooms', ROOM, 'participants', HOST), {
        startAddress: '남의 위치',
      }),
    );
  });

  // 나가기는 `leaveRoom` 함수(admin SDK)가 한다. 규칙을 열면 **반쪽짜리 나가기**가
  // 되기 때문이다 — 참여자 문서를 지워도 memberUids에는 남아 여전히 멤버 취급이고,
  // 반대로 배열에서 빠지면 자기 문서를 지울 권한도 사라진다.
  it('🔴 내 참여자 문서라도 직접 못 지운다 (나가기는 함수가 한다)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      deleteDoc(doc(as(GUEST), 'rooms', ROOM, 'participants', GUEST)),
    );
  });
});

// 🔴 **`candidates`는 완전히 닫혔다**(2026-08-24). 각자 후보 하나를 방에 *제출*하던 단계가
// 없어지면서(2026-08-19) 읽는 코드도 쓰는 코드도 사라졌는데 쓰기 문만 열려 있었다 —
// 방 멤버가 아무도 안 읽는 문서를 필드 제한 없이 넣을 수 있었다.
//
// 여기 있던 테스트 8개(읽기 2 · 제출 4 · 이동시간 2)는 전부 "거부"로 수렴해 의미를 잃었다.
describe('candidates (사용 중지 — 완전히 닫혔다)', () => {
  const submission = { lat: 37.5445, lng: 127.0557, name: '성수동2가' };

  it('🔴 멤버도 후보를 읽을 수 없다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      getDoc(doc(as(GUEST), 'rooms', ROOM, 'candidates', 'c1')),
    );
  });

  it('🔴 멤버도 후보를 올릴 수 없다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'candidates', GUEST), submission),
    );
  });

  it('🔴 멤버도 이동시간을 읽을 수 없다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      getDoc(
        doc(as(GUEST), 'rooms', ROOM, 'candidates', 'c1', 'travelTimes', HOST),
      ),
    );
  });
});

// 캐시·카운터는 함수 전용이다. 열려 있으면 남의 방 참여자들의 동선이 보이거나
// (travelTimeCache) 하루 상한을 되돌려 쿼터를 태울 수 있다(usage). docs/midpoint.md §6-1.
describe('함수 전용 컬렉션', () => {
  it('이동시간 캐시는 못 읽는다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(getDoc(doc(as(GUEST), 'travelTimeCache', 'abc123')));
  });

  it('이동시간 캐시는 못 쓴다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'travelTimeCache', 'abc123'), { durationSec: 1 }),
    );
  });

  // 🔴 경로 캐시는 시간 하나가 아니라 **실제 이동 경로 좌표**를 담는다 — 열리면 남이
  // 어디를 거쳐 가는지까지 보인다. docs/route.md §4-1.
  it('경로 캐시는 못 읽는다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(getDoc(doc(as(GUEST), 'routeCache', 'abc123')));
  });

  it('경로 캐시는 못 쓴다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(setDoc(doc(as(GUEST), 'routeCache', 'abc123'), { legs: [] }));
  });

  // 🔴 문서 ID가 곧 초대코드다 — 읽기를 열면 목록을 훑어 **모든 방의 코드**를 얻는다.
  // 코드로 방을 찾는 일은 `joinRoomByCode` 함수가 대신 한다(functions/room_write.js).
  it('초대코드 예약은 못 읽는다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(getDoc(doc(as(GUEST), 'roomInviteCodes', 'ABC234')));
  });

  it('초대코드 예약은 못 쓴다 (남의 코드를 자기 방으로 돌려놓지 못한다)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'roomInviteCodes', 'ABC234'), { roomId: 'mine' }),
    );
  });

  // 🔴 초대코드 대입을 막는 유일한 문턱이다 — 열면 0으로 되돌려 무한히 시도한다.
  it('호출 카운터는 못 읽고 못 쓴다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      getDoc(doc(as(GUEST), 'rateLimits', `${GUEST}__joinRoomByCode`)),
    );
    await assertFails(
      setDoc(doc(as(GUEST), 'rateLimits', `${GUEST}__joinRoomByCode`), { count: 0 }),
    );
  });

  // 🔴 값을 바꾸면 같은 좌표가 엉뚱한 stId/nodeid로 연결돼 실시간 도착정보가 거짓이 된다.
  it('버스 정류장 영구 캐시는 못 읽는다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(getDoc(doc(as(GUEST), 'busStopCache', 'abc123')));
  });

  it('버스 정류장 영구 캐시는 못 쓴다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'busStopCache', 'abc123'), {
        provider: 'seoul',
        stId: '121900138',
      }),
    );
  });

  it('계산 결과 캐시는 못 쓴다 (가짜 후보 심기 방지)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'results', 'hash'), {
        candidates: [],
      }),
    );
  });

  it('하루 호출 카운터는 못 쓴다 (상한 우회 방지)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'usage', '2026-08-06'), {
        count: 0,
      }),
    );
  });

  it('🔴 멤버는 하루 호출 카운터를 읽는다 (버튼을 잠그려면 봐야 한다)', async () => {
    // 못 읽으면 앱이 "오늘 이미 찾았다"를 모른다 → 한 번 눌러 거절당해야 잠기고,
    // 앱을 껐다 켜면 그 기억이 사라져 다시 눌린다(2026-08-21에 고친 증상).
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      getDoc(doc(as(GUEST), 'rooms', ROOM, 'usage', '2026-08-06')),
    );
  });

  it('비멤버는 카운터를 못 읽는다', async () => {
    await seed();
    await assertFails(
      getDoc(doc(as(STRANGER), 'rooms', ROOM, 'usage', '2026-08-06')),
    );
  });
});

describe('midpoint (방 전체가 나눠 쓰는 후보 6곳)', () => {
  it('멤버는 후보를 읽는다 (팀원 전원이 호출 없이 같은 6곳을 본다)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      getDoc(doc(as(GUEST), 'rooms', ROOM, 'midpoint', 'current')),
    );
  });

  it('비멤버는 후보를 못 읽는다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      getDoc(doc(as(STRANGER), 'rooms', ROOM, 'midpoint', 'current')),
    );
  });

  // 🔴 열면 남이 가짜 후보를 방에 심는다 — 화면이 직접 보여주는 값이다.
  it('클라이언트는 후보를 못 쓴다 (함수 전용)', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'midpoint', 'current'), {
        candidates: [{ lat: 0, lng: 0 }],
      }),
    );
  });
});

describe('votes (추천)', () => {
  const vote = { candidateIds: ['0'] };

  it('VOTING이면 내 추천을 넣는다', async () => {
    await seed({ members: [HOST, GUEST], status: 'VOTING' });
    await assertSucceeds(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'votes', GUEST), vote),
    );
  });

  it('추천을 바꿀 수 있다 (§1-1 확정)', async () => {
    await seed({ members: [HOST, GUEST], status: 'VOTING' });
    const db = as(GUEST);
    await assertSucceeds(setDoc(doc(db, 'rooms', ROOM, 'votes', GUEST), vote));
    await assertSucceeds(
      updateDoc(doc(db, 'rooms', ROOM, 'votes', GUEST), {
        candidateIds: ['1', '2'],
      }),
    );
  });

  it('여러 곳을 한꺼번에 추천할 수 있다 (3곳까지)', async () => {
    await seed({ members: [HOST, GUEST], status: 'VOTING' });
    await assertSucceeds(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'votes', GUEST), {
        candidateIds: ['0', '2', '4'],
      }),
    );
  });

  // 🔴 앱에서만 막으면 앱을 거치지 않는 호출로 6곳을 다 추천해 추천수가 의미를 잃는다.
  it('4곳 이상 추천하면 거부 (1인 3곳 상한)', async () => {
    await seed({ members: [HOST, GUEST], status: 'VOTING' });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'votes', GUEST), {
        candidateIds: ['0', '1', '2', '3'],
      }),
    );
  });

  it('추천을 전부 풀면 빈 배열로 남는다 (문서를 지우지 않는다)', async () => {
    await seed({ members: [HOST, GUEST], status: 'VOTING' });
    await assertSucceeds(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'votes', GUEST), { candidateIds: [] }),
    );
  });

  it('남의 이름으로 추천하면 거부', async () => {
    await seed({ members: [HOST, GUEST], status: 'VOTING' });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'votes', HOST), vote),
    );
  });

  it('비멤버는 추천 못 한다', async () => {
    await seed({ status: 'VOTING' });
    await assertFails(
      setDoc(doc(as(STRANGER), 'rooms', ROOM, 'votes', STRANGER), vote),
    );
  });

  // 후보가 아직 없으면(WAITING) 추천할 대상 자체가 없다 — 함수가 후보를 저장할 때 VOTING이 된다.
  it('VOTING이 아니면 추천이 거부된다', async () => {
    await seed({ members: [HOST, GUEST], status: 'WAITING' });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'votes', GUEST), vote),
    );
  });

  it('candidateIds가 배열이 아니면 거부', async () => {
    await seed({ members: [HOST, GUEST], status: 'VOTING' });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'votes', GUEST), { candidateIds: '0' }),
    );
  });

  // 확정 결정(§1-1): 실시간 집계를 위해 서로의 표가 보인다.
  it('멤버는 다른 사람의 표를 읽는다', async () => {
    await seed({ members: [HOST, GUEST], status: 'VOTING' });
    await assertSucceeds(
      getDoc(doc(as(GUEST), 'rooms', ROOM, 'votes', HOST)),
    );
  });

  it('비멤버는 표를 못 읽는다', async () => {
    await seed({ status: 'VOTING' });
    await assertFails(
      getDoc(doc(as(STRANGER), 'rooms', ROOM, 'votes', HOST)),
    );
  });
});

describe('nearbyPlaces', () => {
  it('멤버는 추천장소를 읽는다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertSucceeds(
      getDoc(doc(as(GUEST), 'rooms', ROOM, 'nearbyPlaces', 'p1')),
    );
  });

  it('클라이언트는 추천장소를 못 쓴다', async () => {
    await seed({ members: [HOST, GUEST] });
    await assertFails(
      setDoc(doc(as(GUEST), 'rooms', ROOM, 'nearbyPlaces', 'fake'), {
        name: '내가게',
      }),
    );
  });
});
