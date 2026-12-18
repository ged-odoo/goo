"""goo's log file: everything the server prints to its terminal (stdout and stderr) is
also appended to ``.logs/goo.log`` in the goo checkout (git-ignored), so it can be read
after the fact — by anyone with access to the checkout, agents included."""

import os
import sys
import threading
import time
from typing import IO, Any

LOG_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".logs")
LOG_PATH = os.path.join(LOG_DIR, "goo.log")
MAX_BYTES = 5_000_000


class _Tee:
    """A text stream writing to the terminal stream it wraps and to the log file."""

    def __init__(self, stream: IO[str], log: IO[str], lock: threading.Lock) -> None:
        self._stream = stream
        self._log = log
        self._lock = lock

    def write(self, text: str) -> int:
        with self._lock:
            self._log.write(text)
            self._log.flush()
        return self._stream.write(text)

    def flush(self) -> None:
        self._stream.flush()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)


def tee_output(path: str | None = None) -> None:
    """Append stdout and stderr to ``path`` (default ``LOG_PATH``) from now on, keeping
    them on the terminal. A log over ``MAX_BYTES`` is moved to ``<path>.1`` first (one
    previous log kept)."""
    path = path or LOG_PATH
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path) and os.path.getsize(path) > MAX_BYTES:
        os.replace(path, path + ".1")
    log = open(path, "a", encoding="utf-8", errors="replace")  # noqa: SIM115 — open for the process lifetime
    log.write(
        f"\n===== goo started {time.strftime('%Y-%m-%d %H:%M:%S')} (pid {os.getpid()}) =====\n"
    )
    log.flush()
    lock = threading.Lock()
    sys.stdout = _Tee(sys.stdout, log, lock)  # type: ignore[assignment]
    sys.stderr = _Tee(sys.stderr, log, lock)  # type: ignore[assignment]
