import io
import os
import sys
import tempfile
import unittest
from unittest import mock

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(_REPO_ROOT, 'scripts', 'agent_hooks'))
import post_tool_failure as ptf


class TestNonDictPayload(unittest.TestCase):
    def setUp(self):
        self.old = os.getcwd()
        self.tmp = tempfile.TemporaryDirectory()
        os.chdir(self.tmp.name)

    def tearDown(self):
        os.chdir(self.old)
        self.tmp.cleanup()

    def test_list_payload_does_not_raise(self):
        with mock.patch.object(sys, 'stdin', io.StringIO('[1, 2]')):
            self.assertEqual(ptf.main(), 0)

    def test_string_tool_input_does_not_raise(self):
        with mock.patch.object(sys, 'stdin', io.StringIO('{"tool_name": "Bash", "tool_input": "ls", "error": "boom"}')):
            self.assertEqual(ptf.main(), 0)


if __name__ == '__main__':
    unittest.main()
