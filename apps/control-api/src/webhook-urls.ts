import { signUrl } from "./secrets.ts";

export function createWebhookUrls(publicUrl: string, secret: string) {
  const baseUrl = publicUrl.replace(/\/+$/, "");
  const signed = (path: string, purpose: string, value: string, query: Record<string, string>) =>
    `${baseUrl}${path}?${new URLSearchParams({ ...query, sig: signUrl(secret, purpose, value) })}`;
  return {
    baseUrl,
    inboundUrl: () => signed("/carrier/inbound", "inbound", "webhook", {}),
    inboundHangupUrl: () => signed("/carrier/hangup", "hangup", "inbound", { callId: "inbound" }),
    answerUrl: (callId: string) => signed("/carrier/answer", "answer", callId, { callId }),
    hangupUrl: (callId: string) => signed("/carrier/hangup", "hangup", callId, { callId }),
    transferUrl: (callId: string, target: string) => signed("/carrier/transfer", "transfer", `${callId}:${target}`, { callId, to: target }),
  };
}
