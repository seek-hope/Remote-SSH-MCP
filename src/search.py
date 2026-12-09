"""Bounded remote filename and content search (Python 3.9+, no installed agent).

One grep process serves a whole batch of files: starting a process per file
made a 5000-file repository scan take seconds. Dependency and cache trees
(node_modules, virtualenvs, tool caches) are pruned by default because they
are never the code an agent is looking for and would otherwise consume the
whole candidate budget.
"""
import fnmatch
import functools
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import time

MAX_RESULT_BYTES = 4 * 1024 * 1024
ERROR_MARK = '__REMOTE_SSH_ERROR__'
# A batch is bounded by both file count and total bytes, so one grep per batch
# stays cheap without letting a large tree build an unbounded argv.
BATCH_FILES = 512
BATCH_BYTES = 8 * 1024 * 1024
# Linux caps one execve argv at roughly 128 KiB (MAX_ARG_STRLEN is 128 KiB per
# string, ARG_MAX applies to the whole vector). Paths are charged separately
# from the text bytes above so a tree of long names cannot make grep fail with
# E2BIG, which would otherwise look like a bad regular expression.
BATCH_ARGV_BYTES = 64 * 1024
# Directory names that hold dependencies or generated state, never source.
IGNORED_NAMES = frozenset({
    'node_modules', 'bower_components', 'jspm_packages',
    '__pycache__', 'site-packages', 'dist-packages',
    '.venv', 'venv', '.tox', '.nox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
    '.gradle', '.next', '.nuxt', '.turbo', '.parcel-cache', '.svelte-kit',
    'target',  # cargo build output; source lives in src/
})


