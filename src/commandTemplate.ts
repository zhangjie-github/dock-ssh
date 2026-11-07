const parameterPattern = /\{\{([^{}\r\n]{1,64})\}\}/g;
export function commandParameters(command: string): string[] {
  return [...new Set(Array.from(command.matchAll(parameterPattern), match => match[1].trim()).filter(Boolean))];
}
/** Substitute as literal text; the user reviews the result before sending. */
export function fillCommandParameters(command: string, values: Record<string, string>): string {
  return command.replace(parameterPattern, (original, name: string) => Object.hasOwn(values, name.trim()) ? values[name.trim()] : original);
}
