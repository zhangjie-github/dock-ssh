export function isMacPlatform(platform = document.documentElement.dataset.platform): boolean {
  return platform === 'darwin';
}

export function primaryModifier(event: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey'>, platform?: string): boolean {
  return isMacPlatform(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey;
}

export function shortcutLabel(keys: string, platform = document.documentElement.dataset.platform): string {
  return isMacPlatform(platform) ? keys.replace(/Ctrl/g, '⌘') : keys;
}
