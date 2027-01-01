import { dirname, join } from "node:path";
import { z } from "zod";
import { clock, isTimeZone } from "./forwarding.ts";
import { parseE164 } from "./phone.ts";
import { persistedSecret } from "./secrets.ts";

const list = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((value) =>
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    );

const blank = <T extends z.ZodType>(schema: T) => z.preprocess((value) => (value === "" ? undefined : value), schema);
const optionalStr = blank(z.string().min(1).optional());
const optionalUrl = blank(z.url().optional());
const optionalSecret = blank(z.string().min(32).optional());
const limit = (fallback: number) => blank(z.coerce.number().int().min(1).default(fallback));
const daily = blank(z.coerce.number().min(0).default(0));
const flag = (fallback: boolean) =>
  blank(
    z
      .enum(["true", "false", "1", "0"])
      .optional()
      .transform((value) => (value === undefined ? fallback : value === "true" || value === "1")),
  );
const numbers = list("").transform((items, ctx) => {
  try {
    return [...new Set(items.map(parseE164))];
  } catch (error) {
    ctx.addIssue({ code: "custom", message: (error as Error).message });
    return z.NEVER;
  }
});
const callingHours = blank(
  z
    .string()
    .transform((value) => {
      const [start, end] = value.split("-").map((part) => part.trim());
      return { start, end };
    })
    .pipe(z.object({ start: clock, end: clock }))
    .optional(),
);

