"""Run after bun run build with python3 tests/integration/terminal.py (macOS/Linux)."""

import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess
import tempfile
import termios
import time

BINARY = Path(__file__).resolve().parents[2] / "bin/dex"
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def session(home, args, width, height, steps):
    """Send real keystrokes. Wait for the corresponding output before advancing."""
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", height, width, 0, 0))
    env = {
        "PATH": os.environ["PATH"],
        "HOME": home,
        "DEX_DATA_DIR": str(Path(home) / ".dex"),
        "TERM": "xterm-256color",
    }
    child = subprocess.Popen(
        [BINARY, *args],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        cwd=home,
        start_new_session=True,
    )
    os.close(slave)
    try:
        for keys, expected in steps:
            if keys:
                # Allow Ink to register the input listener after painting a frame.
                time.sleep(0.08)
                os.write(master, keys.encode())
            output = bytearray()
            end = time.monotonic() + 15
            while time.monotonic() < end:
                if not select.select([master], [], [], 0.25)[0]:
                    continue
                data = os.read(master, 8192)
                if not data:
                    raise AssertionError(f"Exited while waiting for {expected}")
                output.extend(data)
                screen = ANSI.sub("", output.decode(errors="ignore"))
                if expected in screen:
                    break
            else:
                raise AssertionError(f"{width}x{height}: missing {expected!r}")

        time.sleep(0.2)
        os.write(master, b"\x03")
        # Drain the final frame and alternate-screen restoration before waiting.
        end = time.monotonic() + 6
        while time.monotonic() < end and child.poll() is None:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    if not os.read(master, 8192):
                        break
                except OSError:
                    break
        if child.wait(4) != 0:
            raise AssertionError(f"Exit status {child.returncode}")
        print(f"Passed {width}x{height} dex {' '.join(args)}")
    finally:
        os.close(master)
        if child.poll() is None:
            child.kill()
            child.wait(4)


def seed(home):
    directory = Path(home) / ".codex/sessions/2026/01/01"
    directory.mkdir(parents=True)
    for i, title in enumerate(["apple one", "apple two", "banana three", "apple four"]):
        uid = f"00000000-0000-4000-8000-00000000000{i}"
        timestamp = f"2026-01-0{i+1}T00:00:00Z"
        cwd = "/work/other" if i == 3 else "/work/orchard"
        records = [dict(type="session_meta", payload=dict(id=uid, cwd=cwd))]
        for role, text in [("user", title), ("assistant", "acknowledged")]:
            content = [
                dict(type="input_text" if role == "user" else "output_text", text=text)
            ]
            payload = dict(type="message", role=role, content=content)
            records.append(dict(type="response_item", payload=payload))
        rollout = directory / f"rollout-2026-01-01T00-00-00-{uid}.jsonl"
        rollout.write_text(
            "".join(json.dumps(dict(x, timestamp=timestamp)) + "\n" for x in records)
        )


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home:
        seed(home)
        session(
            home,
            [],
            80,
            24,
            [("", "Type to search"), ("apple", "apple"), ("\r", "3 results")],
        )
        session(
            home,
            [],
            40,
            13,
            [
                ("", "Synced"),
                ("sql", "sql"),
                ("\x15", "recent"),
                ("?", "Any key to close"),
                (" ", "recent"),
                ("\x1b[200~apple\x1b[201~", "apple"),
                ("\r", "3 results"),
                ("\r", "Match 1"),
                ("\r", "user"),
                ("\r", "apple"),
            ],
        )
        session(
            home,
            ["list", "--project", "orchard", "--offset", "2"],
            80,
            24,
            [("", "apple one")],
        )
        session(
            home,
            ["search", "apple", "--project", "orchard"],
            80,
            24,
            [("", "2 conversations")],
        )
