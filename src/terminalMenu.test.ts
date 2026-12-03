import { describe, expect, it } from 'vitest';
import {
  multilinePastePrompt,
  searchSeedFromSelection,
  shouldConfirmMultilinePaste,
  terminalMenuState,
} from './terminalMenu';

describe('terminal context menu helpers', () => {
  it('computes disabled states and tooltips for copy, paste, and scroll-to-bottom', () => {
    expect(terminalMenuState({ selection: '', connected: false, canScrollBottom: false })).toEqual({
      copyDisabled: true,
      copyTitle: '请先在终端中选择文本',
      pasteDisabled: true,
      pasteTitle: '连接服务器后可粘贴到终端',
      scrollBottomDisabled: true,
      scrollBottomTitle: '已在终端底部',
    });

    expect(terminalMenuState({ selection: 'ls -la', connected: true, canScrollBottom: true })).toEqual({
      copyDisabled: false,
      copyTitle: '复制选中的终端内容（Ctrl+Shift+C）',
      pasteDisabled: false,
      pasteTitle: '从剪贴板粘贴到当前终端（Ctrl+Shift+V）',
      scrollBottomDisabled: false,
      scrollBottomTitle: '滚动到最新终端输出',
    });
  });

  it('uses Command shortcuts in macOS tooltips', () => {
    const state = terminalMenuState({ selection: 'ls', connected: true, canScrollBottom: false }, true);
    expect(state.copyTitle).toContain('⌘+C');
    expect(state.pasteTitle).toContain('⌘+V');
    expect(state.copyTitle).not.toContain('Ctrl');
  });

  it('derives search seed only from single-line selections up to 200 characters', () => {
    expect(searchSeedFromSelection('')).toBeUndefined();
    expect(searchSeedFromSelection('nginx.service')).toBe('nginx.service');
    expect(searchSeedFromSelection('line1\nline2')).toBeUndefined();
    expect(searchSeedFromSelection('line1\rline2')).toBeUndefined();
    expect(searchSeedFromSelection('a'.repeat(200))).toBe('a'.repeat(200));
    expect(searchSeedFromSelection('a'.repeat(201))).toBeUndefined();
  });

  it('checks multiline paste confirmation and truncates long preview prompts', () => {
    expect(shouldConfirmMultilinePaste('echo ok', true)).toBe(false);
    expect(shouldConfirmMultilinePaste('', true)).toBe(false);
    expect(shouldConfirmMultilinePaste('echo 1\necho 2', false)).toBe(false);
    expect(shouldConfirmMultilinePaste('echo 1\necho 2', true)).toBe(true);
    expect(shouldConfirmMultilinePaste('echo 1\recho 2', true)).toBe(true);

    const shortPrompt = multilinePastePrompt('echo 1\necho 2');
    expect(shortPrompt).toContain('echo 1\necho 2');
    expect(shortPrompt).not.toContain('\n…');

    const longText = 'x'.repeat(1501);
    const longPrompt = multilinePastePrompt(longText);
    expect(longPrompt).toContain('x'.repeat(1500));
    expect(longPrompt).not.toContain('x'.repeat(1501));
    expect(longPrompt.endsWith('\n…')).toBe(true);
  });
});
