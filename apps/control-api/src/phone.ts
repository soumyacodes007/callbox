import { AppError } from "./errors.ts";

const E164 = /^\+[1-9]\d{6,14}$/;

export function normalizeNumber(raw: string): string {
  const compact = raw.trim().replace(/[\s\-().]/g, "");
  if (compact.startsWith("00")) return `+${compact.slice(2)}`;
  if (/^0[6-9]\d{9}$/.test(compact)) return `+91${compact.slice(1)}`;
  if (/^[6-9]\d{9}$/.test(compact)) return `+91${compact}`;
  if (/^91[6-9]\d{9}$/.test(compact)) return `+${compact}`;
  return compact;
}

export function parseE164(raw: string): string {
  const value = normalizeNumber(raw);
  if (!E164.test(value)) {
    throw new AppError(400, "invalid_number", "Phone number must be in E.164 format, for example +919876543210", {
      reason: "not_e164",
    });
  }
  return value;
}

export type DialPolicy = { allowedPrefixes: string[]; blockedPrefixes: string[] };

export function assertDialable(raw: string, policy: DialPolicy): string {
  const value = parseE164(raw);
  const blocked = policy.blockedPrefixes.find((prefix) => value.startsWith(prefix));
  if (blocked) {
    throw new AppError(403, "destination_blocked", `Calls to numbers starting ${blocked} are blocked`, {
      prefix: blocked,
    });
  }
  if (!policy.allowedPrefixes.some((prefix) => value.startsWith(prefix))) {
    throw new AppError(403, "destination_not_allowed", "Destination country is not on the dialing allowlist", {
      allowedPrefixes: policy.allowedPrefixes,
    });
  }
  return value;
}

export function sameNumber(a: string, b: string): boolean {
  const digits = (value: string) => normalizeNumber(value).replace(/\D/g, "");
  return digits(a) === digits(b);
}
