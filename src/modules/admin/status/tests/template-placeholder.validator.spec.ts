import type { TemplatePlaceholderDefinition } from '@modules/notifications/interfaces/template-placeholder.interface';

import { InvalidPlaceholderPayloadException } from '../application/exceptions';
import { validateAndNormalizePlaceholders } from '../utils/template-placeholder.validator';

describe('template-placeholder.validator', () => {
  const definitions: readonly TemplatePlaceholderDefinition[] = [
    {
      key: 'name',
      label: 'Recipient Name',
      type: 'string',
      required: true,
      description: 'First name',
    },
    {
      key: 'count',
      label: 'Like Count',
      type: 'number',
      required: false,
      description: 'Number of likes',
      defaultValue: 1,
    },
    {
      key: 'isVip',
      label: 'VIP Flag',
      type: 'boolean',
      required: false,
      description: 'Whether user is VIP',
    },
    {
      key: 'tier',
      label: 'Tier',
      type: 'string',
      required: false,
      description: 'Subscription tier',
      allowedValues: ['GOLD', 'PLATINUM'],
    },
  ];

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('normalizes, trims, coerces, and applies default values for valid placeholders', () => {
    // Arrange
    const raw = {
      name: '  Aarav  ',
      isVip: 'TRUE',
      tier: 'GOLD',
    };

    // Act
    const result = validateAndNormalizePlaceholders(definitions, raw);

    // Assert
    expect(result).toEqual({
      name: 'Aarav',
      count: 1,
      isVip: true,
      tier: 'GOLD',
    });
  });

  it('coerces numeric strings and false boolean strings properly', () => {
    // Arrange
    const raw = {
      name: 'Meera',
      count: '42',
      isVip: 'false',
    };

    // Act
    const result = validateAndNormalizePlaceholders(definitions, raw);

    // Assert
    expect(result).toEqual({
      name: 'Meera',
      count: 42,
      isVip: false,
    });
  });

  it('throws InvalidPlaceholderPayloadException for unknown placeholder keys', () => {
    // Arrange
    const raw = { name: 'Aarav', extraKey: 'oops' };

    // Act & Assert
    expect(() => validateAndNormalizePlaceholders(definitions, raw)).toThrow(
      InvalidPlaceholderPayloadException,
    );
  });

  it('throws InvalidPlaceholderPayloadException for unknown key on static template', () => {
    // Arrange & Act & Assert
    expect(() =>
      validateAndNormalizePlaceholders([], { unexpected: 'value' }),
    ).toThrow(InvalidPlaceholderPayloadException);
  });

  it('throws InvalidPlaceholderPayloadException when required field is missing or whitespace', () => {
    // Arrange & Act & Assert
    expect(() =>
      validateAndNormalizePlaceholders(definitions, { name: '   ' }),
    ).toThrow(InvalidPlaceholderPayloadException);

    expect(() => validateAndNormalizePlaceholders(definitions, {})).toThrow(
      InvalidPlaceholderPayloadException,
    );
  });

  it('throws InvalidPlaceholderPayloadException for invalid number, boolean, or allowedValues', () => {
    // Arrange & Act & Assert
    expect(() =>
      validateAndNormalizePlaceholders(definitions, {
        name: 'Aarav',
        count: 'not-a-number',
      }),
    ).toThrow(InvalidPlaceholderPayloadException);

    expect(() =>
      validateAndNormalizePlaceholders(definitions, {
        name: 'Aarav',
        isVip: 'maybe',
      }),
    ).toThrow(InvalidPlaceholderPayloadException);

    expect(() =>
      validateAndNormalizePlaceholders(definitions, {
        name: 'Aarav',
        tier: 'SILVER',
      }),
    ).toThrow(InvalidPlaceholderPayloadException);
  });
});
