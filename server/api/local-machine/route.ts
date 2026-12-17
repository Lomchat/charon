import { requireApiSession } from '@/lib/server/session';
import { getLocalMachine, localCandidates, localUnavailableReason } from '@/lib/server/agent/localMachine';
import type { LocalMachineInfo } from '@/lib/types/api';

// GET /api/local-machine — can this hub's own computer be a machine (§14.139):
// the row that already is it, or the SSH rows that look like it (the switch
// itself is PATCH /api/vps/[id] { transport: 'local' }, which proves it).
export async function GET() {
  const s = await requireApiSession();
  if (s instanceof Response) return s;
  const info: LocalMachineInfo = {
    unavailable: localUnavailableReason(),
    machineId: getLocalMachine()?.id ?? null,
    candidates: localCandidates(),
  };
  return Response.json(info);
}
