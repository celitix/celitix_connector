// Outbound HTTPS requests to user-supplied URLs, protected against SSRF: only public
// addresses, the connection pinned to the address that was checked (no DNS rebinding),
// no redirects followed, and a size and time limit on the response.
import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const blockedV4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedV4.addSubnet(net, prefix, "ipv4");
}

// IPv6: only global unicast, minus ranges that can wrap private IPv4 addresses.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
blockedV6.addSubnet("2001::", 32, "ipv6");
blockedV6.addSubnet("2001:db8::", 32, "ipv6");
blockedV6.addSubnet("2002::", 16, "ipv6");

export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  if (family === 6) {
    return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
  }
  return false;
};

export class UnsafeUrlError extends Error {}

/** Throws UnsafeUrlError for anything but an https:// URL of a public host. */
export const parsePublicUrl = (value: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UnsafeUrlError("Enter a valid URL");
  }
  if (url.protocol !== "https:")
    throw new UnsafeUrlError("The URL must use https://");
  if (url.username || url.password)
    throw new UnsafeUrlError("The URL must not contain credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    (isIP(host) && !isPublicAddress(host))
  ) {
    throw new UnsafeUrlError("The URL must point to a public host");
  }
  return url;
};

export interface SafeResponse {
  status: number;
  text: string;
}

export interface SafeRequestOptions {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
}

const MAX_RESPONSE = 2 * 1024 * 1024;

export const safeRequest = async (
  target: string,
  {
    method = "GET",
    body,
    headers = {},
    timeoutMs = 15_000,
    maxBytes = MAX_RESPONSE,
  }: SafeRequestOptions = {},
): Promise<SafeResponse> => {
  const url = parsePublicUrl(target);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await dnsLookup(host, { all: true });
  const [pinned] = addresses;
  if (!pinned || addresses.some((a) => !isPublicAddress(a.address))) {
    throw new UnsafeUrlError("The URL resolves to a non-public address");
  }
  // Connect only to the address that was checked.
  const lookup = ((_host, options, callback) => {
    if (options.all) callback(null, [pinned]);
    else callback(null, pinned.address, pinned.family);
  }) as LookupFunction;

  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        headers: body
          ? { ...headers, "Content-Length": String(Buffer.byteLength(body)) }
          : headers,
        signal: AbortSignal.timeout(timeoutMs),
        lookup,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes)
            req.destroy(new Error("The response is too large"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
};
