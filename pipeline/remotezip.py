"""Read single members of a large remote ZIP via HTTP Range requests,
without downloading the whole archive."""
import io
import time
import urllib.request
import zipfile

UA = {"User-Agent": "retards-cff/1.0"}


def urlopen_retry(req, timeout=60, attempts=6):
    """urlopen with exponential back-off for transient network/proxy errors."""
    for attempt in range(attempts):
        try:
            return urllib.request.urlopen(req, timeout=timeout)
        except Exception:
            if attempt == attempts - 1:
                raise
            time.sleep(min(60, 2 ** attempt))


class HttpFile(io.RawIOBase):
    def __init__(self, url):
        self.url = url
        self.pos = 0
        req = urllib.request.Request(url, method="HEAD", headers=UA)
        with urlopen_retry(req) as r:
            self.size = int(r.headers["Content-Length"])

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, offset, whence=0):
        if whence == 0:
            self.pos = offset
        elif whence == 1:
            self.pos += offset
        else:
            self.pos = self.size + offset
        return self.pos

    def _get(self, start, end):
        headers = dict(UA, Range=f"bytes={start}-{end}")
        attempts = 14  # ~8 minutes of patience for transient network/proxy errors
        for attempt in range(attempts):
            try:
                req = urllib.request.Request(self.url, headers=headers)
                with urllib.request.urlopen(req, timeout=120) as r:
                    if r.status != 206:  # server ignored Range: never read the whole file
                        raise IOError(f"HTTP {r.status} instead of 206 for a range request")
                    data = r.read()
                if len(data) != end - start + 1:
                    raise IOError(f"short read {len(data)} != {end - start + 1}")
                return data
            except Exception:
                if attempt == attempts - 1:
                    raise
                time.sleep(min(60, 2 ** attempt))

    def readinto(self, b):
        n = len(b)
        if n == 0 or self.pos >= self.size:
            return 0
        end = min(self.pos + n, self.size) - 1
        data = self._get(self.pos, end)
        b[: len(data)] = data
        self.pos += len(data)
        return len(data)


def open_remote_zip(url, buffer_size=8 << 20):
    return zipfile.ZipFile(io.BufferedReader(HttpFile(url), buffer_size=buffer_size))


class _FunzipStream(io.RawIOBase):
    """Decompressed bytes of one member; close() raises if the download failed,
    funzip reported an error (it checks the CRC) or the size is wrong, so a
    truncated day is never saved as if it were complete."""

    def __init__(self, proc, thread, errors, expected):
        self.proc, self.thread, self.errors, self.expected = proc, thread, errors, expected
        self.count = 0

    def readable(self):
        return True

    def readinto(self, b):
        n = self.proc.stdout.readinto(b)
        self.count += n or 0
        return n

    def close(self):
        if self.closed:
            return
        self.proc.stdout.close()
        self.thread.join()
        rc = self.proc.wait()
        super().close()
        if self.errors:
            raise IOError(f"download failed: {self.errors[0]!r}")
        if rc != 0:
            raise IOError(f"funzip exited with {rc}")
        if self.count != self.expected:
            raise IOError(f"decompressed {self.count} bytes, expected {self.expected}")


def open_member_via_funzip(url, info):
    """Stream one member through Info-ZIP `funzip` (binary file object).

    Python's zipfile cannot decompress Deflate64 (method 9), which some archive
    months use; funzip can, and only needs the member's local header + data,
    so we fetch just that byte range."""
    import shutil
    import struct
    import subprocess
    import threading

    if not shutil.which("funzip"):
        raise RuntimeError("Deflate64 member: install unzip (provides funzip)")
    req = urllib.request.Request(url, headers=dict(
        UA, Range=f"bytes={info.header_offset}-{info.header_offset + 29}"))
    with urlopen_retry(req) as r:
        head = r.read()
    if head[:4] != b"PK\x03\x04":
        raise IOError("unexpected local header")
    nlen, elen = struct.unpack("<HH", head[26:30])
    end = info.header_offset + 30 + nlen + elen + info.compress_size - 1
    proc = subprocess.Popen(["funzip"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    errors = []

    def feed():
        try:
            req = urllib.request.Request(url, headers=dict(UA, Range=f"bytes={info.header_offset}-{end}"))
            with urlopen_retry(req, timeout=300) as r:
                if r.status != 206:
                    raise IOError(f"HTTP {r.status} instead of 206")
                while True:
                    chunk = r.read(1 << 20)
                    if not chunk:
                        break
                    proc.stdin.write(chunk)
        except Exception as e:  # noqa: BLE001 — reported by close()
            errors.append(e)
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    thread = threading.Thread(target=feed, daemon=True)
    thread.start()
    return io.BufferedReader(_FunzipStream(proc, thread, errors, info.file_size), 1 << 20)
