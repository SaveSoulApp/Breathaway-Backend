import { isIP } from 'net';

/**
 * Checks whether the given normalized IP is a loopback, link-local, CGNAT,
 * private, or reserved address.
 *
 * Used to skip internal infrastructure proxies (e.g. Google Front End link-local
 * hops or VPC private hops) when inspecting proxy forwarding chains.
 *
 * @param ip - Normalized IPv4 or IPv6 address.
 * @returns True if the IP is internal, link-local, private, or reserved.
 */
export function isInternalOrLinkLocal(ip: string): boolean {
  const normalized = ip.toLowerCase();

  // Loopback IPv4 & IPv6
  if (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized.startsWith('127.')
  ) {
    return true;
  }

  // IPv6 link-local (fe80::/10) and unique local addresses (fc00::/7)
  if (
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb') ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd')
  ) {
    return true;
  }

  // IPv4 private / reserved ranges
  // 10.0.0.0/8
  if (normalized.startsWith('10.')) {
    return true;
  }

  // 192.168.0.0/16
  if (normalized.startsWith('192.168.')) {
    return true;
  }

  // 169.254.0.0/16 (Link-local, including GCP/AWS metadata & router addresses)
  if (normalized.startsWith('169.254.')) {
    return true;
  }

  // 172.16.0.0/12 (172.16.0.0 - 172.31.255.255)
  if (normalized.startsWith('172.')) {
    const parts = normalized.split('.');
    if (parts.length >= 2) {
      const secondOctet = Number(parts[1]);
      if (secondOctet >= 16 && secondOctet <= 31) {
        return true;
      }
    }
  }

  // 100.64.0.0/10 (Carrier-Grade NAT / RFC 6598)
  if (normalized.startsWith('100.')) {
    const parts = normalized.split('.');
    if (parts.length >= 2) {
      const secondOctet = Number(parts[1]);
      if (secondOctet >= 64 && secondOctet <= 127) {
        return true;
      }
    }
  }

  // Unspecified address
  if (normalized === '0.0.0.0' || normalized === '::') {
    return true;
  }

  return false;
}

/**
 * Normalizes an IP string by trimming whitespace, stripping bracketed/IPv4 port suffixes
 * and IPv4-mapped IPv6 prefixes, and validating via `net.isIP()`.
 *
 * Rejecting non-IP strings prevents header injection into Redis throttler keys and
 * outbound IP-geolocation URLs.
 *
 * @param ip - Raw IP string potentially with port or surrounding whitespace.
 * @returns Validated IP string, or undefined if invalid or empty.
 */
export function cleanIp(ip?: string): string | undefined {
  if (!ip) return undefined;
  let candidate = ip.trim();
  if (!candidate) return undefined;

  // Bracketed IPv6 with optional port: [2001:db8::1]:8080 or [2001:db8::1]
  if (candidate.startsWith('[')) {
    const closeBracketIndex = candidate.indexOf(']');
    if (closeBracketIndex === -1) return undefined;
    candidate = candidate.slice(1, closeBracketIndex);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(candidate)) {
    // IPv4 with port: 192.168.1.1:8080
    candidate = candidate.split(':')[0];
  }

  // Strip IPv4-mapped IPv6 prefix (case-insensitive)
  if (candidate.toLowerCase().startsWith('::ffff:')) {
    candidate = candidate.slice(7);
  }

  return isIP(candidate) !== 0 ? candidate : undefined;
}

/**
 * Extracts the verified public client IP address from an incoming HTTP request.
 *
 * Without Cloudflare or an untrusted edge proxy in front, `CF-Connecting-IP` and
 * `X-Real-IP` are client-forgeable on direct `.a.run.app` requests and are ignored.
 * For `X-Forwarded-For`, GCP's front end appends the true TCP peer IP on the right,
 * so the rightmost valid non-internal IP is authoritative against client-prepended values.
 *
 * Priority order:
 * 1. `X-Forwarded-For`: Rightmost valid non-internal IP (falling back to rightmost valid IP).
 * 2. `req.ip`: Express-calculated IP adhering to bounded `trust proxy` hops.
 * 3. `req.socket.remoteAddress`: Direct TCP connection address.
 *
 * @param req - The Express or raw HTTP request object.
 * @returns The validated client IP string, or `undefined` if not detectable.
 */
export function extractClientIp(req: {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}): string | undefined {
  if (!req) return undefined;

  // 1. X-Forwarded-For: rightmost valid public IP (resistant to client-prepended spoofed entries)
  const forwarded = req.headers?.['x-forwarded-for'];
  if (forwarded) {
    const rawList = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
    if (typeof rawList === 'string' && rawList.length > 0) {
      const parts = rawList
        .split(',')
        .map((entry) => cleanIp(entry))
        .filter((entry): entry is string => Boolean(entry));

      for (let i = parts.length - 1; i >= 0; i--) {
        if (!isInternalOrLinkLocal(parts[i])) {
          return parts[i];
        }
      }

      if (parts.length > 0) {
        return parts[parts.length - 1];
      }
    }
  }

  // 2. Express trusted proxy-resolved IP
  if (req.ip) {
    const cleanedExpressIp = cleanIp(req.ip);
    if (cleanedExpressIp) return cleanedExpressIp;
  }

  // 3. Final fallback to socket remote address
  return cleanIp(req.socket?.remoteAddress);
}
