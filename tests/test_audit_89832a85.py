import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'scripts', 'agent_hooks'))
import post_tool_failure as ptf


class TestKeyLeak(unittest.TestCase):
    def setUp(self):
        self.old = os.getcwd()
        self.tmp = tempfile.TemporaryDirectory()
        os.chdir(self.tmp.name)

    def tearDown(self):
        os.chdir(self.old)
        self.tmp.cleanup()

    def test_long_private_key_is_redacted(self):
        key = '-----BEGIN PRIVATE KEY-----\n' + 'Q' * 2000 + '\n-----END PRIVATE KEY-----'
        payload = {'tool_name': 'Bash', 'tool_input': {'command': 'cat k'}, 'tool_response': {'stdout': key}}
        with mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(payload))):
            self.assertEqual(ptf.main(), 0)
        with open(ptf.AUTOLOG, encoding='utf-8') as fh:
            rec = json.loads(fh.readline())
        self.assertNotIn('QQQQQQQQQQ', rec['failure'])


if __name__ == '__main__':
    unittest.main()
