import { ConcurrencyError, EmmettError } from '@event-driven-io/emmett';
import { describe, expect, it, vi } from 'vitest';
import { mapError } from './problemDetails';

// The shape of the errors thrown by Emmett's database layer, which is not a dependency of the project itself.
const databaseError = (errorCode: number, errorType: string) =>
  Object.assign(new Error('D1_ERROR: secret_table'), { errorCode, errorType });

describe('mapError', () => {
  it.each([
    [400, 'InvalidOperationError', 500],
    [409, 'UniqueConstraintError', 500],
    [500, 'DumboError', 500],
    [503, 'InsufficientResourcesError', 503],
  ])('hides a database error (%i %s) behind %i, and logs it', (errorCode, errorType, status) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = databaseError(errorCode, errorType);
    const problem = mapError(error);
    expect(problem?.status).toBe(status);
    expect(JSON.stringify(problem)).not.toContain('secret_table');
    expect(log).toHaveBeenCalledWith('Database error', error);
    log.mockRestore();
  });

  it('leaves every other error to the default mapping', () => {
    expect(mapError(new EmmettError({ errorCode: 409, message: 'rule' }))).toBeUndefined();
    expect(mapError(new ConcurrencyError('1', '2'))).toBeUndefined();
    expect(mapError(databaseError(412, 'ConcurrencyError'))).toBeUndefined();
    expect(mapError(new Error('bug'))).toBeUndefined();
  });
});
