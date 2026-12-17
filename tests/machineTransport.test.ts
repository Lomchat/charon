import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { machineCommand } from '../lib/server/agent/machineTransport.js';

// §14.139: what reaches a session through a local machine is whatever this
// shell carries, so a hub secret in it would be readable by any tool it runs.
describe('machineCommand', () => {
  it('runs the same command here, without the hub\'s secrets', () => {
    process.env.MASTER_PASSWORD = 'do-not-leak-me';
    process.env.CHARON_API_TOKEN = 'nor-me';
    try {
      const run = machineCommand({ transport: 'local' }, ['-p', '22', '--', 'me@host', 'env; echo "args: $(printf %s "a b")"'], {});
      const out = spawnSync(run.file, run.args, { ...run.options, encoding: 'utf8' }).stdout;
      expect(out).toContain('args: a b');
      expect(out).toMatch(/^HOME=/m);
      expect(out).not.toMatch(/do-not-leak-me|nor-me/);
    } finally { delete process.env.MASTER_PASSWORD; delete process.env.CHARON_API_TOKEN; }
  });

  it('leaves a machine on SSH exactly as it was', () => {
    const args = ['-p', '22', '--', 'me@host', 'true'];
    const options = { stdio: 'ignore' as const };
    expect(machineCommand({ transport: 'ssh' }, args, options)).toEqual({ file: 'ssh', args, options });
  });
});
