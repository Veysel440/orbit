// Betik testleri için bash yolu. Windows'ta `spawn("bash")` PATH'ten önce System32'deki WSL bash'ini bulur →
// Git for Windows'un bash'i `git --exec-path`'ten (…/mingw64/libexec/git-core) çözülür.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export function bashPath() {
  if (process.platform !== 'win32') return 'bash';
  const exec = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  for (const rel of ['../../../usr/bin/bash.exe', '../../../bin/bash.exe']) {
    const candidate = resolve(exec, rel);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Git Bash bulunamadı (git --exec-path: ${exec})`);
}
