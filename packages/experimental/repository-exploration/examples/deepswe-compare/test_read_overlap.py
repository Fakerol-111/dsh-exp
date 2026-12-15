"""Guard against counting searches, filtered output, and unread source as repeated reads."""
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from read_overlap import audit_reads, repository_path, shell_reads


class ReadAccountingTests(unittest.TestCase):
    def test_literal_ranges_and_pipeline_caps(self):
        self.assertEqual(shell_reads("cd /app && sed -n '10,20p' src/a.py && cat README.md | head -3"),
            [('src/a.py', 10, 20), ('README.md', 1, 3)])
        self.assertEqual(shell_reads("head -n 5 src/a.py", '/app'), [('src/a.py', 1, 5)])

    def test_searches_and_dynamic_commands_do_not_count_whole_files(self):
        for command in ["grep -n example src/a.py", "cat src/a.py | grep example", "cat $SOURCE", "python - <<'PY'\nprint('cat src/a.py')\nPY"]:
            self.assertEqual(shell_reads(command), [])
        self.assertIsNone(repository_path('../../etc/passwd'))
        self.assertIsNone(repository_path('/tmp/script.py'))

    @patch('read_overlap.subprocess.run')
    def test_numbered_actual_output_bounds_the_count_and_stops_at_edits(self, git):
        git.return_value = SimpleNamespace(returncode=0, stdout=b'first\nsecond\nthird\n')
        session = [
            {'type':'tool/call','seq':1,'data':{'callId':'one','name':'read','step':1,'arguments':{'file_path':'/app/src/a.py','limit':100}}},
            {'type':'tool/result','seq':2,'data':{'message':{'toolCallId':'one','content':[{'text':'<content>\n1: first\n2: second\n</content>'}]}}},
            {'type':'tool/call','seq':3,'data':{'callId':'edit','name':'edit','step':2,'arguments':{'file_path':'/app/src/a.py'}}},
            {'type':'tool/call','seq':4,'data':{'callId':'later','name':'read','step':3,'arguments':{'file_path':'/app/src/a.py'}}},
        ]
        result = audit_reads(session, {'selected':[{'path':'src/a.py','startLine':2,'endLine':3}]}, '- src/a.py:1-3\n', Path('/unused'), 'base')
        self.assertEqual(result['verifiedReadLines'], 2)
        self.assertEqual(result['sourceOverlapLines'], 1)
        self.assertEqual(result['outsideHandoffReadLines'], 1)
        self.assertEqual(result['uniqueHintLinesExpanded'], 2)
        self.assertEqual(result['firstPossibleEditSeq'], 3)

    @patch('read_overlap.subprocess.run')
    def test_truncated_or_failed_shell_output_is_not_counted_as_a_complete_read(self, git):
        git.return_value = SimpleNamespace(returncode=0, stdout=b'first\nsecond\nthird\n')
        session = [
            {'type':'tool/call','seq':1,'data':{'callId':'one','name':'bash','step':1,'arguments':{'command':"sed -n '1,3p' src/a.py"}}},
            {'type':'tool/result','seq':2,'data':{'message':{'toolCallId':'one','content':[{'text':'first\n[truncated]'}]}}},
        ]
        result = audit_reads(session, None, '', Path('/unused'), 'base')
        self.assertEqual(result['verifiedReadLines'], 0)
        self.assertEqual(result['unverifiedOperations'], 1)


if __name__ == '__main__':
    unittest.main()
