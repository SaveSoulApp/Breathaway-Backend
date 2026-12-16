import { isIP } from 'net';

import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { serializeError } from '@common/utils/error.utils';
import { BaseService } from '@core/base';
import { LoggerService } from '@core/logger';
import { HttpClientService } from '@infrastructure/http';
import { RedisService } from '@infrastructure/redis';

import {
  IpinfoLiteResponse,
  IpinfoStandardResponse,
  IpLocation,
} from './interfaces/ip-geolocation.interface';

/**
 * Cache key prefix for IP geolocation entries in Redis.
 */
const IP_GEO_CACHE_PREFIX = 'ip:geo:';

/**
 * 30-day TTL for IP geolocation cache in Redis (in seconds).
 * Physical IP geolocations rarely shift within a 30-day window.
 */
const IP_GEO_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Negative cache sentinel value stored in Redis when IP geolocation lookups fail or return empty.
 */
const IP_GEO_NEG_CACHE_SENTINEL = '__neg__';

/**
 * 5-minute TTL for negative IP geolocation cache in Redis (in seconds).
 * Prevents downstream API timeouts and rate limits from continuously stalling session queries.
 */
const IP_GEO_NEG_CACHE_TTL_SECONDS = 5 * 60;

/**
 * Service providing server-side IP country geolocation using IPinfo Lite
 * and detailed tentative location (city, region, country) using standard IPinfo.
 *
 * Implements distributed Redis caching to minimize external API consumption
 * and achieve sub-millisecond retrieval on active session audits.
 */
@Injectable()
export class IpGeolocationService extends BaseService {
  private readonly token: string | undefined;
  private readonly timeoutMs: number;

  constructor(
    logger: LoggerService,
    private readonly configService: ConfigService,
    private readonly httpClient: HttpClientService,
    @Optional()
    private readonly redisService?: RedisService,
  ) {
    super(logger);
    this.token = this.configService.get<string>('IPINFO_TOKEN');
    this.timeoutMs = this.configService.get<number>('IPINFO_TIMEOUT_MS', 1500);
  }

  /**
   * Resolves the ISO 3166-1 alpha-2 country code for a given public IP address.
   *
   * Bypasses external network calls for private, loopback, or invalid IP addresses.
   * If IPinfo Lite is unreachable, times out, or returns an error, fails safely by
   * logging a warning and returning `null`.
   *
   * @param ip - Public IPv4 or IPv6 client address.
   * @returns 2-letter uppercase country code (e.g., 'IN', 'US') or `null`.
   */
  async getCountryCodeByIp(ip?: string): Promise<string | null> {
    if (!ip) {
      return null;
    }

    const cleanIp = this.cleanIp(ip);

    if (!cleanIp || this.isPrivateOrReservedIp(cleanIp)) {
      return null;
    }

    if (!this.token) {
      this.logger.warn(
        'IPINFO_TOKEN is not configured; skipping IP geolocation',
        {
          step: 'check_token',
        },
      );
      return null;
    }

    const startTime = Date.now();
    try {
      const url = `https://api.ipinfo.io/lite/${cleanIp}`;
      const response = await this.httpClient.get<IpinfoLiteResponse>(url, {
        timeout: this.timeoutMs,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
      });

      const countryCode = response.data?.country_code?.trim().toUpperCase();

      if (countryCode && countryCode.length === 2) {
        return countryCode;
      }

      this.logger.warn(
        'IPinfo Lite returned response without valid country code',
        {
          step: 'parse_country',
          durationMs: Date.now() - startTime,
        },
      );
      return null;
    } catch (error) {
      this.logger.warn('IPinfo Lite geolocation request failed', {
        step: 'fetch_country',
        durationMs: Date.now() - startTime,
        err: serializeError(error),
      });
      return null;
    }
  }

