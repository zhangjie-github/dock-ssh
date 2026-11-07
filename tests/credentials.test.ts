import { describe, expect, it } from 'vitest';
import { mergeCredentials } from '../electron/credentials';
import type { Credentials } from '../shared/types';

describe('credential merge across saved, in-memory and form sources', () => {
  it('preserves saved credentials when an edit form has untouched fields', () => {
    const stored = { password: 'saved-password', passphrase: 'saved-passphrase' };
    expect(mergeCredentials(stored, undefined, { password: undefined, passphrase: undefined })).toEqual(stored);
  });

  it('uses the last explicitly supplied string for each independent field', () => {
    expect(mergeCredentials({ password: 'saved', passphrase: 'key-old' }, { password: 'memory' }, { passphrase: 'key-new' })).toEqual({ password: 'memory', passphrase: 'key-new' });
  });

  it('preserves an explicit empty string rather than falling back to an old secret', () => {
    expect(mergeCredentials({ password: 'old', passphrase: 'old-key' }, { password: '', passphrase: '' })).toEqual({ password: '', passphrase: '' });
  });

  it('does not mutate source objects or copy arbitrary fields', () => {
    const original = Object.freeze({ password: 'original' });
    const result = mergeCredentials(original, { passphrase: 'new', other: 'ignored' } as Credentials);
    expect(original).toEqual({ password: 'original' });
    expect(result).toEqual({ password: 'original', passphrase: 'new' });
  });

  it('ignores non-string values even if an internal caller bypasses static typing', () => {
    expect(mergeCredentials({ password: 'safe' }, { password: null, passphrase: 42 } as unknown as Credentials)).toEqual({ password: 'safe' });
    expect(mergeCredentials(undefined, {})).toEqual({});
  });
});
