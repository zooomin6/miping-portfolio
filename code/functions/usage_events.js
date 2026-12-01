/**
 * 버튼 사용 기록 — 앱이 보낸 이벤트를 정리해 `usageEvents`에 쓸 줄로 바꾼다.
 *
 * 🔴 **원문 roomId·uid·닉네임·좌표·주소·검색어는 남기지 않는다.** 모임 번호는 서버 비밀값을 섞은 해시,
 * 값은 허용 목록에 있는 키의 짧은 단어·작은 정수·불리언만 받는다. 허용 밖은 그 건만 버린다.
 *
 * ⚠️ firebase를 임포트하지 않는다 — 가짜로 테스트된다(usage_log.js와 같은 구조).
 * 설계: docs/superpowers/specs/2026-11-30-usage-events-sheet-design.md §4.
 */
import { createHmac } from 'node:crypto';

import { kstDateKey } from './usage_log.js';

export const MAX_EVENTS_PER_CALL = 50;
export const USAGE_EVENT_TTL_DAYS = 14;
const CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
const WORD = /^[a-z0-9_-]{1,32}$/;
const SESSION = /^[a-f0-9]{8,32}$/;

const e = (description, params = []) => ({ description, params });

/** 받는 이벤트와 값 — 시트의 설명 탭도 이 목록에서 만든다(usage_sheet.js). */
export const USAGE_EVENTS = {
  login: e('로그인 성공', ['method']),
  room_create: e('방 만들기 성공'),
  invite_send: e('카톡 초대 보냄'),
  result_share: e('결과 카톡 공유 성공'),
  room_join: e('방 참여 성공(via: link/code)', ['via']),
  origin_set: e('출발지 저장(where: room/adhoc)', ['where']),
  midpoint_calc: e('중간지점 계산 응답(outcome: ok·서버 오류 코드·client_error)', ['where', 'outcome']),
  candidate_vote: e('추천(하트) 켬', ['rank']),
  directions_open: e('카카오맵 길찾기', ['rank']),
  meeting_set: e('약속 저장(kind: new/change)', ['kind']),
  alt_routes_open: e('경로 링크 누름(label: alt=다른 경로 보기, detail=경로 자세히)', ['rank', 'label']),
  route_card_tap: e('가는 길 카드 누름(버튼이 아닌 카드)', ['own', 'rank']),
  result_open: e('방 결과 열림(via: button/share_card)', ['via']),
  tab_switch: e('개인↔방 탭 전환(to: personal/room) — 탭바를 누른 것만 센다(손가락으로 넘긴 것은 안 셈)', ['to']),
  room_open: e('방 목록에서 방 들어가기'),
  create_room_open: e('"방 만들기" 누름(성공은 room_create)'),
  join_room_open: e('"코드로 입장" 누름(성공은 room_join)'),
  tester_room_open: e('테스터 방 열기'),
  invite_open: e('초대 팝업 열기(보냄은 invite_send) — 사용자가 누른 것만(방 만들기 직후 자동으로 뜬 것은 안 셈)'),
  invite_code_copy: e('초대 코드 복사'),
  meeting_open: e('약속 팝업 열기(저장은 meeting_set)'),
  member_edit_open: e('내 출발지·수단 편집 열기(저장은 origin_set) — 참석을 켤 때 자동으로 열린 것도 포함(같은 시각 attend_toggle on과 함께 남는다)'),
  attend_toggle: e('참석 체크 켜기/끄기', ['on']),
  midpoint_find: e('방 "중간지점 찾기" 누름(응답은 midpoint_calc)'),
  room_leave: e('방 나가기 완료'),
  candidate_card_tap: e('후보 카드 눌러 상세 펼치기', ['rank']),
  why_open: e('순위 이유 보기', ['rank']),
  alt_route_select: e('다른 경로 화면에서 경로 고르기', ['index']),
  route_summary_expand: e('경로 화면 요약 펼치기'),
  adhoc_place_add_open: e('개인 탭 "장소 추가" 누름(넣으면 origin_set)'),
  adhoc_find: e('개인 탭 "중간지점 찾기" 누름'),
  history_open: e('최근 기록 다시 열기'),
  history_clear: e('최근 기록 전체 삭제'),
  settings_open: e('설정 열기'),
  support_open: e('문의 열기'),
  onboarding_replay: e('소개 다시 보기'),
  logout: e('로그아웃'),
  account_delete: e('탈퇴 완료'),
  install_open: e('설치 후 첫 실행(Android 설치 출처 source·medium·campaign, iOS는 값 없음)', ['source', 'medium', 'campaign']),
  first_link: e('설치 후 24시간 안 첫 카톡 링크(kind: invite/result)', ['kind']),
};

/** 모임 번호 — 서버 비밀값을 섞은 HMAC-SHA256 앞 12자. 원문 roomId는 남기지 않는다. */
export function hashRoomId(roomId, salt) {
  if (typeof roomId !== 'string' || roomId === '') return null;
  return createHmac('sha256', salt).update(roomId).digest('hex').slice(0, 12);
}

function validValue(value) {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 1000;
  return typeof value === 'string' && WORD.test(value);
}

function cleanParams(name, params) {
  const allowed = USAGE_EVENTS[name].params;
  const source = params ?? {};
  if (typeof source !== 'object' || Array.isArray(source)) return null;
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (!allowed.includes(key) || !validValue(value)) return null;
    out[key] = value;
  }
  return out;
}

/**
 * 앱이 보낸 묶음을 줄로 바꾼다. 공통 값(session·platform·build)이 틀리면 전부 버린다.
 * @returns {{ rows: object[], dropped: number }}
 */
