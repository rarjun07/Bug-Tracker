"""Run the opt-in suite with a hard process deadline. Invoke with the project venv."""

import os
from pathlib import Path
import signal
import subprocess
import sys


def main():
    root = Path(__file__).resolve().parents[3]
    env = os.environ.copy()
    env["BUG_TRACKER_POSTGRES_TESTS"] = "1"
    env["PYTHONPATH"] = str(root / "backend")
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    target = str(Path(__file__).with_name("test_project_concurrency.py"))
    if sys.argv[1:] not in ([], ["--role-diagnostic"]):
        print("Usage: run_concurrency.py [--role-diagnostic]", file=sys.stderr)
        return 2
    if sys.argv[1:]:
        target += "::test_membership_changes_recheck_state[role]"
    command = [sys.executable, "-m", "pytest", "--noconftest", "-p", "no:cacheprovider",
               "--tb=no", target, "-v"]
    if sys.argv[1:]:
        command.extend(["-s"])
        env["PYTHONUNBUFFERED"] = "1"
    # A separate process group bounds even a stuck HTTP worker or executor shutdown.
    process = subprocess.Popen(command, cwd=root, env=env, start_new_session=True)
    try:
        return process.wait(timeout=600)
    except (subprocess.TimeoutExpired, KeyboardInterrupt):
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        print("Suite stopped. Review test-owned records if teardown did not complete.", file=sys.stderr)
        return 124


if __name__ == "__main__":
    sys.exit(main())
