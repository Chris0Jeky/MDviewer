import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'scripts', 'agent_hooks'))
import pre_tool_use


class FailOpenTest(unittest.TestCase):
    def run_main(self, text):
        with mock.patch.object(sys, 'stdin', io.StringIO(text)), \
             mock.patch.object(sys, 'stderr', io.StringIO()), \
             mock.patch.object(pre_tool_use, '_current_branch', return_value='feature'):
            return pre_tool_use.main()

    def test_list_payload_fails_open(self):
        self.assertEqual(self.run_main('[]'), 0)

    def test_string_tool_input_fails_open(self):
        self.assertEqual(self.run_main('{"tool_name": "Bash", "tool_input": "ls"}'), 0)

    def test_non_string_command_fails_open(self):
        self.assertEqual(self.run_main('{"tool_name": "Bash", "tool_input": {"command": 42}}'), 0)


if __name__ == '__main__':
    unittest.main()
