"""Check the CLI completion definition used by the experiment report."""
import unittest
from analyze import completed_normally


class CompletionTests(unittest.TestCase):
    def test_normal_cli_completion(self):
        self.assertTrue(completed_normally({'timedOut': False, 'launcherExitCode': 0}, [{'reason': {'kind': 'completed'}}]))

    def test_a_final_message_after_the_deadline_stays_censored(self):
        self.assertFalse(completed_normally({'timedOut': True, 'launcherExitCode': 0}, [{'reason': {'kind': 'completed'}}]))

    def test_other_stops_and_failed_launchers_stay_incomplete(self):
        for kind in ['max-tokens', 'error', 'cancelled', 'stop']:
            self.assertFalse(completed_normally({'timedOut': False, 'launcherExitCode': 0}, [{'reason': {'kind': kind}}]))
        self.assertFalse(completed_normally({'timedOut': False, 'launcherExitCode': 1}, [{'reason': {'kind': 'completed'}}]))
        self.assertFalse(completed_normally({'timedOut': False, 'launcherExitCode': 0}, []))


if __name__ == '__main__':
    unittest.main()
