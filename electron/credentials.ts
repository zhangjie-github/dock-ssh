import type { Credentials } from '../shared/types';

/** Undefined form fields preserve saved credentials; explicit empty strings override them. */
export function mergeCredentials(...sources: (Credentials | undefined)[]): Credentials {
  const result: Credentials = {};
  for (const source of sources) {
    for (const key of ['password', 'passphrase'] as const) {
      if (typeof source?.[key] === 'string') result[key] = source[key];
    }
  }
  return result;
}
