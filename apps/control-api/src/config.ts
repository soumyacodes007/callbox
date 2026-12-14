import { z } from "zod";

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

const schema = z
  .object({
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().positive().default(8080),
    PUBLIC_DOMAIN: z.string().min(1),
    DATABASE_URL: z.string().min(1),
    DEFAULT_TENANT: z.string().min(1).default("default"),
    AGENT_NAME: z.string().min(1).default("agentphone-worker"),
    LIVEKIT_URL: z.string().min(1),
    LIVEKIT_API_KEY: z.string().min(1),
    LIVEKIT_API_SECRET: z.string().min(1),
    LIVEKIT_PUBLIC_URL: z.string().url().optional(),
    RECORDING_MODE: z.enum(["carrier", "egress"]).default("carrier"),
    RECORDINGS_DIR: z.string().min(1).default("/recordings"),
    VOBIZ_AUTH_ID: z.string().min(1),
    VOBIZ_AUTH_TOKEN: z.string().min(1),
    VOBIZ_API_URL: z.string().url().default("https://api.vobiz.ai"),
    VOBIZ_SIP_DOMAIN: z.string().min(1),
    VOBIZ_SIP_USERNAME: z.string().min(1),
    VOBIZ_SIP_PASSWORD: z.string().min(1),
    VOBIZ_DEFAULT_NUMBER: z.string().min(1),
    VOBIZ_EXTRA_NUMBERS: list(""),
    VOBIZ_SIGNALING_CIDRS: list(""),
    AGENTPHONE_WORKER_SECRET: z.string().min(32),
    AGENTPHONE_WEBHOOK_SECRET: z.string().min(32).optional(),
    MATES_API_URL: z.string().url().optional(),
    DIAL_ALLOWED_PREFIXES: list("+91"),
    DIAL_BLOCKED_PREFIXES: list("+91190,+91900"),
    MAX_CALL_DURATION_SEC: z.coerce.number().int().min(30).max(3600).default(600),
    MAX_CONCURRENT_CALLS: z.coerce.number().int().min(1).default(5),
    MAX_OUTBOUND_CALLS_PER_HOUR: z.coerce.number().int().min(1).default(20),
    MAX_SMS_PER_HOUR: z.coerce.number().int().min(1).default(20),
    TRANSFER_METHOD: z.enum(["refer", "bridge"]).default("refer"),
  })
  .refine((value) => !value.MATES_API_URL || value.AGENTPHONE_WEBHOOK_SECRET, {
    message: "AGENTPHONE_WEBHOOK_SECRET is required when MATES_API_URL is set",
    path: ["AGENTPHONE_WEBHOOK_SECRET"],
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