export function sanitizeEvents(raw, { nowMs, salt }) {
  const empty = { rows: [], dropped: 0 };
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.events)) return empty;
  const { session, platform, build } = raw;
  if (typeof session !== 'string' || !SESSION.test(session)) return empty;
  if (platform !== 'ios' && platform !== 'android') return empty;
  if (!Number.isInteger(build) || build < 1 || build > 100000) return empty;

  const head = raw.events.slice(0, MAX_EVENTS_PER_CALL);
  let dropped = raw.events.length - head.length;
  const rows = [];
  for (const event of head) {
    const name = event?.name;
    if (typeof name !== 'string' || !Object.hasOwn(USAGE_EVENTS, name)) {
      dropped++;
      continue;
    }
    const params = cleanParams(name, event.params);
    if (params === null) {
      dropped++;
      continue;
    }
    const at = event.atMillis;
    // 기기 시계가 크게 틀리면 엉뚱한 날짜 탭에 들어간다 — 받은 시각으로 바꾼다.
    const atMillis = typeof at === 'number' && Number.isFinite(at) && Math.abs(at - nowMs) <= CLOCK_SKEW_MS ? at : nowMs;
    rows.push({
      date: kstDateKey(new Date(atMillis)),
      atMillis,
      event: name,
      room: hashRoomId(event.roomId, salt),
      session,
      platform,
      build,
      params,
    });
  }
  return { rows, dropped };
}

/** 앱이 다시 보내야 하는 일시적 실패. callable이 같은 코드의 HttpsError로 바꾼다. */
export class UsageEventsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'UsageEventsError';
    this.code = code;
  }
}

const SWITCH_CACHE_MS = 5 * 60 * 1000;
let switchCache = null; // { atMs, enabled }

/** 테스트용 — 스위치 캐시를 비운다(usage_log.js의 resetUsageLogCache와 같다). */
export function resetUsageEventsCache() {
  switchCache = null;
}

/**
 * `adminConfig/usageEvents.enabled === true`일 때만 저장한다(계산 로그 스위치 `usageLog`와 별개 —
 * 계산 로그 방침이 먼저 게시돼 그쪽이 먼저 켜져도 버튼 기록은 꺼진 채로 남는다).
 * 5분 캐시, 읽기 실패는 꺼짐이며 캐시하지 않는다.
 */
export async function isUsageEventsEnabled(db, { nowMs = Date.now() } = {}) {
  if (switchCache && nowMs - switchCache.atMs < SWITCH_CACHE_MS) return switchCache.enabled;
  try {
    const snapshot = await db.collection('adminConfig').doc('usageEvents').get();
    const enabled = snapshot.exists && snapshot.data()?.enabled === true;
    switchCache = { atMs: nowMs, enabled };
    return enabled;
  } catch (error) {
    console.error('[usageEvents] 스위치를 읽지 못했습니다(꺼짐으로 봄).', error);
    return false;
  }
}

/**
 * 받은 묶음을 정리해 저장한다. 앱은 결과를 기다리지 않으므로 거절도 오류 없이 `{ accepted: 0 }`이다.
 *
 * 🔴 정리(순수 함수)를 스위치 읽기보다 먼저 한다 — 빈·잘못된 묶음은 Firestore에 닿지 않고 끝난다.
 * @param deps `{ salt, nowMs, enabled(), isUnlimited(uid), charge({ principal, dateKey, cost }), write(rows) }`
 */
export async function logUsageEventsCore({ data, principal, uid }, deps) {
  const none = { accepted: 0 };
  const nowMs = deps.nowMs ?? Date.now();
  if (!deps.salt) {
    if (Array.isArray(data?.events) && data.events.length > 0) {
      console.error('[usageEvents] USAGE_HASH_SALT가 비어 있어 저장하지 않습니다.');
    }
    return none;
  }
  const { rows, dropped } = sanitizeEvents(data, { nowMs, salt: deps.salt });
  // 앱과 서버의 목록이 어긋나면 조용히 비지 않게 남긴다(건수만 — 값은 남기지 않는다).
  if (dropped > 0) console.warn(`[usageEvents] 형식이 맞지 않아 ${dropped}건을 버렸습니다(받은 ${rows.length}건).`);
  if (rows.length === 0) {
    if (Array.isArray(data?.events) && data.events.length > 0 && dropped === 0) {
      console.warn('[usageEvents] 공통 값(session·platform·build)이 맞지 않아 묶음을 버렸습니다.');
    }
    return none;
  }
  if (!(await deps.enabled())) return none;
  if (uid && (await deps.isUnlimited(uid))) return none; // 개발자 시험 사용은 통계에 섞지 않는다
  const charged = { principal, dateKey: kstDateKey(new Date(nowMs)), cost: rows.length };
  try {
    await deps.charge(charged);
  } catch (error) {
    if (error?.name === 'RateLimitError') {
      console.warn(`[usageEvents] 하루 한도로 ${rows.length}건을 버렸습니다: ${error.message}`);
      return none;
    }
    console.error('[usageEvents] 차감 실패 — 앱이 다시 보낸다.', error);
    throw new UsageEventsError('unavailable', '잠시 후 다시 보내 주세요.');
  }
  try {
    await deps.write(rows);
  } catch (error) {
    // 아무것도 저장되지 않았다 — 차감을 되돌리고 오류로 답해 앱이 그 묶음을 다시 보내게 한다.
    console.error(`[usageEvents] 저장 실패(${rows.length}건) — 차감을 되돌리고 앱이 다시 보낸다.`, error);
    try {
      await deps.refund?.(charged);
    } catch (refundError) {
      console.error('[usageEvents] 차감 되돌리기 실패', refundError);
    }
    throw new UsageEventsError('unavailable', '잠시 후 다시 보내 주세요.');
  }
  return { accepted: rows.length };
}
