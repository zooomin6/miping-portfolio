/**
 * 대중교통 시간대: 요일 종류(weekday·saturday·holiday) × 시(0~23), KST, 운행일 기준.
 * 0~3시는 전날의 요일 종류(금요일 밤 00:30 = weekday 0시). 일요일·공휴일 = holiday.
 */

export const DAY_TYPES = ['weekday', 'saturday', 'holiday'];
export const SERVICE_DAY_CUTOFF_HOUR = 4;

const KST_OFFSET_MS = 9 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

// 관공서 공휴일(대체공휴일 포함). 분기 갱신 때 다음 해를 추가한다.
export const HOLIDAYS_KST = new Set([
  // 2026
  '2026-01-01', '2026-02-16', '2026-02-17', '2026-02-18', '2026-03-01', '2026-03-02',
  '2026-05-01', '2026-05-05', '2026-05-24', '2026-05-25', '2026-06-03', '2026-06-06', '2026-07-17',
  '2026-08-15', '2026-08-17', '2026-09-24', '2026-09-25', '2026-09-26', '2026-10-03', '2026-10-05',
  '2026-10-09', '2026-12-25',
  // 2027
  '2027-01-01', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-03-01',
  '2027-05-01', '2027-05-03', '2027-05-05', '2027-05-13', '2027-06-06', '2027-07-17', '2027-07-19',
  '2027-08-15', '2027-08-16', '2027-09-14',
  '2027-09-15', '2027-09-16', '2027-10-03', '2027-10-04', '2027-10-09', '2027-10-11',
  '2027-12-25', '2027-12-27',
]);

/** 'YYYY-MM-DD' | 'YYYYMMDD' → 'YYYY-MM-DD' */
function normalizeYmd(ymd) {
  const s = String(ymd).replaceAll('-', '');
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/** 달력 날짜 그대로의 요일 종류. */
export function dayTypeOfDate(ymd) {
  const d = normalizeYmd(ymd);
  const dow = new Date(`${d}T00:00:00Z`).getUTCDay(); // 달력 날짜의 요일(UTC로 읽어도 같다)
  if (dow === 0 || HOLIDAYS_KST.has(d)) return 'holiday';
  return dow === 6 ? 'saturday' : 'weekday';
}

/** 날짜·시가 따로 오는 자료용: hour < 4면 전날 날짜의 요일 종류. */
export function serviceDayTypeOf(ymd, hour) {
  const d = normalizeYmd(ymd);
  if (hour >= SERVICE_DAY_CUTOFF_HOUR) return dayTypeOfDate(d);
  const prev = new Date(Date.parse(`${d}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  return dayTypeOfDate(prev);
}

/** epochMs → { dayType, hour } (KST, 운행일 기준). */
export function slotOf(epochMs) {
  const iso = new Date(epochMs + KST_OFFSET_MS).toISOString(); // KST를 UTC 필드로 읽음
  const hour = Number(iso.slice(11, 13));
  return { dayType: serviceDayTypeOf(iso.slice(0, 10), hour), hour };
}

/** 운행일 0시부터 초. 0~3시는 86400 이상(`nextDepartures`의 afterSec). */
export function serviceDaySec(epochMs) {
  const t = new Date(epochMs + KST_OFFSET_MS);
  const sec = t.getUTCHours() * 3600 + t.getUTCMinutes() * 60 + t.getUTCSeconds();
  return t.getUTCHours() < SERVICE_DAY_CUTOFF_HOUR ? sec + 86400 : sec;
}

export function slotKey({ dayType, hour }) {
  return `${dayType}:${hour}`;
}
