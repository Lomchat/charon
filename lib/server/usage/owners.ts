import 'server-only';
import { createHash } from 'node:crypto';
import { listAccountRows, openSecret, type AccountRow, type CodexSecret } from '@/lib/server/accounts/store';

/** The tag a request or a gauge carries for a login: what the agent can read in
 *  a transcript (usage_scan.py § claude_owner, codex_owner), so an account
 *  signed out and in again keeps its history. Null = it cannot be told. */
export function ownerTag(row: Pick<AccountRow, 'provider' | 'accountKey' | 'credentials'>): string | null {
  if (row.provider !== 'codex') return row.accountKey ?? null;
  try {
    const id = openSecret<CodexSecret>(row).accountId;
    return id ? `codex:${createHash('sha256').update(id).digest('hex').slice(0, 32)}` : null;
  } catch { return null; }
}

/** Requests billed to a custom endpoint's own key, whatever login ran them. */
export const ENDPOINT_OWNER = 'endpoint';

export function accountTags(): Array<{ row: AccountRow; tag: string | null }> {
  return listAccountRows().map((row) => ({ row, tag: ownerTag(row) }));
}
