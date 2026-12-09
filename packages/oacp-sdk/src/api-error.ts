/**
 * An error returned by the registry.
 *
 * The registry answers a failed call with `{ error, details? }`. The summary
 * alone is often not enough to act on: a rejected send says "Validation
 * failed" and puts the fields that failed in `details.validation_errors`.
 * This error keeps the whole answer, and its message names each failed field.
 */
import type { ApiError } from './types.js';

export class OACPApiError extends Error {
  /** HTTP status of the registry's answer. */
  readonly status: number;
  /** The registry's `details` object, unchanged. */
  readonly details?: Record<string, unknown>;
  /** `details.error_code`, when the registry sent one. */
  readonly errorCode?: string;

  constructor(what: string, status: number, body: ApiError, hint = '') {
    super(`${what} (${status}): ${body.error}${describeValidationErrors(body.details)}${hint}`);
    this.name = 'OACPApiError';
    this.status = status;
    this.details = body.details;
    const code = body.details?.error_code;
    if (typeof code === 'string') this.errorCode = code;
  }
}

/** ": field: message; field: message", or an empty string when there are none. */
function describeValidationErrors(details: Record<string, unknown> | undefined): string {
  const list = details?.validation_errors;
  if (!Array.isArray(list) || list.length === 0) return '';
  const parts = list.map((entry) => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') {
      const { field, message } = entry as { field?: unknown; message?: unknown };
      if (typeof field === 'string' && typeof message === 'string') return `${field}: ${message}`;
      if (typeof message === 'string') return message;
    }
    return JSON.stringify(entry);
  });
  return `: ${parts.join('; ')}`;
}
