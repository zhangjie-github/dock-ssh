/** Prepare one POSIX shell command for the user to review in the command editor. */
export function buildRemoteCdCommand(remotePath: string): string {
  if (typeof remotePath !== 'string' || !remotePath.startsWith('/') || remotePath.length > 32768) {
    throw new Error('只能为绝对远程路径生成目录切换命令。');
  }
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(remotePath)) {
    throw new Error('路径包含终端控制字符，无法安全生成命令。');
  }
  return `cd -- '${remotePath.replace(/'/g, "'\\''")}'`;
}
