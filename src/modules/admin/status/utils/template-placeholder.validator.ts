import { Expose, plainToInstance, Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  validateSync,
  ValidationError,
} from 'class-validator';

import type { TemplatePlaceholderDefinition } from '@modules/notifications/interfaces/template-placeholder.interface';

import { InvalidPlaceholderPayloadException } from '../application/exceptions';

type PlaceholderSchemaConstructor = new () => Record<string, unknown>;

// Keyed by static registry `placeholders` array references (EMAIL_TEMPLATE_MAP / WHATSAPP_TEMPLATE_MAP)
const schemaCache = new WeakMap<
  readonly TemplatePlaceholderDefinition[],
  PlaceholderSchemaConstructor
>();

/**
 * Normalizes and validates dynamic template placeholder payloads declaratively
 * using `class-transformer` (trimming strings, coercing numeric/boolean strings)
 * and `class-validator` (`validateSync` with `whitelist` and `forbidNonWhitelisted`).
 *
 * @throws {InvalidPlaceholderPayloadException} When unknown keys, missing required fields,
 *   or invalid primitive/enum values are encountered.
 */
export function validateAndNormalizePlaceholders(
  definitions: readonly TemplatePlaceholderDefinition[],
  rawPlaceholders?: Record<string, unknown>,
): Record<string, unknown> {
  const input = rawPlaceholders ?? {};
  const allowedKeys = new Set(definitions.map((d) => d.key));

  // Fast-path unknown key check gives a clear, deterministic error message including allowed keys
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new InvalidPlaceholderPayloadException(
        `Unknown placeholder key "${key}". Allowed keys: ${
          allowedKeys.size > 0
            ? Array.from(allowedKeys).join(', ')
            : 'none (static template)'
        }.`,
      );
    }
  }

  const SchemaClass = getOrBuildPlaceholderSchema(definitions);
  const instance = plainToInstance(SchemaClass, input, {
    enableImplicitConversion: false,
  });

  const errors = validateSync(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
    forbidUnknownValues: false,
    stopAtFirstError: true,
  });

  if (errors.length > 0) {
    throw new InvalidPlaceholderPayloadException(
      formatFirstValidationError(errors[0]),
    );
  }

  const normalized: Record<string, unknown> = {};
  for (const def of definitions) {
    const value = instance[def.key];
    if (value !== undefined && value !== null) {
      normalized[def.key] = value;
    } else if (def.defaultValue !== undefined) {
      normalized[def.key] = def.defaultValue;
    }
  }

  return normalized;
}

function getOrBuildPlaceholderSchema(
  definitions: readonly TemplatePlaceholderDefinition[],
): PlaceholderSchemaConstructor {
  const cached = schemaCache.get(definitions);
  if (cached) {
    return cached;
  }

  class DynamicPlaceholderSchema {
    [key: string]: unknown;
  }

  const proto = DynamicPlaceholderSchema.prototype as object;

  for (const def of definitions) {
    Expose()(proto, def.key);
    Transform(({ value }) => coercePlaceholderValue(value, def))(
      proto,
      def.key,
    );

    if (def.required) {
      IsDefined({
        message: `Missing required placeholder "${def.key}".`,
      })(proto, def.key);
    } else {
      IsOptional()(proto, def.key);
    }

    if (def.type === 'string') {
      IsString({
        message: `Placeholder "${def.key}" must be a string.`,
      })(proto, def.key);

      if (def.required) {
        IsNotEmpty({
          message: `Required placeholder "${def.key}" cannot be empty.`,
        })(proto, def.key);
      }

      if (def.allowedValues && def.allowedValues.length > 0) {
        IsIn([...def.allowedValues], {
          message: `Placeholder "${def.key}" must be one of: ${def.allowedValues.join(', ')}.`,
        })(proto, def.key);
      }
    } else if (def.type === 'number') {
      IsNumber(
        { allowNaN: false, allowInfinity: false },
        { message: `Placeholder "${def.key}" must be a finite number.` },
      )(proto, def.key);
    } else if (def.type === 'boolean') {
      IsBoolean({
        message: `Placeholder "${def.key}" must be a boolean.`,
      })(proto, def.key);
    }
  }

  schemaCache.set(definitions, DynamicPlaceholderSchema);
  return DynamicPlaceholderSchema;
}

function coercePlaceholderValue(
  rawValue: unknown,
  def: TemplatePlaceholderDefinition,
): unknown {
  if (rawValue === undefined || rawValue === null) {
    return undefined;
  }

  if (def.type === 'string') {
    if (typeof rawValue !== 'string') {
      return rawValue;
    }
    const trimmed = rawValue.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  }

  if (def.type === 'number') {
    if (typeof rawValue === 'number') {
      return rawValue;
    }
    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();
      if (trimmed.length === 0) {
        return undefined;
      }
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : rawValue;
    }
    return rawValue;
  }

  if (def.type === 'boolean') {
    if (typeof rawValue === 'boolean') {
      return rawValue;
    }
    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim().toLowerCase();
      if (trimmed.length === 0) {
        return undefined;
      }
      if (trimmed === 'true') {
        return true;
      }
      if (trimmed === 'false') {
        return false;
      }
    }
    return rawValue;
  }

  return rawValue;
}

function formatFirstValidationError(error: ValidationError): string {
  if (error.constraints) {
    const firstMessage = Object.values(error.constraints)[0];
    if (firstMessage) {
      return firstMessage;
    }
  }

  if (error.children && error.children.length > 0) {
    return formatFirstValidationError(error.children[0]);
  }

  return `Invalid placeholder "${error.property}".`;
}
