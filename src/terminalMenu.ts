export interface TerminalContextSnapshot {
  selection: string;
  connected: boolean;
  canScrollBottom: boolean;
}

export interface TerminalMenuState {
  copyDisabled: boolean;
  copyTitle: string;
  pasteDisabled: boolean;
  pasteTitle: string;
  scrollBottomDisabled: boolean;
  scrollBottomTitle: string;
}

export function terminalMenuState(snapshot: TerminalContextSnapshot, mac = false): TerminalMenuState {
  const modifier = mac ? '⌘' : 'Ctrl';
  return {
    copyDisabled: !snapshot.selection,
    copyTitle: snapshot.selection ? `复制选中的终端内容（${modifier}${mac ? '' : '+Shift'}+C）` : '请先在终端中选择文本',
    pasteDisabled: !snapshot.connected,
    pasteTitle: snapshot.connected ? `从剪贴板粘贴到当前终端（${modifier}${mac ? '' : '+Shift'}+V）` : '连接服务器后可粘贴到终端',
    scrollBottomDisabled: !snapshot.canScrollBottom,
    scrollBottomTitle: snapshot.canScrollBottom ? '滚动到最新终端输出' : '已在终端底部',
  };
}

export function searchSeedFromSelection(selection: string): string | undefined {
  if (!selection || selection.length > 200 || /[\r\n]/.test(selection)) return undefined;
  return selection;
}

export function shouldConfirmMultilinePaste(text: string, confirmMultilinePaste: boolean): boolean {
  return Boolean(confirmMultilinePaste && text && /[\r\n]/.test(text));
}

export function multilinePastePrompt(text: string): string {
  return `向当前终端粘贴多行文本？请核对内容，粘贴可能执行命令。\n\n${text.slice(0, 1500)}${text.length > 1500 ? '\n…' : ''}`;
}
