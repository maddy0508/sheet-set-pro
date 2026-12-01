/**
 * The two job facts an operator states rather than measures: the roof colour the customer chose,
 * and the date the material is wanted on site.
 *
 * Both are optional, and "not recorded" is a real state — a colour is never assumed, because
 * ordering the wrong one is an expensive way to learn that. The date is kept as a plain
 * `YYYY-MM-DD` string with no time and no zone: it is a calendar date, not an instant, and
 * running it through a `Date` in a browser west of UTC is how a job ends up showing the day
 * before. Nothing here constructs a `Date` from the stored value.
 */

export const COLOUR_MAX_LENGTH = 60;

export type JobDateState = 'overdue' | 'due-soon' | 'scheduled';

export function normaliseColour(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const collapsed = raw.replace(/[\s\u00a0]+/g, ' ').trim();
  return collapsed === '' ? null : collapsed;
}

/** The message to show against the field, or null when the value is acceptable. */
export function colourIssue(raw: string | null | undefined): string | null {
  const value = normaliseColour(raw);
  if (value === null) return null;
  if (value.length > COLOUR_MAX_LENGTH) return `Keep the colour to ${COLOUR_MAX_LENGTH} characters.`;
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'The colour contains characters that cannot be stored.';
  return null;
}

export function isIsoDate(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map((part) => Number(part));
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

/** An empty string means "not recorded"; anything else must be a real calendar date. */
export function normaliseRequiredBy(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

export function requiredByIssue(raw: string | null | undefined): string | null {
  const value = normaliseRequiredBy(raw);
  if (value === null) return null;
  if (!isIsoDate(value)) return 'Use a real date, written as YYYY-MM-DD.';
  return null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-11-28` as `28 Nov 2026`, with no timezone arithmetic anywhere. */
export function formatJobDate(value: string | null): string {
  if (!value || !isIsoDate(value)) return '—';
  const [year, month, day] = value.split('-');
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}`;
}

/** Whole days from `today` to `value`; negative when the date has passed. Both are calendar dates. */
export function daysUntil(value: string, today: string): number {
  if (!isIsoDate(value) || !isIsoDate(today)) throw new Error('daysUntil needs two calendar dates');
  const toUtc = (date: string) => {
    const [year, month, day] = date.split('-').map((part) => Number(part));
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((toUtc(value) - toUtc(today)) / 86_400_000);
}

export function requiredByState(value: string | null, today: string): JobDateState | null {
  if (!value || !isIsoDate(value) || !isIsoDate(today)) return null;
  const days = daysUntil(value, today);
  if (days < 0) return 'overdue';
  if (days <= 7) return 'due-soon';
  return 'scheduled';
}

/** Today as a calendar date in the operator's own timezone, which is what "today" means here. */
export function todayIso(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
