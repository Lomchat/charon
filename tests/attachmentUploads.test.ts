import { beforeEach, describe, expect, it, vi } from 'vitest';

// §14.73: a message sent while its files travel is ARMED — it leaves by itself.
// Too early, twice, or under a permission card that came up since (which a
// send denies, §14.18): each is a message doing what the user never asked.
type Pending = { file: File; land: () => void; fail: () => void };
const net = vi.hoisted(() => ({
  uploads: [] as any[], sendInput: vi.fn(async (..._args: any[]) => ({ ok: true })), gates: [] as any[], onSummary: () => {},
}));
vi.mock('@/lib/api', () => ({
  api: {
    reserveSessionAttachments: async (_id: string, files: { name: string }[]) =>
      ({ files: files.map((f) => ({ id: `id-${f.name}`, name: f.name, remotePath: `/w/.charon/uploads/${f.name}` })) }),
    deleteSessionAttachment: async () => ({ ok: true }),
  },
  sessionApi: { sendInput: net.sendInput },
}));
vi.mock('@/app/attachmentTransfer', () => ({
  transferAttachment: (_id: string, file: File, r: { id: string }) => new Promise((resolve, reject) => {
    net.uploads.push({ file, land: () => resolve({ id: r.id }), fail: () => reject(new Error('ssh')) });
  }),
}));
vi.mock('@/app/sync/summaryStore', () => ({
  getSummary: () => ({ gates: net.gates }), subscribeSummaries: (cb: () => void) => { net.onSummary = cb; return () => {}; },
}));
vi.mock('@/app/sync/transcriptReducer', () => ({ newClientMessageId: () => 'cid' }));

const up = await import('@/app/attachmentUploads');
const drafts = await import('@/app/inputDraftStore');
const tick = () => new Promise((r) => setTimeout(r, 0));
const pending = (): Pending => net.uploads.shift();
const arm = (sid: string, permissionId: string | null = null) =>
  up.armSend(sid, { now: false, permissionId, needsComposer: false, prepare: (text) => ({ text }) });
/** Drops `names` in the message, as the composer does. */
async function drop(sid: string, ...names: string[]) {
  up.attachFiles(sid, 'v', names.map((n) => new File(['x'], n)), (p) => drafts.setDraft(sid, `${drafts.getDraft(sid)}${p} `));
  await tick();
}

beforeEach(() => { net.uploads.length = 0; net.gates = []; net.sendInput.mockClear(); });

describe('a message armed behind its files', () => {
  it('leaves once, when the last file is there — with no composer on screen', async () => {
    await drop('s1', 'a.png', 'b.png');
    arm('s1');
    pending().land(); await tick();
    expect(net.sendInput).not.toHaveBeenCalled();
    pending().land(); await tick();
    expect(net.sendInput).toHaveBeenCalledTimes(1);
    expect(net.sendInput.mock.calls[0].slice(0, 2)).toEqual(['s1', '/w/.charon/uploads/a.png /w/.charon/uploads/b.png']);
    expect(drafts.getDraft('s1')).toBe('');
  });

  it('stays in its box when a file fails; a file taken out of the text holds nothing', async () => {
    await drop('s2', 'a.png');
    arm('s2');
    pending().fail(); await tick();
    expect(net.sendInput).not.toHaveBeenCalled();
    expect(drafts.getDraft('s2')).toContain('a.png');
    drafts.setDraft('s2', 'never mind the picture');
    arm('s2');
    expect(net.sendInput).toHaveBeenCalledTimes(1);
  });

  it('never answers a permission card that came up after Enter', async () => {
    const deliver = vi.fn();
    const off = up.registerComposer('s3', deliver);
    await drop('s3', 'a.png');
    arm('s3');
    net.gates = [{ id: 'perm', blocking: true }];
    pending().land(); await tick();
    expect(deliver).not.toHaveBeenCalled();
    net.gates = []; net.onSummary(); await tick();
    expect(deliver).toHaveBeenCalledExactlyOnceWith({ now: false, declines: false });
    // Written UNDER the card: that one it does deny.
    net.gates = [{ id: 'perm2', blocking: true }];
    arm('s3', 'perm2');
    expect(deliver).toHaveBeenLastCalledWith({ now: false, declines: true });
    off();
  });

  it('a.png is not named by a.png.zip', () => {
    expect(up.namesPath('see /w/a.png.zip', '/w/a.png')).toBe(false);
    expect(up.namesPath('see /w/a.png.zip and /w/a.png.', '/w/a.png')).toBe(true);
  });
});
