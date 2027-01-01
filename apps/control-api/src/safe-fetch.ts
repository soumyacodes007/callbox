import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { AppError, badRequest } from "./errors.ts";

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

const blockedV4 = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  blockedV4.addSubnet(network, bits, "ipv4");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [network, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  blockedV6.addSubnet(network, bits, "ipv6");
}
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
  return false;
}

const isLoopback = (address: string) => {
  const family = isIP(address);
  return family !== 0 && loopback.check(address, family === 4 ? "ipv4" : "ipv6");
};

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();

export function parseOutboundUrl(raw: string | URL, options: { allowLoopback?: boolean; what?: string } = {}): URL {
  const what = options.what ?? "URL";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest(`${what} must be a valid https URL`);
  }
  const host = hostOf(url);
  const local = options.allowLoopback === true && (host === "localhost" || isLoopback(host));
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw badRequest(`${what} must use https`);
  if (url.username || url.password) throw badRequest(`${what} must not contain a username or password`);
  if (!local && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || (isIP(host) && !isPublicAddress(host)))) {
    throw badRequest(`${what} must point to a public address`);
  }
  return url;
}

const pinnedLookup = (allowLoopback: boolean): LookupFunction => (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, found) => {
    const addresses = (found ?? []) as LookupAddress[];
    const refused = addresses.find(({ address }) => !isPublicAddress(address) && !(allowLoopback && isLoopback(address)));
    if (error || refused || !addresses[0]) {
      const failure = error ?? new AppError(403, "address_not_allowed", `${hostname} resolves to an address that is not public`);
      return (callback as (error: Error) => void)(failure);
    }
    if (options.all) return (callback as unknown as (error: null, addresses: LookupAddress[]) => void)(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

export function createSafeFetch(options: { allowLoopback?: boolean; maxBytes?: number } = {}): FetchLike {
  const allowLoopback = options.allowLoopback === true;
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  return async (input, init = {}) => {
    const url = parseOutboundUrl(input, { allowLoopback });
    const body = init.body === undefined || init.body === null ? null : Buffer.from(await new Response(init.body).arrayBuffer());
    const headers = Object.fromEntries(new Headers(init.headers));
    if (init.body instanceof URLSearchParams) headers["content-type"] ??= "application/x-www-form-urlencoded";
    if (body) headers["content-length"] = String(body.length);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const reply = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = send(
        url,
        { method: init.method ?? "GET", headers, lookup: pinnedLookup(allowLoopback), signal: init.signal ?? undefined, agent: false },
        resolve,
      );
      request.on("error", reject);
      request.end(body ?? undefined);
    });
    let size = 0;
    reply.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) reply.destroy(new AppError(502, "response_too_large", `${url.host} sent more than ${maxBytes} bytes`));
    });
    reply.pause();
    const status = reply.statusCode ?? 502;
    const replyHeaders = new Headers();
    for (let i = 0; i < reply.rawHeaders.length; i += 2) replyHeaders.append(reply.rawHeaders[i]!, reply.rawHeaders[i + 1]!);
    const empty = [101, 204, 205, 304].includes(status);
    if (empty) reply.resume();
    return new Response(empty ? null : (Readable.toWeb(reply) as ReadableStream), { status, headers: replyHeaders });
  };
}

const MAX_REDIRECTS = 4;

export async function download(
  raw: string,
  options: { fetch: FetchLike; headersFor: (url: URL) => Record<string, string>; maxBytes: number; what: string },
): Promise<{ contentType: string; bytes: Buffer }> {
  let url = parseOutboundUrl(raw, { what: options.what });
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await options.fetch(url, { headers: options.headersFor(url), redirect: "manual", signal: AbortSignal.timeout(60_000) });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = parseOutboundUrl(new URL(location, url), { what: `${options.what} redirect` });
      continue;
    }
    if (!response.ok) throw new AppError(502, "download_failed", `${options.what} download failed with HTTP ${response.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > options.maxBytes) throw new AppError(502, "download_too_large", `${options.what} is larger than ${options.maxBytes} bytes`);
      chunks.push(chunk);
    }
    return { contentType: response.headers.get("content-type") || "application/octet-stream", bytes: Buffer.concat(chunks) };
  }
  throw new AppError(502, "download_failed", `${options.what} redirected more than ${MAX_REDIRECTS} times`);
}
