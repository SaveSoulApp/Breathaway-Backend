import { BadRequestException } from '@nestjs/common';

import { ParseUlidPipe } from '../ulid-validation.pipe';

describe('ParseUlidPipe', () => {
  let pipe: ParseUlidPipe;

  beforeEach(() => {
    pipe = new ParseUlidPipe();
  });

  it('should accept and trim a valid 26-character ULID', () => {
    // Arrange
    const ulid = '01JQ8ZC5X9T7VBN3KDME4RGWFA';

    // Act
    const result = pipe.transform(`  ${ulid}  `);

    // Assert
    expect(result).toBe(ulid);
  });

  it('should reject an invalid or malformed ULID string', () => {
    // Act & Assert
    expect(() => pipe.transform('not-a-ulid')).toThrow(BadRequestException);
    expect(() => pipe.transform('01JQ8ZC5X9T7VBN3KDME4RGWF!')).toThrow(
      BadRequestException,
    );
    expect(() => pipe.transform('')).toThrow(BadRequestException);
  });

  it('should reject non-string values', () => {
    // Act & Assert
    expect(() => pipe.transform(123 as unknown as string)).toThrow(
      BadRequestException,
    );
  });
});
