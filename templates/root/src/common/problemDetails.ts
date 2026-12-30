import { EmmettError } from '@event-driven-io/emmett';
import { defaultErrorToProblemDetailsMapping, type ApplicationOptions } from '@event-driven-io/emmett-honojs';

// Database errors carry their own status codes (400 for a missing table, 409 for a broken constraint), and Emmett's
// default mapping would answer with those and the SQL message. A caller can fix none of them, so they answer 500, or
// 503 when a retry may help, without details. The real error goes to the Worker's log. Every other error, such as a
// rejected command (409) or a stale If-Match (412), keeps Emmett's default mapping.
export const mapError: NonNullable<ApplicationOptions['mapError']> = (error) => {
  if (!isDatabaseError(error)) return undefined;

  console.error('Database error', error);

  return defaultErrorToProblemDetailsMapping(
    error.errorCode === 503
      ? new EmmettError({ errorCode: 503, message: 'The database is temporarily unavailable' })
      : new EmmettError({ errorCode: 500, message: 'Internal server error' }),
  );
};

// Emmett's and Pongo's database layer marks its errors with an errorType; EmmettError has none.
const isDatabaseError = (error: Error): error is Error & { errorCode: number; errorType: string } =>
  'errorType' in error &&
  'errorCode' in error &&
  // Pongo's optimistic concurrency conflict: the caller's to resolve, so it stays 412.
  error.errorType !== 'ConcurrencyError';
