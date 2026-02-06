import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);

const MYT = 'Asia/Kuala_Lumpur';

/** Get current time in MYT */
export function nowMYT(): dayjs.Dayjs {
  return dayjs().tz(MYT);
}

/** Format a dayjs instance for log output: "2026-02-06 21:00:01.234 MYT" */
export function formatLogTimestamp(d?: dayjs.Dayjs): string {
  const t = d ?? nowMYT();
  return t.format('YYYY-MM-DD HH:mm:ss.SSS') + ' MYT';
}

/** Format for filenames: "2026-02-06_210001" */
export function formatFileTimestamp(d?: dayjs.Dayjs): string {
  const t = d ?? nowMYT();
  return t.format('YYYY-MM-DD_HHmmss');
}

/** Format date for booking URL param: "YYYY-MM-DD" */
export function formatDateParam(d: dayjs.Dayjs): string {
  return d.format('YYYY-MM-DD');
}

/** Check if a day name matches (e.g., "Friday") */
export function isDayOfWeek(d: dayjs.Dayjs, dayName: string): boolean {
  return d.format('dddd') === dayName;
}

/** Check if today is a skip day */
export function isTodaySkipDay(skipDays: string[]): boolean {
  const today = nowMYT();
  return skipDays.some((day) => isDayOfWeek(today, day));
}

/** Parse "HH:mm" time string and return a MYT dayjs for today at that time */
export function todayAtMYT(timeStr: string): dayjs.Dayjs {
  const [hours, minutes] = timeStr.split(':').map(Number);
  return nowMYT().hour(hours).minute(minutes).second(0).millisecond(0);
}

/** Milliseconds until a target MYT time today */
export function msUntil(target: dayjs.Dayjs): number {
  return target.diff(nowMYT());
}

/** Get elapsed time since a start point, formatted as "Xm Ys" */
export function elapsedSince(startMs: number): string {
  const elapsed = Date.now() - startMs;
  const seconds = Math.floor(elapsed / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return `${minutes}m ${remaining}s`;
}

export { dayjs, MYT };
