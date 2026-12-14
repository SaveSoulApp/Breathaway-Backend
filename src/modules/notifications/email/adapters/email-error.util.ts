import { serializeError } from '@common/utils/error.utils';

/**
 * Structured error thrown by email transport adapters carrying upstream HTTP
 * status and sender metadata for status diagnostics.
 */
export class EmailAdapterError extends Error {
  readonly httpStatus?: number;
  readonly fromAddress?: string;

  constructor(
    message: string,
    options?: { httpStatus?: number; fromAddress?: string },
  ) {
    super(message);
    this.name = 'EmailAdapterError';
    this.httpStatus = options?.httpStatus;
    this.fromAddress = options?.fromAddress;
  }
}

/**
 * Formats an upstream email transport error into a sanitized, informative message
 * preserving HTTP status codes and provider response bodies (e.g. Resend/Brevo 403 details).
 */
export function buildEmailDeliveryError(
  error: unknown,
  fromAddress?: string,
): EmailAdapterError {
  const serialized = serializeError(error);
  const httpStatus = serialized.httpStatus;
  const detail = extractHttpErrorDetail(serialized.httpData);

  let message: string;
  if (detail && detail !== serialized.message) {
    message = httpStatus
      ? `Email delivery failed (HTTP ${httpStatus}): ${detail}`
      : `Email delivery failed: ${detail}`;
  } else if (httpStatus !== undefined) {
    message = `Email delivery failed (HTTP ${httpStatus}): ${
      serialized.message || 'Upstream HTTP error'
    }`;
  } else {
    const fallback =
      serialized.message ||
      (error instanceof Error ? error.message : String(error));
    message = `Email delivery failed: ${fallback}`;
  }

  return new EmailAdapterError(message, { httpStatus, fromAddress });
}

/**
 * Normalizes thrown errors from email adapters (EmailAdapterError, raw Axios errors
 * from SendGrid, or generic Error instances) into uniform diagnostic fields.
 */
export function extractEmailErrorMetadata(error: unknown): {
  message: string;
  httpStatus?: number;
  fromAddress?: string;
} {
  if (error instanceof EmailAdapterError) {
    return {
      message: error.message,
      ...(error.httpStatus !== undefined
        ? { httpStatus: error.httpStatus }
        : {}),
      ...(error.fromAddress !== undefined
        ? { fromAddress: error.fromAddress }
        : {}),
    };
  }

  const serialized = serializeError(error);
  if (serialized.httpStatus !== undefined) {
    const formatted = buildEmailDeliveryError(error);
    return {
      message: formatted.message,
      httpStatus: formatted.httpStatus,
    };
  }

  return {
    message: error instanceof Error ? error.message : String(error),
  };
}

function extractHttpErrorDetail(httpData: unknown): string | undefined {
  if (typeof httpData === 'string') {
    const trimmed = httpData.trim();
    return trimmed ? trimmed.slice(0, 500) : undefined;
  }

  if (httpData && typeof httpData === 'object' && !Array.isArray(httpData)) {
    const obj = httpData as Record<string, unknown>;
    const candidate = obj.message ?? obj.error ?? obj.title ?? obj.detail;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, 500);
    }

    try {
      const json = JSON.stringify(obj);
      return json && json !== '{}' ? json.slice(0, 500) : undefined;
    } catch {
      return undefined;
    }
  }

  return undefined;
}
