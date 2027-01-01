import { z } from "zod";
import { sameNumber } from "./phone.ts";

export const RULE_KINDS = ["blocklist", "vip_bypass", "always_forward", "schedule_window", "ai_screen"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
export type TransferMode = "cold" | "warm";

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM");

export const scheduleSchema = z.object({
  timezone: z.string().refine(isTimeZone, "Use an IANA time zone, for example Asia/Kolkata").default("Asia/Kolkata"),
  days: z.array(z.number().int().min(1).max(7)).min(1).default([1, 2, 3, 4, 5, 6, 7]),
  start: clock,
  end: clock,
  emergencyKeywords: z.array(z.string().min(2)).default(["emergency", "urgent", "hospital", "accident"]),
});

export type Schedule = z.infer<typeof scheduleSchema>;

export type Rule = {
  id: string;
  kind: RuleKind;
  priority: number;
  enabled: boolean;
  matchNumbers: string[];
  targetNumber: string | null;
  transferMode: TransferMode;
  schedule: Schedule | null;
  screeningPrompt: string | null;
};

export type Decision =
  | { action: "reject"; ruleId: string }
  | { action: "transfer"; ruleId: string; target: string; mode: TransferMode }
  | {
      action: "screen";
      ruleId: string | null;
      offerTransfer: { target: string; mode: TransferMode } | null;
      takeMessageOnly: boolean;
      emergency: { keywords: string[]; target: string; mode: TransferMode } | null;
      screeningPrompt: string | null;
    };

const matches = (rule: Rule, caller: string) => rule.matchNumbers.some((number) => sameNumber(number, caller));
const appliesTo = (rule: Rule, caller: string) => rule.matchNumbers.length === 0 || matches(rule, caller);

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function localClock(now: Date, timezone: string): { day: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { day: WEEKDAY[get("weekday")] ?? 0, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

const toMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

export function withinSchedule(schedule: Schedule, now: Date): boolean {
  const { day, minutes } = localClock(now, schedule.timezone);
  const start = toMinutes(schedule.start);
  const end = toMinutes(schedule.end);
  if (start === end) return schedule.days.includes(day);
  if (start < end) return schedule.days.includes(day) && minutes >= start && minutes < end;
  if (minutes >= start) return schedule.days.includes(day);
  const previous = day === 1 ? 7 : day - 1;
  return minutes < end && schedule.days.includes(previous);
}

export function evaluate(rules: Rule[], caller: string, now: Date): Decision {
  const active = rules.filter((rule) => rule.enabled).sort((a, b) => a.priority - b.priority);
  for (const rule of active) {
    switch (rule.kind) {
      case "blocklist":
        if (matches(rule, caller)) return { action: "reject", ruleId: rule.id };
        break;
      case "vip_bypass":
        if (rule.targetNumber && matches(rule, caller)) {
          return { action: "transfer", ruleId: rule.id, target: rule.targetNumber, mode: rule.transferMode };
        }
        break;
      case "always_forward":
        if (rule.targetNumber && appliesTo(rule, caller)) {
          return { action: "transfer", ruleId: rule.id, target: rule.targetNumber, mode: rule.transferMode };
        }
        break;
      case "schedule_window": {
        if (!rule.schedule || !appliesTo(rule, caller)) break;
        const target = rule.targetNumber ? { target: rule.targetNumber, mode: rule.transferMode } : null;
        const open = withinSchedule(rule.schedule, now);
        return {
          action: "screen",
          ruleId: rule.id,
          offerTransfer: open ? target : null,
          takeMessageOnly: !open,
          emergency: !open && target ? { keywords: rule.schedule.emergencyKeywords, ...target } : null,
          screeningPrompt: rule.screeningPrompt,
        };
      }
      case "ai_screen":
        if (!appliesTo(rule, caller)) break;
        return {
          action: "screen",
          ruleId: rule.id,
          offerTransfer: rule.targetNumber ? { target: rule.targetNumber, mode: rule.transferMode } : null,
          takeMessageOnly: false,
          emergency: null,
          screeningPrompt: rule.screeningPrompt,
        };
    }
  }
  return {
    action: "screen",
    ruleId: null,
    offerTransfer: null,
    takeMessageOnly: true,
    emergency: null,
    screeningPrompt: null,
  };
}
