/**
 * The whole site runs on Bangladesh time (Asia/Dhaka, UTC+6, no DST).
 *
 * Servers (Vercel) run in UTC and visitors' browsers run in whatever zone they
 * are in, so NEVER rely on the runtime's local time for anything the shop owner
 * or a customer reads or that decides "which day" something belongs to. Use
 * these helpers, or pass `timeZone: DHAKA_TZ` to Intl / toLocale*String.
 *
 * This file has no server-only imports, so client components can use it too.
 */

export const DHAKA_TZ = "Asia/Dhaka"
export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000 // UTC+6

const pad = (n: number) => String(n).padStart(2, "0")

/** Dhaka wall-clock parts for an instant. */
export function dhakaParts(d: Date = new Date()) {
  const s = new Date(d.getTime() + DHAKA_OFFSET_MS)
  return {
    year: s.getUTCFullYear(),
    month: s.getUTCMonth() + 1, // 1-12
    day: s.getUTCDate(),
    hour: s.getUTCHours(),
    minute: s.getUTCMinutes(),
    second: s.getUTCSeconds(),
    weekday: s.getUTCDay(), // 0 = Sunday
  }
}

/** UTC instant of 00:00 Dhaka for the Dhaka calendar day containing `d`. */
export function dhakaStartOfDay(d: Date = new Date()): Date {
  const p = dhakaParts(d)
  return new Date(Date.UTC(p.year, p.month - 1, p.day) - DHAKA_OFFSET_MS)
}

/** UTC instant of the first moment of the Dhaka calendar month containing `d`. */
export function dhakaStartOfMonth(d: Date = new Date()): Date {
  const p = dhakaParts(d)
  return new Date(Date.UTC(p.year, p.month - 1, 1) - DHAKA_OFFSET_MS)
}

/** "YYYY-MM-DD" of the Dhaka calendar day containing `d`. */
export function dhakaDateKey(d: Date = new Date()): string {
  const p = dhakaParts(d)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`
}

/** Calendar year in Dhaka (use for order/PO numbers instead of getFullYear()). */
export function dhakaYear(d: Date = new Date()): number {
  return dhakaParts(d).year
}

/** Hour of day (0-23) in Dhaka. */
export function dhakaHour(d: Date = new Date()): number {
  return dhakaParts(d).hour
}

/** Value for <input type="datetime-local"> showing the Dhaka wall-clock time of an instant. */
export function toDhakaDateTimeLocal(d: Date | string | number): string {
  const p = dhakaParts(new Date(d))
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`
}

/**
 * Parses what a <input type="datetime-local"> ("YYYY-MM-DDTHH:mm") or a date
 * input ("YYYY-MM-DD") holds as a Dhaka wall-clock time and returns the real
 * instant. `new Date("2026-12-02T10:00")` would use the runtime's zone (UTC on
 * the server), which is 6 hours off for a shop owner typing Dhaka time.
 */
export function fromDhakaLocal(value: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(value.trim())
  if (!m) return new Date(value)
  const [, y, mo, d, h = "0", mi = "0", s = "0"] = m
  return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - DHAKA_OFFSET_MS)
}

/** End of the Dhaka calendar day for a "YYYY-MM-DD" (23:59:59.999 Dhaka). */
export function endOfDhakaDay(dateKey: string): Date {
  return new Date(fromDhakaLocal(dateKey).getTime() + 24 * 60 * 60 * 1000 - 1)
}

/** "YYYYMMDDHHmmss" in Dhaka time (Nagad and similar gateways expect Bangladesh time). */
export function dhakaStamp(d: Date = new Date()): string {
  const p = dhakaParts(d)
  return `${p.year}${pad(p.month)}${pad(p.day)}${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`
}

// ---- display helpers (consistent format everywhere) ----

type DateInput = Date | string | number | null | undefined
const asDate = (d: DateInput) => (d == null ? null : new Date(d))

/** e.g. "2 Dec 2026" */
export function formatDate(d: DateInput, opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" }): string {
  const date = asDate(d)
  if (!date || Number.isNaN(date.getTime())) return ""
  return date.toLocaleDateString("en-GB", { ...opts, timeZone: DHAKA_TZ })
}

/** e.g. "10:35 PM" */
export function formatTime(d: DateInput, opts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: true }): string {
  const date = asDate(d)
  if (!date || Number.isNaN(date.getTime())) return ""
  return date.toLocaleTimeString("en-US", { ...opts, timeZone: DHAKA_TZ })
}

/** e.g. "2 Dec 2026, 10:35 PM" */
export function formatDateTime(d: DateInput): string {
  const date = asDate(d)
  if (!date || Number.isNaN(date.getTime())) return ""
  return `${formatDate(date)}, ${formatTime(date)}`
}

/**
 * Parses a date sent by an admin or customer form. A value with an explicit zone
 * ("...Z" or "+06:00") is taken as-is; a bare "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm"
 * is Dhaka time. With `endOfDay`, a date-only value means the END of that Dhaka
 * day (right for "expires on" / "valid until" dates).
 */
export function parseDateInput(v: string | Date, opts: { endOfDay?: boolean } = {}): Date {
  if (v instanceof Date) return v
  if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(v) && v.includes("T")) return new Date(v)
  if (opts.endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return endOfDhakaDay(v.trim())
  return fromDhakaLocal(v)
}
