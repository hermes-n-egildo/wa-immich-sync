import { spawnSync } from 'node:child_process';

/** Give new files in a directory these permissions whatever the umask; false where unsupported. */
export function setDefaultAcl(dir: string): boolean {
  const code = `import os, struct, sys
os.setxattr(sys.argv[1], 'system.posix_acl_default', struct.pack('<I', 2) + b''.join(
  struct.pack('<HHI', tag, perm, 0xffffffff) for tag, perm in [(1, 7), (4, 5), (32, 5)]))`;
  return spawnSync('python3', ['-c', code, dir]).status === 0;
}
