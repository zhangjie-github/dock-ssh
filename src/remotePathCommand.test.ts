import { describe, expect, it } from 'vitest';
import { buildRemoteCdCommand } from './remotePathCommand';

describe('safe remote directory commands', () => {
  it('quotes absolute paths while preserving spaces, Unicode and path semantics', () => {
    expect(buildRemoteCdCommand('/')).toBe("cd -- '/'");
    expect(buildRemoteCdCommand('/资料/a b/../目标/')).toBe("cd -- '/资料/a b/../目标/'");
    expect(buildRemoteCdCommand('//server/share')).toBe("cd -- '//server/share'");
  });

  it('escapes quotes and treats shell expansion, separators and backslashes as literal path text', () => {
    expect(buildRemoteCdCommand("/it's a directory")).toBe("cd -- '/it'\\''s a directory'");
    expect(buildRemoteCdCommand('/$(touch marker);`whoami`&|<>*?!"\\file')).toBe('cd -- \'/$(touch marker);`whoami`&|<>*?!"\\file\'');
    expect(buildRemoteCdCommand("/'$(touch marker)'/x")).toBe("cd -- '/'\\''$(touch marker)'\\''/x'");
  });

  it.each(['', '.', '..', 'folder', '~/folder', 'C:\\folder', '\\server\\share'])('rejects a non-absolute POSIX path: %s', value => {
    expect(() => buildRemoteCdCommand(value)).toThrow('绝对远程路径');
  });

  it.each([0, 1, 9, 10, 13, 27, 31, 127, 128, 155, 159])('rejects terminal control character %i', code => {
    expect(() => buildRemoteCdCommand('/before' + String.fromCharCode(code) + 'after')).toThrow('终端控制字符');
  });

  it('does not append an input terminator and rejects oversized paths', () => {
    expect(buildRemoteCdCommand('/tmp')).not.toMatch(/[\r\n]/);
    expect(() => buildRemoteCdCommand('/' + 'a'.repeat(32768))).toThrow('绝对远程路径');
  });
});
