"""Runs one command under a pseudo-terminal and types answers into it.

Usage: python3 pty_run.py <spec.json>. The spec holds argv, cwd, env, answers, report and
timeoutSeconds. Each answer is typed after its prompt has appeared: after the text of its
`after` is printed or, without one, after new output, and then after a short quiet spell. The
terminal's output goes to stdout; the command's exit code, or what went wrong, to `report`.
"""

import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

QUIET_SECONDS = 0.8


def main() -> None:
    with open(sys.argv[1], encoding="utf-8") as spec_file:
        spec = json.load(spec_file)

    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(spec["cwd"])
        os.execve(spec["argv"][0], spec["argv"], spec["env"])

    # Wide enough that no prompt wraps.
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 60, 1000, 0, 0))

    deadline = time.time() + spec["timeoutSeconds"]
    answers = list(spec["answers"])
    output = b""
    seen = 0  # where the output after the last answer starts
    last_output = time.time()
    error = None

    while True:
        if time.time() > deadline:
            waiting = answers[0].get("after") if answers else "the command to exit"
            error = "timed out waiting for " + str(waiting or "a prompt")
            os.kill(pid, signal.SIGKILL)
            break
        ready, _, _ = select.select([fd], [], [], 0.05)
        if ready:
            try:
                chunk = os.read(fd, 65536)
            except OSError:  # Linux: the terminal closed
                chunk = b""
            if not chunk:
                break
            output += chunk
            last_output = time.time()
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
            continue
        if answers and time.time() - last_output >= QUIET_SECONDS:
            after = answers[0].get("after")
            fresh = output[seen:]
            appeared = after.encode("utf-8") in fresh if after else bool(fresh.strip())
            if appeared:
                seen = len(output)
                os.write(fd, answers.pop(0)["type"].encode("utf-8"))
                last_output = time.time()

    _, status = os.waitpid(pid, 0)
    exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)
    if error is None and answers:
        error = "the command exited (code %d) before %d answer(s) were typed" % (
            exit_code,
            len(answers),
        )
    with open(spec["report"], "w", encoding="utf-8") as report_file:
        json.dump({"exitCode": exit_code, "error": error}, report_file)


main()
