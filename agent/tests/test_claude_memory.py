import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from charon_agent import claude_memory as cm


class ClaudeMemoryTest(unittest.TestCase):
    """The folder must be the CLI's own (a worktree shares its main checkout's
    memory), and forget must delete only one note of THAT folder, keeping the
    index consistent: anything else loses the user's notes."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self.tmp.name)
        self.config = os.path.join(self.root, 'home', '.claude')
        os.makedirs(self.config)
        patcher = mock.patch.object(cm, '_config_dir', lambda account: self.config)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)

    def _repo_with_worktree(self):
        main = os.path.join(self.root, 'src', 'my.app')
        os.makedirs(os.path.join(main, '.git', 'worktrees', 'feat'))
        with open(os.path.join(main, '.git', 'worktrees', 'feat', 'commondir'), 'w') as f:
            f.write('../..\n')
        wt = os.path.join(self.root, 'wt', 'feat')
        os.makedirs(os.path.join(wt, 'sub'))
        with open(os.path.join(wt, '.git'), 'w') as f:
            f.write(f"gitdir: {os.path.join(main, '.git', 'worktrees', 'feat')}\n")
        return main, wt

    def test_folder_is_the_main_checkouts(self):
        main, wt = self._repo_with_worktree()
        where = cm.locate(os.path.join(wt, 'sub'))
        key = main.replace('/', '-').replace('.', '-').replace('_', '-')
        self.assertEqual(where['project'], main)
        self.assertEqual(where['dir'], os.path.join(self.config, 'projects', key, 'memory'))

    def test_forget_deletes_one_note_and_its_index_line(self):
        main, _ = self._repo_with_worktree()
        mem = cm.locate(main)['real_dir']
        os.makedirs(mem)
        notes = {'a.md': '---\nname: a\n---\nA', 'b.md': 'B'}
        for name, body in notes.items():
            with open(os.path.join(mem, name), 'w') as f:
                f.write(body)
        index = '- [A](a.md) — first\r\n- [B](./b.md) — second\r\n'
        with open(os.path.join(mem, 'MEMORY.md'), 'w', newline='') as f:
            f.write(index)
        outside = os.path.join(self.root, 'outside.md')
        with open(outside, 'w') as f:
            f.write('keep')

        for bad in ('MEMORY.md', '../../outside.md', outside, '.hidden.md', 'a.txt', ''):
            self.assertFalse(cm.forget({'cwd': main, 'file': bad})['ok'], bad)
        self.assertTrue(os.path.exists(outside))

        r = cm.forget({'cwd': main, 'file': 'b.md'})
        self.assertEqual(r, {'ok': True, 'removed_lines': 1})
        self.assertFalse(os.path.exists(os.path.join(mem, 'b.md')))
        self.assertTrue(os.path.exists(os.path.join(mem, 'a.md')))
        with open(os.path.join(mem, 'MEMORY.md'), newline='') as f:
            self.assertEqual(f.read(), '- [A](a.md) — first\r\n')

        listing = cm.listing({'cwd': main})
        self.assertEqual([(n['file'], n['name'], n['in_index']) for n in listing['notes']], [('a.md', 'a', True)])


if __name__ == '__main__':
    unittest.main()
