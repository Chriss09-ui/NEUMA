import type { Timing } from "../contracts/schedules.mjs";
import { InputError } from "../requirements/core.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";

const day = 86400000;
function calendar(zone: string) {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch { throw new InputError("请选择有效的时区。"); }
}

export function timing(value: unknown): Timing {
  const { date, time, zone, frequency } = objectFields(value);
  if (typeof date !== "string" || !/^20\d\d-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date))
    || new Date(date).toISOString().slice(0, 10) !== date || typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    || typeof zone !== "string" || !zone || zone.length > 80
    || frequency !== "once" && frequency !== "daily" && frequency !== "weekdays" && frequency !== "weekly")
    throw new InputError("请检查开始日期、时间和重复方式。");
  calendar(zone);
  return { date, time, zone, frequency };
}

// Represent wall-clock fields on a UTC calendar, independent of the server's own timezone.
function wall(calendar: Intl.DateTimeFormat, instant: number) {
  const p = Object.fromEntries(calendar.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!);
}

export function nextOccurrence(rule: Timing, after: number): number | null {
  const format = calendar(rule.zone);
  const first = Date.parse(rule.date + "T" + rule.time + ":00Z");
  const start = Math.max(0, Math.floor(wall(format, after) / day) - Math.floor(first / day));
  for (let i = start; i <= start + 15; i++) {
    if (rule.frequency === "once" && i !== 0) return null;
    if (rule.frequency === "weekly" && i % 7 !== 0) continue;
    const desired = first + i * day;
    if (rule.frequency === "weekdays" && [0, 6].includes(new Date(desired).getUTCDay())) continue;
    // The earlier offset wins on a repeated clock hour. Skip nonexistent local times.
    for (const sample of [desired - day, desired + day]) {
      const instant = desired - (wall(format, sample) - sample);
      if (wall(format, instant) !== desired) continue;
      if (instant > after) return instant;
      break;
    }
  }
  return null;
}