class HelperError(Exception):
    """A failure with a stable code for the MCP process."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class SearchDeadline(Exception):
    pass


def error_code(error):
    if isinstance(error, HelperError):
        return error.code
    if isinstance(error, FileNotFoundError):
        return 'PATH_NOT_FOUND'
    if isinstance(error, PermissionError):
        return 'PERMISSION_DENIED'
    if isinstance(error, OSError):
        return 'IO_ERROR'
    return 'REMOTE_HELPER_FAILED'


def ignored_directory(path):
    """A dependency, cache or tool-state directory that is not source."""
    if path.name in IGNORED_NAMES:
        return True
    # Virtualenvs carry pyvenv.cfg; tools mark caches with CACHEDIR.TAG.
    return os.path.isfile(path / 'pyvenv.cfg') or os.path.isfile(path / 'CACHEDIR.TAG')


def regular_file(path):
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


def check_deadline(deadline):
    if time.monotonic() >= deadline:
        raise SearchDeadline()


def glob_match(path, pattern):
    parts = path.parts
    patterns = Path(pattern).parts

    @functools.lru_cache(maxsize=None)
    def match(path_index, pattern_index):
        if pattern_index == len(patterns):
            return path_index == len(parts)
        current = patterns[pattern_index]
        if current == '**':
            return (match(path_index, pattern_index + 1)
                    or (path_index < len(parts) and match(path_index + 1, pattern_index)))
        return (path_index < len(parts)
                and fnmatch.fnmatchcase(parts[path_index], current)
                and match(path_index + 1, pattern_index + 1))

    return match(0, 0)


def is_hidden(relative):
    return any(part.startswith('.') for part in relative.parts)


def walk_files(base, include_hidden, include_ignored):
    direct = base.is_file() or (base.is_symlink() and not base.is_dir())
    if direct:
        yield base, Path(base.name)
        return
    if not base.is_dir():
        raise HelperError('PATH_NOT_FOUND', 'search path does not exist or is not a regular file or directory')
    try:
        with os.scandir(base):
            pass
    except PermissionError:
        raise HelperError('PERMISSION_DENIED', 'search path cannot be listed: permission denied') from None
    for root, dirs, files in os.walk(base, followlinks=False):
        root_path = Path(root)
        keep = []
        for name in dirs:
            if not include_hidden and name.startswith('.'):
                continue
            if not include_ignored and ignored_directory(root_path / name):
                continue
            keep.append(name)
        dirs[:] = sorted(keep)
        for name in sorted(files):
            if not include_hidden and name.startswith('.'):
                continue
            path = root_path / name
            yield path, path.relative_to(base)


def serialized(value):
    return len(json.dumps(value, ensure_ascii=True).encode('utf-8'))


def result_with_meta(base, pattern, matches, scanned, truncated, scan_truncated, timed_out):
    result = {'path': str(base), 'pattern': pattern, 'matches': matches,
              'count': len(matches), 'truncated': truncated,
              'scanned_files': scanned, 'scan_truncated': scan_truncated,
              'timed_out': timed_out}
    result['result_bytes'] = 0
    for _ in range(3):
        size = serialized(result)
        if size == result['result_bytes']:
            break
        result['result_bytes'] = size
    if result['result_bytes'] > MAX_RESULT_BYTES:
        raise HelperError('SEARCH_RESULT_TOO_LARGE', 'Search metadata exceeds the 4 MiB serialized result budget; narrow the path or pattern')
    return result


def glob_search(base, pattern, request):
    if not pattern or pattern.startswith('/') or '..' in Path(pattern).parts:
        raise HelperError('INVALID_REQUEST', 'glob pattern must be relative and must not contain .. path segments')
    if not base.is_dir():
        raise HelperError('NOT_A_DIRECTORY', 'glob path must be a directory; pass a directory path or use ssh_grep for one file')
    deadline = time.monotonic() + request['timeout_ms'] / 1000
    head_limit = request['head_limit']
    max_files = request['max_files']
    include_hidden = request['include_hidden']
    include_ignored = request['include_ignored']
    matches = []
    scanned = 0
    truncated = False
    scan_truncated = False
    timed_out = False
    result_bytes = 1024 + serialized(str(base)) + serialized(pattern)
    try:
        for path, relative in walk_files(base, include_hidden, include_ignored):
            check_deadline(deadline)
            if scanned >= max_files:
                scan_truncated = True
                break
            scanned += 1
            if not glob_match(relative, pattern):
                continue
            try:
                if not path.is_file():
                    continue
            except OSError:
                continue
            if len(matches) >= head_limit:
                truncated = True
                break
            item = str(path)
            item_bytes = serialized(item) + 16
            if result_bytes + item_bytes > MAX_RESULT_BYTES:
                truncated = True
                break
            result_bytes += item_bytes
            matches.append(item)
    except SearchDeadline:
        timed_out = True
    matches.sort()
    return result_with_meta(base, pattern, matches, scanned, truncated, scan_truncated, timed_out)


def lines_of(text):
    """Split on LF only, like every line-numbering tool an agent compares with."""
    if text == '':
        return []
    lines = text.split('\n')
    if lines[-1] == '':
        lines.pop()
    return [line[:-1] if line.endswith('\r') else line for line in lines]


def fixed_string_matches(text, pattern, ignore_case):
    folded = pattern.casefold() if ignore_case else pattern
    found = []
    for line_number, line in enumerate(lines_of(text), 1):
        candidate = line.casefold() if ignore_case else line
        if folded in candidate:
            found.append((line_number, line))
    return found


def common_directory(paths):
    """Deepest directory containing every path, or None for the filesystem root."""
    parts = [path.parent.parts for path in paths]
    shared = []
    for group in zip(*parts):
        if len(set(group)) != 1:
            break
        shared.append(group[0])
    if not shared:
        return None
    return Path(*shared)


def grep_one(path, pattern, request, deadline):
    """Search one file whose name cannot ride a batch, with the same ERE."""
    operands = ['--', pattern, str(path)]
    # One extra match lets the caller see the overflow, as in the batched path.
    command = ['grep', '-E', '-a', '-h', '-n', '-m', str(max(1, request['head_limit'] + 1))]
    if request['ignore_case']:
        command.append('-i')
    command.extend(operands)
    environment = dict(os.environ)
    environment.pop('GREP_OPTIONS', None)
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise SearchDeadline()
    try:
        completed = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, timeout=remaining, check=False, env=environment)
    except subprocess.TimeoutExpired:
        raise SearchDeadline() from None
    if completed.returncode not in (0, 1):
        detail = completed.stderr.decode('utf-8', errors='replace').strip()
        if grep_rejects_pattern(pattern, request, deadline, environment):
            raise HelperError('REGEX_INVALID', 'grep rejected the search pattern: ' + detail)
        raise HelperError('SEARCH_FAILED', 'grep failed: ' + (detail or 'exit %d' % completed.returncode))
    found = []
    # -h removes the filename, leaving the POSIX "line:selected-line" form,
    # which is unambiguous because the selected line is the remainder.
    for raw in completed.stdout.split(b'\n'):
        number, separator, text = raw.partition(b':')
        if not separator or not number.isdigit():
            continue
        found.append((int(number), text.decode('utf-8', errors='replace')))
    return found


def grep_rejects_pattern(pattern, request, deadline, environment):
    """True when grep fails on the pattern itself, independent of its locale."""
    probe = ['grep', '-E']
    if request['ignore_case']:
        probe.append('-i')
    probe.extend(['--', pattern, os.devnull])
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise SearchDeadline()
    try:
        verdict = subprocess.run(probe, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL, timeout=remaining, check=False,
                                 env=environment)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return verdict.returncode == 2


def grep_batch(paths, base, pattern, request, deadline):
    """Run one grep over a batch of files.

    The batch is sized by the caller (BATCH_FILES/BATCH_BYTES), so the output
    is bounded without streaming. grep counts lines itself: its numbering
    matches ssh_read, unlike Python's splitlines().
    """
    root = common_directory(paths)
    if root is None:
        return [], False
    operands = [str(path.relative_to(root)) for path in paths]
    if any(':' in operand or '\n' in operand for operand in operands):
        # grep_search gives these names a dedicated grep instead of dropping
        # them, so a positive match is never reported as "no matches".
        return [], False
    # One extra match per file lets the caller observe the overflow and set
    # truncated, instead of silently accepting a per-file cap.
    command = ['grep', '-E', '-a', '-H', '-n', '-m', str(max(1, request['head_limit'] + 1))]
    if request['ignore_case']:
        command.append('-i')
    command.append('--')
    command.append(pattern)
    command.extend(operands)
    environment = dict(os.environ)
    environment.pop('GREP_OPTIONS', None)
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise SearchDeadline()
    completed = subprocess.run(command, cwd=str(root), stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               timeout=remaining, check=False, env=environment)
    if completed.returncode not in (0, 1):
        detail = completed.stderr.decode('utf-8', errors='replace').strip()
        # grep exits 2 for any runtime failure, and its diagnostic is
        # localized. Probe the pattern against /dev/null: only a pattern error
        # makes that exit 2, so the classification does not depend on wording.
        if grep_rejects_pattern(pattern, request, deadline, environment):
            raise HelperError('REGEX_INVALID', 'grep rejected the search pattern: ' + detail)
        raise HelperError('SEARCH_FAILED', 'grep failed: ' + (detail or 'exit %d' % completed.returncode))
    found = []
    # POSIX specifies the output as "%s:" <file>, then "%d:" <line>, then the
    # selected line; -H forces the file prefix even for a one-file batch.
    for raw in completed.stdout.split(b'\n'):
        if not raw:
            continue
        first = raw.find(b':')
        if first <= 0:
            continue
        second = raw.find(b':', first + 1)
        if second <= first + 1 or not raw[first + 1:second].isdigit():
            continue
        try:
            path = root / raw[:first].decode('utf-8')
            text = raw[second + 1:].decode('utf-8', errors='replace')
        except UnicodeDecodeError:
            continue
        found.append((path, int(raw[first + 1:second]), text))
    return found, False


def searchable(path, relative, max_file_bytes, include_hidden, direct=False):
    """Read one candidate file; returns text or None to skip it.

    An explicit file base is searched even when its name starts with a dot:
    naming the path is consent, and returning "no matches" for a file the
    caller asked for is a silent false negative.
    """
    if not include_hidden and not direct and is_hidden(relative):
        return None
    try:
        source, info = regular_file(path)
        with source:
            if info.st_size > max_file_bytes:
                return None
            data = source.read(max_file_bytes + 1)
    except (OSError, HelperError):
        return None
    if len(data) > max_file_bytes or b'\0' in data:
        return None
    try:
        return data.decode('utf-8')
    except UnicodeDecodeError:
        return None


def grep_search(base, pattern, request):
    deadline = time.monotonic() + request['timeout_ms'] / 1000
    head_limit = request['head_limit']
    max_files = request['max_files']
    max_file_bytes = request['max_file_bytes']
    include_hidden = request['include_hidden']
    include_ignored = request['include_ignored']
    fixed_strings = request['fixed_strings']
    glob_pattern = request.get('glob')
    matches = []
    scanned = 0
    truncated = False
    scan_truncated = False
    timed_out = False
    result_bytes = 4096 + serialized(str(base)) + serialized(pattern)
    batch = []
    batch_bytes = 0
    batch_argv_bytes = 0
    # A file base is an explicit request, so hidden-name filtering and the
    # dependency pruner (which only affect directory scans) do not apply.
    direct = base.is_file() or (base.is_symlink() and not base.is_dir())

    def emit(path, line_number, line):
        nonlocal truncated, result_bytes
        if len(matches) >= head_limit:
            truncated = True
            return False
        match = {'path': str(path), 'line': line_number,
                 'text': line[:1000], 'line_truncated': len(line) > 1000}
        item_bytes = serialized(match) + 16
        if result_bytes + item_bytes > MAX_RESULT_BYTES:
            truncated = True
            return False
        result_bytes += item_bytes
        matches.append(match)
        return True

    def run_batch():
        nonlocal timed_out
        if not batch:
            return True
        known = {path for path, _, _ in batch}
        try:
            found, expired = grep_batch([path for path, _, _ in batch], base, pattern, request, deadline)
        except subprocess.TimeoutExpired:
            timed_out = True
            return False
        except SearchDeadline:
            timed_out = True
            return False
        timed_out = timed_out or expired
        for path, line_number, line in found:
            if path not in known:
                continue
            if not emit(path, line_number, line):
                return False
        return not timed_out

    try:
        for path, relative in walk_files(base, include_hidden, include_ignored):
            check_deadline(deadline)
            posix_path = relative.as_posix()
            if glob_pattern and not (glob_match(relative, glob_pattern)
                                     or ('/' not in glob_pattern and fnmatch.fnmatchcase(path.name, glob_pattern))):
                continue
            if scanned >= max_files:
                scan_truncated = True
                break
            scanned += 1
            if fixed_strings:
                text = searchable(path, relative, max_file_bytes, include_hidden, direct)
                if text is None:
                    continue
                for line_number, line in fixed_string_matches(text, pattern, request['ignore_case']):
                    if not emit(path, line_number, line):
                        return result_with_meta(base, pattern, matches, scanned, truncated, scan_truncated, timed_out)
                continue
            # grep parses `path:line:text` positionally, so names containing a
            # delimiter cannot ride the batch. Search them with one grep each
            # instead of dropping them and reporting a false negative.
            if ':' in posix_path or '\n' in posix_path:
                # Apply the same size, encoding and hidden-file filters as the
                # batched path before running a dedicated grep.
                if searchable(path, relative, max_file_bytes, include_hidden, direct) is None:
                    continue
                for line_number, line in grep_one(path, pattern, request, deadline):
                    if not emit(path, line_number, line):
                        return result_with_meta(base, pattern, matches, scanned, truncated, scan_truncated, timed_out)
                continue
            text = searchable(path, relative, max_file_bytes, include_hidden, direct)
            if text is None:
                continue
            batch.append((path, relative, len(text)))
            batch_bytes += len(text)
            batch_argv_bytes += len(posix_path.encode('utf-8')) + 1
            if len(batch) >= BATCH_FILES or batch_bytes >= BATCH_BYTES or batch_argv_bytes >= BATCH_ARGV_BYTES:
                if not run_batch():
                    return result_with_meta(base, pattern, matches, scanned, truncated, scan_truncated, timed_out)
                batch = []
                batch_bytes = 0
                batch_argv_bytes = 0
        if not fixed_strings and not run_batch():
            return result_with_meta(base, pattern, matches, scanned, truncated, scan_truncated, timed_out)
    except SearchDeadline:
        timed_out = True
    return result_with_meta(base, pattern, matches, scanned, truncated, scan_truncated, timed_out)


def main():
    action, path = sys.argv[1:3]
    include_ignored = '--include-ignored' in sys.argv[3:]
    request = json.load(sys.stdin)
    request['include_ignored'] = include_ignored
    base = Path(path)
    if action == 'glob':
        return glob_search(base, request['pattern'], request)
    if action == 'grep':
        return grep_search(base, request['pattern'], request)
    raise HelperError('INVALID_REQUEST', 'unknown search action')


if __name__ == '__main__':
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='backslashreplace')
        except (AttributeError, ValueError):
            pass
    try:
        print(json.dumps(main(), ensure_ascii=True))
    except Exception as error:
        print(ERROR_MARK + json.dumps({
            'code': error_code(error), 'message': str(error), 'committed': False,
        }, ensure_ascii=True), file=sys.stderr)
        sys.exit(1)
