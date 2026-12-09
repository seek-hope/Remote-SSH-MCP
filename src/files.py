"""One-shot remote file operations (Python 3.9+, no installed agent)."""
import errno
import hashlib
import io
import json
import os
import stat
import sys
import tempfile

MAX_EDIT_BYTES = 4 * 1024 * 1024
MAX_READ_BYTES = 1024 * 1024
DEFAULT_READ_BYTES = 128 * 1024
DEFAULT_READ_LINES = 500
MAX_READ_LINES = 2000
# Files up to this size also report an exact total line count. Larger files
# only return the requested window, so paging does not rescan the whole file.
TOTAL_LINES_SCAN_BYTES = 8 * 1024 * 1024
ERROR_MARK = '__REMOTE_SSH_ERROR__'
# Set immediately before os.replace: from then on the new content is visible
# and a failure can no longer be reported as "nothing changed".
PROGRESS = {'committed': False}


class HelperError(Exception):
    """A failure with a stable code for the MCP process."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def error_code(error):
    if isinstance(error, HelperError):
        return error.code
    if isinstance(error, FileNotFoundError):
        return 'FILE_NOT_FOUND'
    if isinstance(error, PermissionError):
        return 'PERMISSION_DENIED'
    if isinstance(error, OSError):
        return 'IO_ERROR'
    return 'REMOTE_HELPER_FAILED'


def text_error(message):
    """Invalid UTF-8 or NUL bytes: not a file this tool can read or edit."""
    return HelperError('FILE_NOT_UTF8', message)


def fingerprint(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def atomic_write(path, source, size, digest=None, expected=None):
    """Verify the entire input before replacing; a valid prefix is not success.

    Symlinks are followed: the target file is replaced and the link stays a
    link. An existing non-regular target (FIFO, device, directory) is refused.
    New files stay private (0600). Existing ordinary permission bits are
    preserved, but setuid/setgid and file capabilities are cleared on
    replacement; failures to preserve the remaining metadata are fatal. This
    is atomic replacement, not a filesystem lock or a promise of durability
    across power loss.
    """
    # Non-strict realpath would silently collapse an unresolvable component before /../.
    # Require the prefix through the last '..' to resolve before creating a missing suffix.
    prefix, dotdot, _ = path.rpartition('/../')
    if dotdot:
        os.stat(prefix + '/..')
    path = os.path.realpath(path)
    parent = os.path.dirname(path)
    # Create missing parents one component at a time and chmod each: makedirs'
    # umask-masked intermediate modes can be 0000 under a restrictive umask.
    missing = []
    current = parent
    while True:
        try:
            info = os.stat(current)
            if not stat.S_ISDIR(info.st_mode):
                raise HelperError('NOT_A_FILE', '%s is not a directory' % current)
            break
        except FileNotFoundError:
            missing.append(current)
            upper = os.path.dirname(current)
            if upper == current:
                raise
            current = upper
    for directory in reversed(missing):
        try:
            os.mkdir(directory, 0o700)
        except FileExistsError:
            if not os.path.isdir(directory):
                raise HelperError('NOT_A_FILE', '%s is not a directory' % directory)
            # Another creator won the race: this directory is not ours, so its
            # permissions and other metadata must remain untouched.
            continue
        os.chmod(directory, 0o700)
    try:
        existing = os.stat(path)
    except FileNotFoundError:
        existing = None
    if existing is not None and not stat.S_ISREG(existing.st_mode):
        raise HelperError('NOT_A_FILE', 'refusing to replace a non-regular file')
    if existing is not None and existing.st_nlink > 1:
        raise HelperError('HARD_LINKED', 'refusing to atomically replace a hard-linked file (st_nlink > 1); edit it in place with ssh_bash')
    existing_mode = stat.S_IMODE(existing.st_mode) if existing is not None else None
    xattrs = []
    if existing is not None and hasattr(os, 'listxattr'):
        try:
            names = os.listxattr(path)
        except OSError as error:
            if error.errno not in (errno.EOPNOTSUPP, errno.ENOTSUP, errno.ENOSYS):
                raise HelperError('METADATA_PRESERVATION_FAILED', 'cannot inspect existing file metadata: %s' % error) from None
            names = []
        for name in names:
            # Do not preserve privilege-granting file capabilities on modified content.
            if name == 'security.capability':
                continue
            try:
                xattrs.append((name, os.getxattr(path, name)))
            except OSError as error:
                raise HelperError('METADATA_PRESERVATION_FAILED', 'cannot inspect existing file metadata: %s' % error) from None
    fd, tmp = tempfile.mkstemp(prefix='.remote-ssh-tmp-', dir=parent)
    try:
        with os.fdopen(fd, 'wb') as output:
            if existing_mode is None:
                # mkstemp's 0600 is masked by the process umask; an explicit
                # fchmod makes the documented new-file mode independent of it.
                os.fchmod(output.fileno(), 0o600)
            received = 0
            checksum = hashlib.sha256()
            while True:
                chunk = source.read(min(65536, size - received + 1))
                if not chunk:
                    break
                received += len(chunk)
                if received > size:
                    raise HelperError('UPLOAD_INTEGRITY', 'upload integrity check failed: too many bytes')
                checksum.update(chunk)
                output.write(chunk)
            if received != size or (digest is not None and checksum.hexdigest() != digest):
                raise HelperError('UPLOAD_INTEGRITY', 'upload integrity check failed: byte count or SHA-256 differs')
            if existing_mode is not None:
                tmp_stat = os.fstat(output.fileno())
                if (existing.st_uid, existing.st_gid) != (tmp_stat.st_uid, tmp_stat.st_gid):
                    try:
                        os.fchown(output.fileno(), existing.st_uid, existing.st_gid)
                    except OSError as error:
                        raise HelperError('METADATA_PRESERVATION_FAILED', 'cannot preserve file owner/group: %s' % error) from None
                # An atomic replacement must not preserve privilege-changing
                # bits on modified content; retain all ordinary mode bits.
                os.fchmod(output.fileno(), existing_mode & ~(stat.S_ISUID | stat.S_ISGID))
                for name, value in xattrs:
                    # A same-directory temporary file often inherits the same
                    # SELinux/default label; only copy when the value differs,
                    # so editing remains usable where labels are not settable.
                    try:
                        current = os.getxattr(output.fileno(), name)
                    except OSError:
                        current = None
                    if current == value:
                        continue
                    try:
                        os.setxattr(output.fileno(), name, value)
                    except OSError as error:
                        raise HelperError('METADATA_PRESERVATION_FAILED', 'cannot preserve file metadata %s: %s' % (name, error)) from None
        # Check after writing and closing the temporary file, immediately
        # before replacing. Non-cooperating writers can still race this check.
        if expected is not None:
            try:
                current = fingerprint(os.stat(path))
            except FileNotFoundError:
                current = None
            if current != expected:
                raise HelperError('STALE_EDIT', 'file changed during edit; re-read the file and reconcile before retrying')
        PROGRESS['committed'] = True
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def open_regular(path):
    """Open a regular file without blocking on a FIFO/device.

    O_NONBLOCK makes a writerless FIFO open return immediately; fstat then
    rejects anything that is not a regular file. This closes the stat/open
    race where a path is swapped for a FIFO after the check. The returned
    file object owns the descriptor.
    """
    flags = os.O_RDONLY | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NONBLOCK', 0)
    fd = os.open(path, flags)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise HelperError('NOT_A_FILE', 'not a regular file')
        return os.fdopen(fd, 'rb'), info
    except BaseException:
        os.close(fd)
        raise


def read_window(path, offset, limit, max_bytes=DEFAULT_READ_BYTES):
    if offset < 1 or not 1 <= limit <= MAX_READ_LINES or not 1 <= max_bytes <= MAX_READ_BYTES:
        raise HelperError('INVALID_REQUEST', 'invalid read offset, limit or byte budget')
    source, info = open_regular(path)
    eager_total = info.st_size <= TOTAL_LINES_SCAN_BYTES
    body, pending = bytearray(), bytearray()
    line = 1
    returned = 0
    newlines = 0
    last = b''
    byte_limited = False
    eof = False
    with source:
        # Count the whole file in one forward pass, but only split/retain the
        # requested window. Even a single enormous line uses bounded memory.
        # For files over TOTAL_LINES_SCAN_BYTES the pass stops once the window
        # is complete; the exact total is then unknown (null) instead of
        # rescanning the entire file on every page.
        for block in iter(lambda: source.read(65536), b''):
            count = block.count(b'\n')
            newlines += count
            last = block[-1:]
            if byte_limited or line >= offset + limit:
                if not eager_total:
                    break
                continue
            if line + count < offset:
                line += count
                continue
            parts = block.split(b'\n')
            for index, part in enumerate(parts):
                complete = index < len(parts) - 1
                if offset <= line < offset + limit:
                    fragment = part + (b'\n' if complete else b'')
                    if len(body) + len(pending) + len(fragment) > max_bytes:
                        if returned == 0:
                            raise HelperError('READ_LINE_TOO_LONG', 'line %d exceeds the %d-byte read limit; use ssh_bash to inspect it or raise max_bytes' % (line, max_bytes))
                        pending.clear()
                        byte_limited = True
                        break
                    pending.extend(fragment)
                    if complete:
                        body.extend(pending)
                        pending.clear()
                        returned += 1
                if complete:
                    line += 1
                if line >= offset + limit:
                    break
        else:
            eof = True
    if pending and not byte_limited:
        body.extend(pending)
        returned += 1
    # Exact only when the scan reached EOF; large files report null.
    total = (newlines + int(bool(last) and last != b'\n')) if eof else None
    # `eof` so far means the scan reached the end. A page that stopped at the
    # line limit is not the end of the file, so derive it from the window.
    if total is not None:
        eof = offset + returned - 1 >= total
    try:
        decoded = body.decode('utf-8')
    except UnicodeDecodeError:
        raise text_error('file does not look like a UTF-8 text file (invalid encoding)') from None
    if '\0' in decoded:
        raise text_error('file does not look like a UTF-8 text file (NUL bytes)')
    return {'text': decoded, 'total_lines': total, 'returned_lines': returned,
            'byte_limited': byte_limited, 'next_offset': offset + returned, 'eof': eof}


def edit_file(path, request):
    old, new = request['old_string'], request['new_string']
    if not old or '\0' in old or '\0' in new:
        raise HelperError('INVALID_REQUEST', 'edit requires nonempty old_string and UTF-8 text without NUL')
    source, info = open_regular(path)
    with source:
        expected = fingerprint(info)
        data = source.read(MAX_EDIT_BYTES + 1)
        if fingerprint(os.fstat(source.fileno())) != expected:
            raise HelperError('STALE_EDIT', 'file changed during read; re-read the file before retrying')
    if len(data) > MAX_EDIT_BYTES:
        raise HelperError('EDIT_TOO_LARGE', 'file exceeds %d bytes; remote edit refuses oversized files' % MAX_EDIT_BYTES)
    try:
        body = data.decode('utf-8')
    except UnicodeDecodeError:
        raise text_error('file does not look like a UTF-8 text file (invalid encoding)') from None
    if '\0' in body:
        raise text_error('file does not look like a UTF-8 text file (NUL bytes)')
    first = body.find(old)
    if first < 0:
        raise HelperError('EDIT_NO_MATCH', 'old_string not found; re-read the file and copy the exact text')
    if request.get('replace_all', False):
        replaced = body.count(old)
    else:
        # count/replace skip overlaps, but even an overlapping second start is ambiguous.
        if body.find(old, first + 1) >= 0:
            count = max(2, body.count(old))
            raise HelperError('EDIT_AMBIGUOUS', 'old_string appears %d times or more; provide a more specific old_string or set replace_all to true' % count)
        replaced = 1
    if old == new:
        return {'replaced': 0}
    next_size = len(data) + replaced * (len(new.encode('utf-8')) - len(old.encode('utf-8')))
    if next_size > MAX_EDIT_BYTES:
        raise HelperError('EDIT_TOO_LARGE', 'edited result exceeds %d bytes' % MAX_EDIT_BYTES)
    result = body.replace(old, new, replaced).encode('utf-8')
    atomic_write(path, io.BytesIO(result), len(result), expected=expected)
    return {'replaced': replaced}


def main():
    action, path = sys.argv[1:3]
    if action == 'read':
        return read_window(path, int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]))
    if action == 'write':
        size = int(sys.argv[3])
        if size < 0:
            raise HelperError('INVALID_REQUEST', 'invalid upload size')
        atomic_write(path, sys.stdin.buffer, size, digest=sys.argv[4])
        return {'bytes': size}
    if action == 'edit':
        return edit_file(path, json.load(sys.stdin))
    raise HelperError('INVALID_REQUEST', 'unknown file action')


if __name__ == '__main__':
    # The MCP transport is UTF-8 JSON; do not depend on the remote account's
    # locale for stdin, stdout or stderr, and keep escaped filenames/errors
    # from raising again.
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='backslashreplace')
        except (AttributeError, ValueError):
            pass
    try:
        # ensure_ascii keeps the helper's stdout encodable under any locale.
        print(json.dumps(main(), ensure_ascii=True))
    except Exception as error:
        print(ERROR_MARK + json.dumps({
            'code': error_code(error), 'message': str(error), 'committed': PROGRESS['committed'],
        }, ensure_ascii=True), file=sys.stderr)
        sys.exit(1)
