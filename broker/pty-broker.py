# Purpose: Mediate a private Linux PTY through bounded, generation-checked pipe messages.
import codecs
import ctypes
import fcntl
import struct
import json
import os
import re
import resource
import select
import signal
import sys
import termios
import time
import unicodedata

CUE = re.compile(r"(?:password|passphrase|verification code|one.time|otp|pin|yes/no|continue connecting|[?>:]\s*$)", re.I)


def emit(event):
    sys.stdout.write(json.dumps(event, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def safe(text):
    def graphic(c):
        if c.isascii():
            return c == "\n" or 32 <= ord(c) < 127
        category = unicodedata.category(c)
        return category[0] in "LMNPS" or category == "Zs" or c in "\u200c\u200d"

    return "".join(c if graphic(c) else " " for c in text if c != "\r")


class Broker:
    def __init__(self, config):
        self.config = config
        self.pid = None
        self.fd = None
        self.status = "error"
        self.exit_code = None
        self.cleaned = False
        self.active = None
        self.serial = 0
        self.tail = ""
        self.last_output = time.monotonic()
        self.pending_cue = False
        self.echo = True
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.input_buffer = b""

    def invalidate(self):
        if self.active:
            self.active = None
            emit({"type": "invalidate"})

    def attrs(self):
        return termios.tcgetattr(self.fd)

    def alive(self):
        pid, status = os.waitpid(self.pid, os.WNOHANG)
        if pid:
            self.exit_code = os.waitstatus_to_exitcode(status)
            self.status = "completed" if self.exit_code == 0 else "failed"
            return False
        return True

    def prompt(self, manual=False):
        self.invalidate()
        self.serial += 1
        self.active = (self.serial, float("inf"), self.attrs())
        text = self.tail.rstrip().split("\n")[-1].strip()
        text = text[-256:] if not manual and CUE.search(text) else "Input requested (prompt text unavailable)"
        emit({"type": "prompt", "id": self.serial, "lease": 0, "text": text})
        self.pending_cue = False
        self.tail = ""

    def drain(self):
        # Bound each drain so output floods cannot starve cancellation or deadlines.
        for _ in range(16):
            if not select.select([self.fd], [], [], 0)[0]:
                return
            try:
                chunk = os.read(self.fd, 4096)
            except OSError:
                return
            if not chunk:
                return
            self.invalidate()
            text = safe(self.decoder.decode(chunk))
            emit({"type": "output", "text": text})
            self.tail = (self.tail + text)[-2048:]
            self.last_output = time.monotonic()
            self.pending_cue = bool(CUE.search(self.tail[-256:]))

    def message(self, message):
        kind = message.get("type")
        if kind == "cancel":
            self.status = "cancelled"
            return False
        if kind == "resize":
            rows, columns = message.get("rows"), message.get("columns")
            if isinstance(rows, int) and isinstance(columns, int) and 1 <= rows <= 65535 and 1 <= columns <= 65535:
                fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        elif kind == "raw":
            value = message.get("value")
            if isinstance(value, str) and len(value.encode("utf-8")) <= 4096:
                os.write(self.fd, value.encode("utf-8"))
        elif kind == "manual":
            self.drain()
            self.prompt(manual=True)
        elif kind == "input":
            self.drain()
            active = self.active
            self.invalidate()
            if not active or message.get("id") != active[0]:
                return True
            value = message.get("value", "")
            if not self.alive():
                return False
            if not isinstance(value, str) or len(value.encode("utf-8")) > 1024 or any(ord(c) < 32 or ord(c) == 127 for c in value):
                return True
            # This narrows a race, but cannot prove a program is blocked in read().
            os.write(self.fd, value.encode("utf-8") + b"\n")
            self.tail = ""
            emit({"type": "submitted"})
        return True

    def cleanup(self):
        if self.cleaned:
            return
        self.cleaned = True
        # A second termination must not interrupt escalation and reaping.
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        try:
            self.invalidate()
        except (BrokenPipeError, OSError):
            pass
        if self.pid:
            # A new session/process group catches ordinary shell grandchildren.
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(self.pid, sig)
                except ProcessLookupError:
                    pass
                if sig == signal.SIGTERM:
                    time.sleep(0.1)
            try:
                os.waitpid(self.pid, 0)
            except ChildProcessError:
                pass
        if self.fd is not None:
            os.close(self.fd)

    def run(self):
        import pty

        previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
        try:
            # Ownership must be assigned before a pending SIGTERM can raise SystemExit.
            self.pid, self.fd = pty.fork()
            if self.pid == 0:
                try:
                    signal.signal(signal.SIGTERM, signal.SIG_DFL)
                    signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
                    os.chdir(self.config["cwd"])
                    os.environ["TERM"] = "dumb"
                    os.execvp("bash", ["bash", "--noprofile", "--norc", "-c", self.config["command"]])
                except BaseException:
                    os._exit(127)
            signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
            deadline = time.monotonic() + self.config["timeout"] if self.config["timeout"] else float("inf")
            os.set_blocking(self.fd, False)
            while True:
                if not self.alive():
                    self.drain()
                    break
                now = time.monotonic()
                if now >= deadline:
                    self.status = "timeout"
                    break
                self.drain()
                attrs = self.attrs()
                echo = bool(attrs[3] & termios.ECHO)
                if self.active and attrs != self.active[2]:
                    self.invalidate()
                if echo != self.echo:
                    self.invalidate()
                    self.pending_cue = not echo
                    self.last_output = now
                    self.echo = echo
                if self.pending_cue and not self.active and now - self.last_output >= 0.15:
                    self.prompt()
                ready = select.select([0], [], [], 0.025)[0]
                if ready:
                    chunk = os.read(0, 4096)
                    if not chunk:
                        self.status = "cancelled"
                        break
                    self.input_buffer += chunk
                    if len(self.input_buffer) > 16384:
                        break
                    while b"\n" in self.input_buffer:
                        line, self.input_buffer = self.input_buffer.split(b"\n", 1)
                        if not self.message(json.loads(line)):
                            return
        finally:
            self.cleanup()
            signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)


def main():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    # Linux parent death interrupts the broker so its finally block kills the PTY group.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    parent = os.getppid()
    ctypes.CDLL(None).prctl(1, signal.SIGTERM)
    # Close the race where Pi exits before the parent-death signal is armed.
    if parent == 1 or os.getppid() != parent:
        return
    broker = None
    try:
        line = b""
        while not line.endswith(b"\n"):
            chunk = os.read(0, 1)
            if not chunk or len(line) >= 65536:
                raise ValueError()
            line += chunk
        config = json.loads(line)
        if not 0 <= config["timeout"] <= 3600 or not 0 <= config["lease"] <= 120:
            raise ValueError()
        if not isinstance(config["command"], str) or len(config["command"]) > 8192:
            raise ValueError()
        broker = Broker(config)
        broker.run()
    except BaseException:
        pass
    finally:
        if broker:
            broker.cleanup()
        try:
            emit({"type": "done", "status": broker.status if broker else "error", "exitCode": broker.exit_code if broker else None})
        except BaseException:
            pass


if __name__ == "__main__":
    main()
