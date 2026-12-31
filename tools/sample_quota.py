"""How finely Google's weekly quota moves: one reading every 30 seconds for 30 minutes.

Run it in the folder of this repository, on the computer where the bot runs, while a big job is running:

    python3 tools/sample_quota.py > ~/family-agy.txt

It uses none of the quota. For another length, add the number of readings and the seconds between them.
"""

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import family_limit as f  # noqa: E402


def main(count=60, pause=30.0):
    for number in range(int(count)):
        if number:
            time.sleep(float(pause))
        try:
            found = {name: left for name, left, _ in f.read_quota()}
        except Exception as error:  # A reading that fails is worth knowing, too.
            found = f"{type(error).__name__}: {error}"
        print(time.strftime("%H:%M:%S"), found, flush=True)


if __name__ == "__main__":
    main(*sys.argv[1:3])