const schema = z
  .object({
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().positive().default(8080),
    TELEPHONY_MODE: blank(z.enum(["stream", "vobiz-ws", "livekit"]).optional()),
    CARRIER: blank(z.enum(["vobiz", "twilio"]).default("vobiz")),
    PUBLIC_URL: optionalUrl,
    PUBLIC_DOMAIN: optionalStr,
    DATABASE_URL: optionalStr,
    PGLITE_DATA_DIR: blank(z.string().min(1).default("./data/pglite")),
    DEFAULT_TENANT: z.string().min(1).default("default"),
    AGENT_NAME: z.string().min(1).default("agentphone-worker"),
    OWNER_NAME: blank(z.string().min(1).default("the owner")),
    ASSISTANT_NAME: optionalStr,
    OWNER_NUMBERS: numbers,
    PHONE_NUMBERS: numbers,
    LIVEKIT_URL: optionalStr,
    LIVEKIT_API_KEY: optionalStr,
    LIVEKIT_API_SECRET: optionalStr,
    LIVEKIT_PUBLIC_URL: optionalUrl,
    RECORDING_MODE: blank(z.enum(["carrier", "egress", "local"]).default("carrier")),
    RECORDINGS_DIR: optionalStr,
    RECORDING_NOTICE: optionalStr,
    VOBIZ_AUTH_ID: optionalStr,
    VOBIZ_AUTH_TOKEN: optionalStr,
    VOBIZ_API_URL: blank(z.url().default("https://api.vobiz.ai")),
    VOBIZ_SIP_DOMAIN: blank(
      z
        .string()
        .min(1)
        .transform((value) => value.trim().replace(/^sip:/i, "").replace(/[:;/?#].*$/, ""))
        .optional(),
    ),
    VOBIZ_SIP_USERNAME: optionalStr,
    VOBIZ_SIP_PASSWORD: optionalStr,
    VOBIZ_DEFAULT_NUMBER: optionalStr,
    VOBIZ_EXTRA_NUMBERS: list(""),
    VOBIZ_SIGNALING_CIDRS: list(""),
    TWILIO_ACCOUNT_SID: optionalStr,
    TWILIO_AUTH_TOKEN: optionalStr,
    REQUIRE_CARRIER_SIGNATURE: blank(z.enum(["true", "false"]).optional()),
    VOICE_PROVIDER: blank(z.enum(["gemini", "openai"]).default("gemini")),
    GOOGLE_API_KEY: optionalStr,
    OPENAI_API_KEY: optionalStr,
    VOICE_LIVE_MODEL: optionalStr,
    VOICE_NAME: optionalStr,
    SUMMARY_MODEL: optionalStr,
    AGENTPHONE_WORKER_SECRET: optionalSecret,
    AGENTPHONE_WEBHOOK_SECRET: optionalSecret,
    BACKEND_URL: optionalUrl,
    ALLOW_LOCAL_MCP: flag(false),
    ASK_OWNER: flag(true),
    CALLING_HOURS: callingHours,
    TIMEZONE: blank(z.string().refine(isTimeZone, "Use an IANA time zone, for example Asia/Kolkata").default("Asia/Kolkata")),
    DIAL_ALLOWED_PREFIXES: list("+91"),
    DIAL_BLOCKED_PREFIXES: list("+91190,+91900,+911860"),
    MAX_CALL_DURATION_SEC: blank(z.coerce.number().int().min(30).max(3600).default(600)),
    MAX_CONCURRENT_CALLS: limit(5),
    MAX_OUTBOUND_CALLS_PER_HOUR: limit(20),
    MAX_CALL_MINUTES_PER_DAY: daily,
    MAX_SPEND_INR_PER_DAY: daily,
    MAX_SMS_PER_HOUR: limit(20),
    TRANSFER_METHOD: blank(z.enum(["refer", "bridge"]).default("refer")),
  })
  .transform((value, ctx) => {
    const mode: "stream" | "livekit" =
      value.TELEPHONY_MODE === "vobiz-ws" ? "stream" : (value.TELEPHONY_MODE ?? (value.LIVEKIT_URL ? "livekit" : "stream"));
    const problem = (path: string, message: string) => ctx.addIssue({ code: "custom", message, path: [path] });
    const requireAll = (fields: Array<keyof typeof value>, when: string) => {
      for (const field of fields) if (!value[field]) problem(field, `${field} is required ${when}`);
    };
    if (value.CARRIER === "vobiz") requireAll(["VOBIZ_AUTH_ID", "VOBIZ_AUTH_TOKEN"], "with CARRIER=vobiz");
    if (value.CARRIER === "twilio") requireAll(["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"], "with CARRIER=twilio");
    if (value.BACKEND_URL) requireAll(["AGENTPHONE_WEBHOOK_SECRET"], "when BACKEND_URL is set");
    if (mode === "livekit") {
      requireAll(
        [
          "PUBLIC_DOMAIN",
          "DATABASE_URL",
          "LIVEKIT_URL",
          "LIVEKIT_API_KEY",
          "LIVEKIT_API_SECRET",
          "VOBIZ_SIP_DOMAIN",
          "VOBIZ_SIP_USERNAME",
          "VOBIZ_SIP_PASSWORD",
          "AGENTPHONE_WORKER_SECRET",
        ],
        "with TELEPHONY_MODE=livekit",
      );
      if (value.CARRIER !== "vobiz") problem("CARRIER", "TELEPHONY_MODE=livekit supports CARRIER=vobiz only");
      if (value.VOICE_PROVIDER !== "gemini") problem("VOICE_PROVIDER", "TELEPHONY_MODE=livekit supports VOICE_PROVIDER=gemini only");
      if (value.RECORDING_MODE === "local") problem("RECORDING_MODE", "RECORDING_MODE=local needs TELEPHONY_MODE=stream; use egress with LiveKit");
    } else {
      requireAll([value.VOICE_PROVIDER === "openai" ? "OPENAI_API_KEY" : "GOOGLE_API_KEY"], `with VOICE_PROVIDER=${value.VOICE_PROVIDER}`);
      if (!value.PUBLIC_URL && !value.PUBLIC_DOMAIN) {
        problem("PUBLIC_URL", "PUBLIC_URL (your HTTPS domain or tunnel) is required with TELEPHONY_MODE=stream");
      }
      if (value.RECORDING_MODE === "egress") problem("RECORDING_MODE", "RECORDING_MODE=egress needs TELEPHONY_MODE=livekit; use local or carrier");
    }

    let phoneNumbers = value.PHONE_NUMBERS;
    if (!phoneNumbers.length) {
      try {
        const named = [value.VOBIZ_DEFAULT_NUMBER, ...value.VOBIZ_EXTRA_NUMBERS].filter((item): item is string => Boolean(item));
        phoneNumbers = [...new Set(named.map(parseE164))];
      } catch (error) {
        problem("VOBIZ_DEFAULT_NUMBER", (error as Error).message);
      }
      if (!phoneNumbers.length) problem("PHONE_NUMBERS", "PHONE_NUMBERS needs at least one number you own, in E.164 form");
    }
    if (ctx.issues.length) return z.NEVER;

    const gemini = value.VOICE_PROVIDER === "gemini";
    const publicUrl = value.PUBLIC_URL ?? (value.PUBLIC_DOMAIN ? `https://${value.PUBLIC_DOMAIN}` : "");
    return {
      ...value,
      TELEPHONY_MODE: mode,
      PHONE_NUMBERS: phoneNumbers,
      PUBLIC_URL: publicUrl,
      PUBLIC_DOMAIN: value.PUBLIC_DOMAIN ?? (publicUrl ? new URL(publicUrl).host : ""),
      VOBIZ_SIP_DOMAIN: value.VOBIZ_SIP_DOMAIN ?? "",
      ASSISTANT_NAME: value.ASSISTANT_NAME ?? `${value.OWNER_NAME}'s assistant`,
      RECORDINGS_DIR: value.RECORDINGS_DIR ?? (mode === "livekit" ? "/recordings" : join(dirname(value.PGLITE_DATA_DIR), "recordings")),
      REQUIRE_CARRIER_SIGNATURE: value.REQUIRE_CARRIER_SIGNATURE ? value.REQUIRE_CARRIER_SIGNATURE === "true" : value.CARRIER === "twilio",
      VOICE_LIVE_MODEL: value.VOICE_LIVE_MODEL ?? (gemini ? "gemini-4-live" : "gpt-realtime-2.1"),
      VOICE_NAME: value.VOICE_NAME ?? (gemini ? "Aoede" : "marin"),
      SUMMARY_MODEL: value.SUMMARY_MODEL ?? (gemini ? "gemini-2.5-flash" : "gpt-4.1-mini"),
      AGENTPHONE_WORKER_SECRET: value.AGENTPHONE_WORKER_SECRET ?? persistedSecret(join(dirname(value.PGLITE_DATA_DIR), "worker-secret")),
    };
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid AgentPhone configuration: ${problems.join("; ")}`);
  }
  return parsed.data;
}
