import { describe, expect, it } from 'vitest';
import { commandParameters, fillCommandParameters } from './commandTemplate';
describe('command parameters', () => {
  it('collects distinct named parameters in display order', () => {
    expect(commandParameters('tail -n {{行数}} {{ 文件名 }}; echo {{行数}}')).toEqual(['行数', '文件名']);
  });
  it('preserves literal substitution characters', () => {
    expect(fillCommandParameters('echo {{value}}', { value: '$& $1 \\ ${HOME}' })).toBe('echo $& $1 \\ ${HOME}');
  });
  it('preserves missing values and does not resolve inherited object names', () => {
    expect(fillCommandParameters('{{missing}} {{constructor}}', {})).toBe('{{missing}} {{constructor}}');
  });
  it('handles commands without parameters', () => {
    expect(commandParameters('uptime')).toEqual([]);
    expect(fillCommandParameters('uptime', {})).toBe('uptime');
  });
});
