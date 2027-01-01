import type { Config } from "../config.ts";
import { twilioStream } from "./twilio-stream.ts";
import { createTwilio } from "./twilio.ts";
import type { Carrier, StreamProtocol } from "./types.ts";
import { vobizStream } from "./vobiz-stream.ts";
import { createVobiz } from "./vobiz.ts";

export function createCarrier(config: Config): { carrier: Carrier; protocol: StreamProtocol; authToken: string } {
  if (config.CARRIER === "twilio") {
    const authToken = config.TWILIO_AUTH_TOKEN!;
    return { carrier: createTwilio({ accountSid: config.TWILIO_ACCOUNT_SID!, authToken }), protocol: twilioStream, authToken };
  }
  const authToken = config.VOBIZ_AUTH_TOKEN!;
  return {
    carrier: createVobiz({ baseUrl: config.VOBIZ_API_URL, authId: config.VOBIZ_AUTH_ID!, authToken }),
    protocol: vobizStream,
    authToken,
  };
}
