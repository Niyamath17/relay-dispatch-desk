/**
 * Typed domain errors. Services throw these; the HTTP layer maps them to
 * status codes in one place (api/errorHandler.ts). Services never know about HTTP.
 */
export type ErrorCode =
  | 'VALIDATION_ERROR' // 400: malformed input
  | 'NOT_FOUND' // 404
  | 'INVALID_TRANSITION' // 409: status change not allowed from current state
  | 'CONFLICT' // 409: someone else changed the record / duplicate with different data
  | 'VERSION_CONFLICT' // 409: optimistic lock failed (stale expectedVersion)
  | 'RIDER_NOT_ELIGIBLE' // 422: rider can't take this job right now
  | 'OVERRIDE_REASON_REQUIRED'; // 422

export class DomainError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export const notFound = (what: string, id: string) =>
  new DomainError('NOT_FOUND', `${what} ${id} not found`, { id });
