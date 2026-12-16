import 'server-only';
import { randomBytes } from 'node:crypto';
import { db, vps as vpsTable } from '@/lib/db';
import { getSetting, setSetting, type SettingKey } from '@/lib/server/hub/settings';
import { startInstall } from '@/lib/server/install/installSession';
import { localUnavailableReason, localUser } from './localMachine';
import { LOCAL_TRANSPORT } from './machineTransport.js';

// A hub installed on a personal computer (CHARON_DESKTOP=1, written by the
// installer) starts with that computer as its first machine, its agent already
// installing. Once: deleting the machine later is an answer, not an accident.
const DONE = 'local.first_machine' as SettingKey; // internal marker, not a user setting

export function addFirstMachine(): void {
  if (process.env.CHARON_DESKTOP !== '1' || getSetting(DONE)) return;
  if (!db.select({ id: vpsTable.id }).from(vpsTable).limit(1).get() && !localUnavailableReason()) {
    const id = randomBytes(8).toString('hex');
    db.insert(vpsTable).values({
      id, name: 'This computer', transport: LOCAL_TRANSPORT, ip: 'localhost', sshUser: localUser(), sshPort: 22,
    }).run();
    startInstall(id);
  }
  setSetting(DONE, '1');
}
