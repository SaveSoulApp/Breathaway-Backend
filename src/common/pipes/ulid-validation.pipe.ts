import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

/** Matches standard 26-character Crockford Base32 ULID identifiers. */
export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

/**
 * Validates that a route or query parameter is a well-formed 26-character ULID.
 *
 * Rejects malformed identifiers at the controller boundary before they reach
 * service logic or database queries.
 */
@Injectable()
export class ParseUlidPipe implements PipeTransform<string, string> {
  /**
   * Validates the incoming parameter value against `ULID_PATTERN`.
   *
   * @param value - Raw path parameter value.
   * @returns Trimmed ULID string when valid.
   * @throws {BadRequestException} When the value is missing or not a valid ULID.
   */
  transform(value: string): string {
    if (typeof value !== 'string') {
      throw new BadRequestException('Identifier must be a valid ULID');
    }

    const trimmed = value.trim();
    if (!ULID_PATTERN.test(trimmed)) {
      throw new BadRequestException('Identifier must be a valid ULID');
    }

    return trimmed;
  }
}
