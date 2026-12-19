/**
 * SkoolSys 2.0 — Date Utilities for Sri Lankan Civil Calendar (Frontend)
 * Pinned strictly to Asia/Colombo (UTC+05:30) to eliminate UTC midnight boundary shifts.
 */

export function getColomboCivilDate(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);

  const y = parts.find((p) => p.type === 'year')!.value;
  const m = parts.find((p) => p.type === 'month')!.value;
  const d = parts.find((p) => p.type === 'day')!.value;

  return `${y}-${m}-${d}`;
}

export function isValidCivilDate(dateStr: string): boolean {
  if (typeof dateStr !== 'string') return false;

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return false;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (year < 1900 || year > 2100) return false;
  if (month < 1 || month > 12) return false;

  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  const maxDays = daysInMonth[month - 1];
  return day >= 1 && day <= maxDays;
}

export interface NextPeriodCountdown {
  label: string;
  remainingSeconds: number;
  isUrgent: boolean;
}

export function getColomboSecondsOfDay(date: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(date);

  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  const s = Number(parts.find((p) => p.type === 'second')?.value ?? 0);
  return h * 3600 + m * 60 + s;
}

export function toSecondsOfDay(hhmm?: string | null): number {
  if (!hhmm || !hhmm.includes(':')) return -1;
  const [h, m] = hhmm.split(':').map((n) => parseInt(n, 10));
  if (isNaN(h) || isNaN(m)) return -1;
  return h * 3600 + m * 60;
}

export function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function getNextPeriodCountdown(
  context: any,
  nowColomboSec: number
): NextPeriodCountdown | null {
  if (
    !context?.configured ||
    context?.state === 'weekend' ||
    context?.state === 'after_school' ||
    context?.state === 'holiday' ||
    context?.state === 'exam_day'
  ) {
    return null;
  }

  const scheduledSlots = [...(context?.availablePeriods || [])]
    .filter((p: any) => p.startTime && p.endTime)
    .sort((a: any, b: any) => toSecondsOfDay(a.startTime) - toSecondsOfDay(b.startTime));

  if (scheduledSlots.length === 0) return null;

  const upcomingSlot = scheduledSlots.find(
    (p: any) => toSecondsOfDay(p.startTime) > nowColomboSec
  );

  if (upcomingSlot) {
    const remaining = toSecondsOfDay(upcomingSlot.startTime) - nowColomboSec;
    const shortName = upcomingSlot.periodType === 'interval' ? 'Interval' : upcomingSlot.name;
    return {
      label: `Next: ${shortName}`,
      remainingSeconds: remaining,
      isUrgent: remaining <= 300
    };
  }

  const lastSlot = scheduledSlots[scheduledSlots.length - 1];
  const lastEnd = toSecondsOfDay(lastSlot.endTime);
  if (lastEnd > nowColomboSec) {
    const remaining = lastEnd - nowColomboSec;
    return {
      label: 'School Ends',
      remainingSeconds: remaining,
      isUrgent: remaining <= 300
    };
  }

  return null;
}
