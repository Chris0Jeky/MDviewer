import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(
    0,
    os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        "..",
        "scripts",
        "agent_hooks",
    ),
)
import pre_tool_use


class RestoreChainTest(unittest.TestCase):
    def test_destructive_restore_followed_by_staged_restore_is_blocked(self):
        payload = '{"tool_name": "Bash", "tool_input": {"command": "git restore src/a.py && git restore --staged b.py"}}'
        with mock.patch.object(sys, 'stdin', io.StringIO(payload)), \
             mock.patch.object(sys, 'stderr', io.StringIO()), \
             mock.patch.object(pre_tool_use, '_current_branch', return_value='main'):
            self.assertEqual(pre_tool_use.main(), 2)


if __name__ == '__main__':
    unittest.main()