  /**
   * Resolves tentative geographic location (city, region, country, and formatted string)
   * for a given public IP address using IPinfo, with Redis caching (30-day TTL).
   *
   * Bypasses external calls for private, loopback, or invalid IP addresses.
   * Employs short-TTL (5-minute) negative caching for failed requests or unrecognized
   * addresses to prevent downstream timeouts from stalling user endpoints.
   *
   * @param ip - Public IPv4 or IPv6 client address.
   * @returns Resolved IpLocation or `null`.
   */
  async getLocationByIp(ip?: string): Promise<IpLocation | null> {
    if (!ip) {
      return null;
    }

    const cleanIp = this.cleanIp(ip);

    if (!cleanIp || this.isPrivateOrReservedIp(cleanIp)) {
      return null;
    }

    // 1. Check Redis cache first (sub-millisecond return)
    if (this.redisService?.isConfigured) {
      try {
        const cached = await this.redisService.get(
          `${IP_GEO_CACHE_PREFIX}${cleanIp}`,
        );
        if (cached) {
          if (cached === IP_GEO_NEG_CACHE_SENTINEL) {
            return null;
          }
          return JSON.parse(cached) as IpLocation;
        }
      } catch (err) {
        this.logger.warn('Failed to read IP geolocation from Redis cache', {
          step: 'read_ip_geo_cache_failed',
          cleanIp,
          error: serializeError(err),
        });
      }
    }

    if (!this.token) {
      this.logger.warn(
        'IPINFO_TOKEN is not configured; skipping IP geolocation',
        {
          step: 'check_token',
        },
      );
      return null;
    }

    // 2. Query standard IPinfo API
    const startTime = Date.now();
    try {
      const url = `https://ipinfo.io/${cleanIp}`;
      const response = await this.httpClient.get<IpinfoStandardResponse>(url, {
        timeout: this.timeoutMs,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
      });

      const data = response.data;
      if (!data) {
        await this.cacheNegativeResult(cleanIp);
        return null;
      }

      const countryCode = data.country?.trim().toUpperCase() || null;
      const countryName = countryCode
        ? this.resolveCountryName(countryCode)
        : null;
      const city = data.city?.trim() || null;
      const region = data.region?.trim() || null;
      const timezone = data.timezone?.trim() || null;
      const formatted = this.formatLocation(city, countryName);

      const location: IpLocation = {
        city,
        region,
        countryCode,
        countryName,
        timezone,
        formatted,
      };

      // 3. Cache in Redis
      if (this.redisService?.isConfigured) {
        try {
          await this.redisService.set(
            `${IP_GEO_CACHE_PREFIX}${cleanIp}`,
            JSON.stringify(location),
            'EX',
            IP_GEO_CACHE_TTL_SECONDS,
          );
        } catch (err) {
          this.logger.warn('Failed to cache IP geolocation in Redis', {
            step: 'write_ip_geo_cache_failed',
            cleanIp,
            error: serializeError(err),
          });
        }
      }

      return location;
    } catch (error) {
      this.logger.warn('IPinfo geolocation request failed', {
        step: 'fetch_location',
        durationMs: Date.now() - startTime,
        cleanIp,
        err: serializeError(error),
      });
      await this.cacheNegativeResult(cleanIp);
      return null;
    }
  }

  /**
   * Caches a negative lookup sentinel in Redis with a short TTL to guard against repetitive timeouts.
   */
  private async cacheNegativeResult(cleanIp: string): Promise<void> {
    if (this.redisService?.isConfigured) {
      try {
        await this.redisService.set(
          `${IP_GEO_CACHE_PREFIX}${cleanIp}`,
          IP_GEO_NEG_CACHE_SENTINEL,
          'EX',
          IP_GEO_NEG_CACHE_TTL_SECONDS,
        );
      } catch (err) {
        this.logger.warn('Failed to cache negative IP geolocation in Redis', {
          step: 'write_ip_geo_neg_cache_failed',
          cleanIp,
          error: serializeError(err),
        });
      }
    }
  }

  /**
   * Resolves the human-readable English country name for an ISO 3166-1 alpha-2 country code.
   */
  private resolveCountryName(countryCode: string): string | null {
    try {
      const displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
      return displayNames.of(countryCode) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Formats city and country into a clean, human-readable display string.
   */
  private formatLocation(
    city: string | null,
    countryName: string | null,
  ): string | null {
    if (city && countryName) {
      return `${city}, ${countryName}`;
    }
    return city ?? countryName ?? null;
  }

  /**
   * Normalizes and validates an IP string by stripping IPv4-mapped IPv6 prefixes
   * and port numbers, rejecting non-IP payloads via `net.isIP()`.
   */
  private cleanIp(rawIp: string): string | null {
    let ip = rawIp.trim();

    if (ip.startsWith('[')) {
      const closeBracket = ip.indexOf(']');
      if (closeBracket === -1) return null;
      ip = ip.slice(1, closeBracket);
    } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
      ip = ip.split(':')[0];
    }

    // Strip IPv4-mapped IPv6 prefix case-insensitively (e.g. "::FFFF:192.168.1.1" -> "192.168.1.1")
    if (ip.toLowerCase().startsWith('::ffff:')) {
      ip = ip.substring(7);
    }

    return isIP(ip) !== 0 ? ip : null;
  }

  /**
   * Checks whether the given IP is a loopback, link-local, CGNAT, private, or reserved address.
   */
  private isPrivateOrReservedIp(ip: string): boolean {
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

    // IPv4 private ranges (RFC 1918), link-local (RFC 3927), and CGNAT (RFC 6598)
    // 10.0.0.0/8
    if (normalized.startsWith('10.')) {
      return true;
    }

    // 192.168.0.0/16
    if (normalized.startsWith('192.168.')) {
      return true;
    }

    // 169.254.0.0/16 (Link-local, including GCP metadata/router addresses)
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

    // 100.64.0.0/10 (Carrier-Grade NAT)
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
}
