import type { Vps } from '@/lib/db/schema';

/** The hub's own computer, reached without SSH (§14.139). */
export const isLocalMachine = (v: Pick<Vps, 'transport'>): boolean => v.transport === 'local';

/** Where a machine is, under its name: `root@1.2.3.4:2222`, or this computer. */
export function machineAddress(v: Pick<Vps, 'transport' | 'sshUser' | 'ip' | 'sshPort'>): string {
  if (isLocalMachine(v)) return 'this computer';
  return `${v.sshUser}@${v.ip}${v.sshPort !== 22 ? `:${v.sshPort}` : ''}`;
}
