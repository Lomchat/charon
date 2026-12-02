import { describe, expect, it } from 'vitest';
import { fileTabAbs, fileTabLocation, fileTabRef } from '@/app/fileTabRef';

// A file tab outside its group's folder (§14.78, app/fileTabRef.ts) packs its
// root into `ref`. The editor reads AND SAVES `root + path`: a wrong split
// writes a file nobody opened.

describe('file tab ref', () => {
  it('round-trips every shape to the same absolute file', () => {
    const cases: Array<[group: string, abs: string, root: string | null, ref: string, at: [string, string]]> = [
      ['/srv/charon', '/srv/charon/app/x.ts', null, 'app/x.ts', ['/srv/charon', 'app/x.ts']],
      ['/srv/charon/', '/srv/charon/x.md', null, 'x.md', ['/srv/charon/', 'x.md']],
      ['/srv/charon', '/srv/maths/docs/a.md', '/srv/maths', '/srv/maths//docs/a.md', ['/srv/maths', 'docs/a.md']],
      // A root that does not hold the file is ignored: its own folder.
      ['/srv/charon', '/srv/maths/a.md', '/etc', '/srv/maths//a.md', ['/srv/maths', 'a.md']],
      // A sibling whose name starts like the group is not inside it.
      ['/srv/a', '/srv/abc/x', null, '/srv/abc//x', ['/srv/abc', 'x']],
      ['/srv/charon', '/etc/hosts', '/', '//etc/hosts', ['/', 'etc/hosts']],
      ['/srv/charon', '~/notes.md', null, '~//notes.md', ['~', 'notes.md']],
    ];
    for (const [group, abs, root, ref, [r, p]] of cases) {
      expect(fileTabRef(group, abs, root)).toBe(ref);
      expect(fileTabLocation({ path: group, ref })).toEqual({ root: r, path: p });
      expect(fileTabAbs({ path: group, ref })).toBe(abs);
    }
  });
});
