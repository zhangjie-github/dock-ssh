import { describe, expect, it } from 'vitest';
import { isMacPlatform, primaryModifier, shortcutLabel } from './platform';

describe('platform input helpers', () => {
  it.each(['darwin', 'win32', 'linux'])('detects %s', platform => {
    expect(isMacPlatform(platform)).toBe(platform === 'darwin');
  });

  it('uses Command on macOS and Control elsewhere', () => {
    expect(primaryModifier({ metaKey: true, ctrlKey: false }, 'darwin')).toBe(true);
    expect(primaryModifier({ metaKey: false, ctrlKey: true }, 'darwin')).toBe(false);
    expect(primaryModifier({ metaKey: true, ctrlKey: false }, 'win32')).toBe(false);
    expect(primaryModifier({ metaKey: false, ctrlKey: true }, 'win32')).toBe(true);
  });

  it('formats shortcut labels without changing key names', () => {
    expect(shortcutLabel('Ctrl+Shift+N', 'darwin')).toBe('⌘+Shift+N');
    expect(shortcutLabel('Ctrl+Shift+N', 'win32')).toBe('Ctrl+Shift+N');
  });
});
