"""Remote Linux job operations, invoked over SSH with a JSON request on stdin."""
import codecs
from contextlib import contextmanager
import errno
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import select
import signal
import stat
import subprocess
import sys
import time

DEFAULT_OUTPUT_LIMIT = 16 * 1024 * 1024
DEFAULT_TOTAL_OUTPUT_LIMIT = 256 * 1024 * 1024
# A directory holding only reservation.json means the helper died between
# reserving budget and the worker publishing state.json. A worker does that
# within a second of spawn, so a minute-old record is abandoned.
RESERVATION_GRACE_SECONDS = 60
DEFAULT_RETENTION_DAYS = 30
ERROR_MARK = '__REMOTE_SSH_ERROR__'
# Set once the requested effect exists (job started, signal sent, record
# removal begun). A failure reported before that point changed nothing.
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
        return 'PATH_NOT_FOUND'
    if isinstance(error, PermissionError):
        return 'PERMISSION_DENIED'
    if isinstance(error, OSError):
        return 'REMOTE_IO_ERROR'
    return 'REMOTE_HELPER_FAILED'


def integer_env(name, fallback):
    try:
        return int(os.environ.get(name, fallback))
    except ValueError:
        raise HelperError('REMOTE_CONFIG_INVALID', '%s must be an integer' % name) from None


def require_job_directory(job):
    """Validate the path while the caller holds the job budget lock."""
    try:
        info = job.lstat()
    except FileNotFoundError:
        raise HelperError('JOB_NOT_FOUND', 'No job found with this ID on this remote host; check job_id and target') from None
    if stat.S_ISLNK(info.st_mode):
        raise HelperError('JOB_RECORD_INVALID', 'Refusing a symlink job directory')
    if not stat.S_ISDIR(info.st_mode):
        raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-directory job record; inspect the remote job directory')
    return info


def positive_limit(name, fallback):
    value = integer_env(name, fallback)
    if value < 1:
        raise HelperError('REMOTE_CONFIG_INVALID', '%s must be a positive integer' % name)
    return value


def retention_days():
    value = integer_env('REMOTE_SSH_JOB_RETENTION_DAYS', DEFAULT_RETENTION_DAYS)
    if value < 0:
        raise HelperError('REMOTE_CONFIG_INVALID', 'REMOTE_SSH_JOB_RETENTION_DAYS must be a non-negative integer')
    return value


def read_regular_text(path, max_bytes=1024 * 1024, errors='strict'):
    """Read a small regular file safely without following symlinks or blocking."""
    flags = os.O_RDONLY | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(path, flags)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-regular job file')
        if info.st_size > max_bytes:
            raise HelperError('JOB_RECORD_INVALID', 'Job metadata file too large')
        with os.fdopen(fd, 'rb') as handle:
            fd = None
            data = handle.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise HelperError('JOB_RECORD_INVALID', 'Job metadata file too large')
        return data.decode('utf-8', errors=errors)
    finally:
        if fd is not None:
            os.close(fd)


# Each SSH request has its own helper process. Deadlines use the remote
# monotonic clock; client and server wall clocks need not agree.
DEADLINE = float('inf')
START_DEADLINE = float('inf')
TRACE = False


def phase(name):
    if TRACE:
        # A sudo notice may leave stderr in the middle of a line.
        prefix = '\n' if name == 'request' else ''
        print(prefix + '__REMOTE_SSH_PHASE__' + name, file=sys.stderr, flush=True)


def check_start():
    if time.monotonic() >= START_DEADLINE:
        raise HelperError('JOB_ADMISSION_TIMEOUT', 'Job admission deadline expired before launch')
    # No writes are needed to detect an abandoned SSH stdout pipe.
    poll = select.poll()
    poll.register(sys.stdout, 0)
    if poll.poll(0):
        raise HelperError('JOB_CANCELLED', 'Response channel closed before launch')


def acquire(fd, operation, name):
    deadline = min(DEADLINE, START_DEADLINE, time.monotonic() + 2)
    while True:
        if time.monotonic() >= deadline:
            raise HelperError('JOB_LOCK_TIMEOUT', 'Timed out waiting for the %s lock' % name)
        try:
            fcntl.flock(fd, operation | fcntl.LOCK_NB)
            return
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN):
                raise
        time.sleep(0.025)


@contextmanager
def budget_lock(root, exclusive):
    """Coordinate admission/reaping with readers using one cross-process lock."""
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(root / '.budget', flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-regular or linked job budget lock')
        with os.fdopen(fd, 'r+b') as budget_file:
            fd = None
            phase('budget_lock')
            acquire(budget_file, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH, 'job budget')
            yield budget_file
    finally:
        if fd is not None:
            os.close(fd)


def read_budget(root, budget, retention, now):
    # Only finished logs are immutable. A change in directory membership
    # outside this protocol (crash or older helper) forces a full scan.
    try:
        cache = json.loads(budget.read(65537).decode('ascii'))
        if (cache['generation'] == root.stat().st_mtime_ns and cache['retention'] == retention
                and now < cache['expires'] <= now + 300
                and type(cache['bytes']) is int and cache['bytes'] >= 0
                and isinstance(cache['pending'], list)
                and all(re.fullmatch(r'[0-9a-f-]{36}', name) for name in cache['pending'])):
            return cache
    except (ValueError, KeyError, TypeError):
        pass
    return None


def budget_candidates(root, budget, retention, now):
    cache = read_budget(root, budget, retention, now)
    if cache is not None:
        return cache['bytes'], cache['expires'], (root / name for name in cache['pending'])
    return 0, now + 300, root.iterdir()


def save_budget(root, budget, retention, frozen, expires, pending):
    data = json.dumps(dict(generation=root.stat().st_mtime_ns, retention=retention,
                           bytes=frozen, expires=expires, pending=pending)).encode('ascii')
    budget.seek(0)
    budget.truncate()
    if len(data) <= 65536:
        budget.write(data)


def remove_record(root, budget, job, log_bytes=0):
    # Read the generation before removal changes the directory mtime.
    cache = read_budget(root, budget, retention_days(), time.time())
    shutil.rmtree(job)
    if cache is not None:
        if job.name in cache['pending']:
            cache['pending'].remove(job.name)
        else:
            cache['bytes'] -= log_bytes
        save_budget(root, budget, cache['retention'], cache['bytes'], cache['expires'], cache['pending'])


def inspect_record(candidate, retention):
    """Return the charge, whether it is final, and the earliest safe reap time."""
    check_start()
    try:
        if not stat.S_ISDIR(candidate.lstat().st_mode):
            return None
        try:
            done = (candidate / 'done').stat().st_mtime
        except FileNotFoundError:
            done = None
        reservation = 0
        expiry = done + retention * 86400 if done is not None and retention else None
        if done is None:
            state_file = candidate / 'state.json'
            try:
                state = json.loads(read_regular_text(state_file))
            except FileNotFoundError:
                state = None
            if state is not None and not alive(state):
                if retention:
                    expiry = state_file.stat().st_mtime + retention * 86400
            elif state is None or state.get('version', 1) >= 4:
                try:
                    reservation = int(json.loads(read_regular_text(candidate / 'reservation.json'))['bytes'])
                except FileNotFoundError:
                    pass
                if state is None and reservation > 0:
                    expiry = candidate.lstat().st_mtime + RESERVATION_GRACE_SECONDS
        # Sample the log after checking liveness, so we count the last write.
        try:
            info = (candidate / 'out').lstat()
        except FileNotFoundError:
            size = 0
        else:
            if not stat.S_ISREG(info.st_mode):
                raise ValueError('Refusing a non-regular job log')
            size = info.st_size
        return max(size, reservation), done is not None, expiry
    except (OSError, ValueError, KeyError, HelperError):
        raise HelperError('JOB_RECORD_INVALID', 'Cannot account for the existing job record %s; inspect the remote job directory' % candidate.name) from None


def inspect_records(candidates, retention):
    # NFS metadata round trips dominate a cold scan. Bound outstanding reads;
    # only the lock owner mutates records and it must join before spawning.
    paths = list(candidates)
    if len(paths) < 8:
        for path in paths:
            yield path, inspect_record(path, retention)
        return
    from concurrent.futures import ThreadPoolExecutor
    from itertools import repeat
    with ThreadPoolExecutor(max_workers=16 if len(paths) > 64 else 8) as pool:
        for i in range(0, len(paths), 64):
            batch = paths[i:i + 64]
            yield from zip(batch, pool.map(inspect_record, batch, repeat(retention)))


# The worker owns the log and drains the command's pipe. Only the worker can
# append output, so even a surviving descendant cannot exceed its reservation.
# TERM/KILL escalation lives here, independent of the SSH request lifetime.
WORKER = r'''
import json, os, signal, subprocess, sys, threading, time
from pathlib import Path
job = Path(sys.argv[1])
account_umask = int(sys.argv[2])
request = json.loads((job / 'request.json').read_text(encoding='utf-8'))
limit = int(request['output_limit_bytes'])
pid = os.getpid()
pgid = os.getpgrp()
session_id = os.getsid(pid)
# A descendant that left the job session can hold the output pipe after every
# process in the session has exited. The log is frozen after this grace so the
# job can finish; a stop request first gets its TERM/KILL escalation.
DETACH_GRACE = 1.0
STOP_DETACH_GRACE = 5.0
stopping = None
stop_requested = False
overflow_recorded = False
pipe_identity = None
lock = threading.Lock()
output_done = threading.Event()
output_detached = threading.Event()

def record(name, value):
    temporary = job / (name + '.tmp')
    temporary.write_text(value, encoding='utf-8')
    temporary.replace(job / name)


def members():
    """Live processes in the job's process group OR session, excluding us."""
    for entry in os.scandir('/proc'):
        if not entry.name.isdigit() or int(entry.name) == pid:
            continue
        try:
            info = Path(entry.path, 'stat').read_text(errors='surrogateescape').rsplit(')', 1)[1].split()
            if len(info) < 4:
                continue
            if info[0] != 'Z' and (int(info[2]) == pgid or int(info[3]) == session_id):
                yield int(entry.name)
        except (OSError, UnicodeError, IndexError, ValueError):
            continue


def pipe_holders():
    """Other visible processes, in any session, that hold the output pipe."""
    if pipe_identity is None:
        return
    for entry in os.scandir('/proc'):
        if not entry.name.isdigit() or int(entry.name) == pid:
            continue
        try:
            for descriptor in os.scandir(entry.path + '/fd'):
                try:
                    if os.readlink(descriptor.path) == pipe_identity:
                        yield int(entry.name)
                        break
                except OSError:
                    continue
        except OSError:
            continue


def signal_members(sig):
    # A stop also reaches descendants that left the session: holding this
    # job's output pipe identifies them.
    targets = set(members())
    if not output_done.is_set():
        targets.update(pipe_holders())
    for member in targets:
        try:
            os.kill(member, sig)
        except (ProcessLookupError, PermissionError):
            pass


def begin_stop():
    global stopping
    if stopping is None:
        stopping = time.monotonic()
        (job / 'killed').touch()
        signal_members(signal.SIGTERM)


def handle_sigterm(*_):
    global stop_requested
    stop_requested = True


def capture(stream):
    global overflow_recorded, stop_requested
    written = 0
    descriptor = stream.fileno()
    with (job / 'out').open('wb', buffering=0) as log:
        while True:
            data = os.read(descriptor, 65536)
            if not data:
                break
            with lock:
                if output_detached.is_set():
                    # The log is frozen. Keep draining so a detached writer
                    # does not receive SIGPIPE.
                    continue
                remaining = limit - written
                if remaining > 0:
                    log.write(data[:remaining])
                    written += min(remaining, len(data))
                if len(data) > remaining and not overflow_recorded:
                    overflow_recorded = True
                    record('output_limit_exceeded', str(limit))
                    (job / 'killed').touch()
                    stop_requested = True
    # Completion is gated by the reader thread, not Popen's stream wrappers.
    output_done.set()


def finish():
    (job / 'done').touch()
    (job / 'wait_done').touch()


signal.signal(signal.SIGTERM, handle_sigterm)
stamp = Path('/proc/self/stat').read_text(errors='surrogateescape').rsplit(')', 1)[1].split()[19]
record('state.json', json.dumps({'pid': pid, 'stamp': stamp, 'version': 4}))
command = job / 'command.sh'
command.write_text(request['command'], encoding='utf-8')
child = None
try:
    if not stop_requested:
        input_text = request.get('stdin') or ''
        popen_options = dict(
            cwd=request['workdir'],
            stdin=subprocess.PIPE if input_text else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        if sys.version_info >= (3, 9):
            popen_options['umask'] = account_umask
        else:
            # Python 3.6-3.8 (EL8 targets) lack Popen(umask=...). The worker
            # has no threads before this fork, so preexec_fn is safe here.
            def set_umask():
                os.umask(account_umask)
            popen_options['preexec_fn'] = set_umask
        # A crash between exec and ready must never authorize a replay.
        (job / 'launching').touch()
        if time.monotonic() >= float(sys.argv[3]):
            raise RuntimeError('Job admission deadline expired before command launch')
        child = subprocess.Popen(['bash', str(command)], **popen_options)
        try:
            pipe_identity = os.readlink('/proc/self/fd/%d' % child.stdout.fileno())
        except OSError:
            pipe_identity = None
        reader = threading.Thread(target=capture, args=(child.stdout,), daemon=True)
        reader.start()
        # Publish readiness before feeding stdin: a command that never reads a
        # large payload must still run and remain killable rather than blocking
        # worker startup until the pipe fills.
        (job / 'ready').touch()
        if child.stdin is not None:
            def feed_stdin():
                try:
                    child.stdin.write(input_text.encode('utf-8'))
                except (BrokenPipeError, OSError):
                    pass
                finally:
                    try:
                        child.stdin.close()
                    except (BrokenPipeError, OSError):
                        pass
            threading.Thread(target=feed_stdin, daemon=True).start()
    else:
        record('worker_error', 'job cancelled before start')
        print('job cancelled before start', file=sys.stderr)
        sys.exit(1)
except Exception as error:
    record('worker_error', str(error))
    print(str(error), file=sys.stderr)
    sys.exit(1)

quiet = 0
orphaned_at = None
escalated_at = 0.0
exit_recorded = False
detached = False
poll_delay = 0.01
member_delay = 0.1
while True:
    if stop_requested and stopping is None:
        begin_stop()
        poll_delay = 0.01
        member_delay = 0.1
    code = child.poll()
    members_remain = None
    if code is not None:
        if not exit_recorded:
            record('exit', str(code))
            exit_recorded = True
        members_remain = False
        for _ in members():
            members_remain = True
            break
        if members_remain:
            quiet = 0
            orphaned_at = None
        else:
            quiet += 1
            if quiet >= 2:
                if output_done.is_set():
                    finish()
                    break
                now = time.monotonic()
                if orphaned_at is None:
                    orphaned_at = now
                if stopping is None:
                    expired = now - orphaned_at >= DETACH_GRACE
                else:
                    expired = now - stopping >= STOP_DETACH_GRACE
                if expired:
                    with lock:
                        output_detached.set()
                    record('output_detached', '1')
                    detached = True
                    finish()
                    break
    if stopping is not None and time.monotonic() - stopping >= 3:
        now = time.monotonic()
        if now - escalated_at >= 1:
            signal_members(signal.SIGKILL)
            escalated_at = now
    if code is None:
        time.sleep(poll_delay)
        poll_delay = min(0.05, poll_delay * 1.5)
    elif members_remain:
        time.sleep(member_delay)
        if stopping is None:
            member_delay = min(0.5, member_delay * 1.5)
    else:
        time.sleep(0.02)
if detached:
    # The job record is final and may be removed at any time. Only the pipe
    # stays open, until its last detached writer exits.
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    reader.join()
'''


def job_snapshot(job, request, status_override=None):
    state_file = job / 'state.json'
    for _ in range(100):
        try:
            state = json.loads(read_regular_text(state_file))
            break
        except (FileNotFoundError, json.JSONDecodeError):
            time.sleep(0.01)
    else:
        raise HelperError('JOB_STATE_UNAVAILABLE', 'Job worker did not publish a readable state; query again before taking action')
    # Probe liveness BEFORE checking `done`: the worker exits right after
    # writing `done`, so the opposite order can misclassify completion as lost.
    is_alive = alive(state)
    finished = (job / 'done').exists()
    version = state.get('version', 0)
    running = is_alive and not finished
    exit_file = job / 'exit'
    try:
        code = int(read_regular_text(exit_file)) if exit_file.exists() else None
    except (OSError, ValueError):
        code = None
    clean = not running and finished and version >= 4
    status = 'running' if running else (
        'killed' if (job / 'killed').exists() and clean else
        'completed' if code is not None and clean else 'lost')
    offset = request.get('offset', 0)
    limit = request.get('limit', 16384)
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 4 <= limit <= 65536:
        raise HelperError('INVALID_REQUEST', 'Invalid output offset or limit (limit must be between 4 and 65536)')
    try:
        flags = os.O_RDONLY | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_NOFOLLOW', 0)
        fd = os.open(job / 'out', flags)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-regular job log')
            output = os.fdopen(fd, 'rb')
        except BaseException:
            os.close(fd)
            raise
    except FileNotFoundError:
        if offset > 0:
            raise HelperError('OFFSET_OUT_OF_RANGE', 'Output offset exceeds the retained log size')
        text, next_offset, has_more, log_bytes = '', offset, False, 0
    else:
        with output:
            log_bytes = info.st_size
            if offset > log_bytes:
                raise HelperError('OFFSET_OUT_OF_RANGE', 'Output offset exceeds the retained log size')
            output.seek(offset)
            raw = output.read(limit)
            decoder = codecs.getincrementaldecoder('utf-8')(errors='replace')
            # Only a live worker can complete a truncated final character.
            text = decoder.decode(raw, final=not running and offset + len(raw) >= log_bytes)
            buffered, _ = decoder.getstate()
            next_offset = offset + len(raw) - len(buffered)
            output.seek(next_offset)
            has_more = bool(output.read(1))
    result = {'job_id': job.name, 'status': status_override or status, 'exit_code': code,
              'output': text, 'next_offset': next_offset, 'has_more': has_more,
              'log_bytes': log_bytes, 'finished': clean, 'running': running}
    if status == 'lost':
        result['worker_missing'] = True
        result['warning'] = 'the job worker is not running; descendants may still be running'
    if (job / 'output_limit_exceeded').exists():
        result['output_limit_exceeded'] = True
        result['output_limit_bytes'] = int(read_regular_text(job / 'output_limit_exceeded'))
        if status != 'running':
            result['stop_reason'] = 'output_limit_exceeded'
    if (job / 'output_detached').exists():
        result['output_detached'] = True
        result['warning'] = 'a detached descendant kept the output pipe open; its later output is not captured'
    return result


def alive(state):
    try:
        stat = Path('/proc/%s/stat' % state['pid']).read_text(errors='surrogateescape').rsplit(')', 1)[1].split()
        if len(stat) < 20:
            return False
        return stat[0] != 'Z' and stat[19] == state['stamp']
    except (OSError, UnicodeError, IndexError, ValueError):
        return False


def signal_worker(state, sig):
    # pidfd ties delivery to a specific process on supported Linux kernels.
    # Re-check the saved start time after opening it to reject PID reuse.
    if hasattr(os, 'pidfd_open') and hasattr(signal, 'pidfd_send_signal'):
        try:
            fd = os.pidfd_open(state['pid'])
        except OSError:
            pass  # vanished, EMFILE, or an old kernel: use the checked fallback
        else:
            try:
                if alive(state):
                    signal.pidfd_send_signal(fd, sig)
            except OSError:
                pass  # worker exited between the check and delivery
            finally:
                os.close(fd)
            return
    if alive(state):
        try:
            os.kill(state['pid'], sig)
        except (ProcessLookupError, PermissionError):
            pass


def main():
    global DEADLINE, START_DEADLINE, TRACE
    began = time.monotonic()
    request = json.load(sys.stdin)
    TRACE = request.get('trace', False)
    phase('request')
    DEADLINE = began + request.get('budget_ms', 630000) / 1000
    if not sys.platform.startswith('linux') or not os.path.exists('/proc/self/stat'):
        raise HelperError('REMOTE_PLATFORM_UNSUPPORTED', 'Job management requires a Linux remote with /proc; the command was not started')
    job_id = request['job_id'].lower()
    if not re.fullmatch(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', job_id):
        raise HelperError('INVALID_REQUEST', 'Invalid job ID')
    # Keep 077 while the helper/worker create job records, and pass the
    # inherited account umask to the worker so only the user command gets it.
    previous_umask = os.umask(0o077)
    root = Path(os.environ.get('REMOTE_SSH_JOB_DIR', str(Path.home() / '.cache' / 'remote-ssh' / 'jobs')))
    job = root / job_id
    action = request['action']
    if action not in ('start', 'output', 'wait', 'kill'):
        raise HelperError('INVALID_REQUEST', 'Unknown job action')
    if action in ('output', 'wait', 'kill') and not job.exists() and not job.is_symlink():
        raise HelperError('JOB_NOT_FOUND', 'No job found with this ID on this remote host; check job_id and target')
    if action == 'start':
        command = request.get('command')
        workdir = request.get('workdir')
        stdin_val = request.get('stdin')
        if type(command) is not str or not command:
            raise HelperError('INVALID_REQUEST', 'action start requires a non-empty command')
        if type(workdir) is not str or not workdir:
            raise HelperError('INVALID_REQUEST', 'workdir must be a non-empty string')
        if stdin_val is not None and type(stdin_val) is not str:
            raise HelperError('INVALID_REQUEST', 'stdin must be a string')
        wait_ms = request.get('wait_ms', 0)
        if type(wait_ms) is not int or not 0 <= wait_ms <= 600000:
            raise HelperError('INVALID_REQUEST', 'Invalid foreground wait budget')
        request.setdefault('result_limit', 16384)
        if type(request['result_limit']) is not int or not 4 <= request['result_limit'] <= 65536:
            raise HelperError('INVALID_REQUEST', 'Invalid result page size')
        if not os.path.isdir(workdir):
            raise HelperError('WORKDIR_INVALID', 'workdir is not an existing directory on the remote host: %s' % workdir)
        if not os.access(workdir, os.X_OK):
            raise HelperError('WORKDIR_INVALID', 'workdir is not accessible to the remote account: %s' % workdir)
        limit = positive_limit('REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES', DEFAULT_OUTPUT_LIMIT)
        total_limit = positive_limit('REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES', DEFAULT_TOTAL_OUTPUT_LIMIT)
        if limit > total_limit:
            raise HelperError('REMOTE_CONFIG_INVALID', 'Per-job output limit exceeds the total job log budget')
        request['output_limit_bytes'] = limit
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        # A cross-process reservation prevents two helpers from both admitting
        # a full-sized job against the last available bytes. The same exclusive
        # lock also protects age-based reaping from racing a reader.
        reclaimed_jobs = 0
        reclaimed_bytes = 0
        retention = retention_days()
        now = time.time()
        START_DEADLINE = min(DEADLINE, began + 12)
        check_start()
        with budget_lock(root, True) as budget:
            try:
                existing_info = job.lstat()
            except FileNotFoundError:
                existing_info = None
            if existing_info is not None:
                if stat.S_ISLNK(existing_info.st_mode):
                    raise HelperError('JOB_RECORD_INVALID', 'Refusing a symlink job directory')
                if stat.S_ISDIR(existing_info.st_mode):
                    raise HelperError('JOB_EXISTS', 'A job with this ID already exists; no new command was started')
                raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-directory job record; inspect the remote job directory')
            phase('budget_scan')
            frozen, expires, candidates = budget_candidates(root, budget, retention, now)
            reserved = frozen
            pending = [job_id]
            for candidate, record in inspect_records(candidates, retention):
                if record is None:
                    continue
                size, finished, expiry = record
                if expiry is not None and expiry <= now:
                    check_start()
                    shutil.rmtree(candidate)
                    reclaimed_jobs += 1
                    reclaimed_bytes += size
                    continue
                reserved += size
                if finished:
                    frozen += size
                    if expiry is not None:
                        expires = min(expires, expiry)
                else:
                    pending.append(candidate.name)
            if reserved + limit > total_limit:
                raise HelperError('JOB_BUDGET_EXHAUSTED', 'Remote job log budget exhausted: read and clean up finished jobs before starting another')
            check_start()
            # A cold scan can consume the entire admission window. Bound record
            # creation and worker startup separately within the same RPC.
            START_DEADLINE = min(DEADLINE, time.monotonic() + 10)
            job.mkdir(mode=0o700)
            (job / 'reservation.json').write_text(json.dumps({'bytes': limit}), encoding='utf-8')
            job_identity = job.lstat()
            save_budget(root, budget, retention, frozen, expires, pending)
            worker = None
        try:
            (job / 'request.json').write_text(json.dumps(request), encoding='utf-8')
            with (job / 'worker.log').open('wb') as worker_log:
                phase('worker_start')
                check_start()
                worker = subprocess.Popen(
                    [sys.executable, '-I', '-X', 'utf8', '-c', WORKER, str(job), str(previous_umask), str(START_DEADLINE)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=worker_log, start_new_session=True,
                )
            deadline = START_DEADLINE
            START_DEADLINE = float('inf')
            while not (job / 'ready').exists():
                if worker.poll() is not None or time.monotonic() >= deadline:
                    if (job / 'ready').exists():
                        break
                    detail = ''
                    if (job / 'worker_error').exists():
                        detail = read_regular_text(job / 'worker_error', errors='replace').strip()
                    if not detail and (job / 'worker.log').exists():
                        detail = read_regular_text(job / 'worker.log', errors='replace').strip()
                    raise HelperError('JOB_START_FAILED', 'Job failed to initialize' + (': ' + detail if detail else ''))
                time.sleep(0.01)
        except Exception:
            START_DEADLINE = float('inf')
            # A worker that has not published ready cannot be observed or
            # cleaned up reliably; terminate it and remove the orphan record.
            if worker is not None:
                if worker.poll() is None:
                    try:
                        os.killpg(worker.pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass
                try:
                    worker.wait(timeout=1)
                except Exception:
                    pass
            if worker is not None and (worker.poll() is None or (job / 'launching').exists()):
                PROGRESS['committed'] = True
                raise
            with budget_lock(root, True) as budget:
                try:
                    current = job.lstat()
                    if (current.st_dev, current.st_ino) == (job_identity.st_dev, job_identity.st_ino):
                        remove_record(root, budget, job)
                except (FileNotFoundError, NotADirectoryError):
                    pass
            raise
        PROGRESS['committed'] = True
        phase('worker_ready')
        if wait_ms > 0:
            # A foreground run waits for the job to finish, up to its budget.
            wait_state = None
            try:
                wait_state = json.loads(read_regular_text(job / 'state.json'))
            except (OSError, ValueError):
                pass
            wait_deadline = min(DEADLINE - 2.5, time.monotonic() + wait_ms / 1000)
            wait_delay = 0.005
            while time.monotonic() < wait_deadline:
                if (job / 'wait_done').exists() or (wait_state is not None and not alive(wait_state)):
                    break
                time.sleep(wait_delay)
                wait_delay = min(0.05, wait_delay * 1.5)
        result = job_snapshot(job, {
            'offset': 0, 'limit': request.get('result_limit', 16384),
        }, 'started' if wait_ms == 0 else None)
        result.pop('finished')
        result.pop('running')
        # Account for the initial page and an optional tail in one cursor
        # update. A gap between them must remain visible to cleanup.
        contiguous = result['next_offset']
        if request.get('tail') and result['status'] in ('completed', 'killed'):
            end, limit = result['log_bytes'], request['result_limit']
            if end > contiguous:
                offset = max(contiguous, end - limit)
                result = job_snapshot(job, {'offset': offset, 'limit': limit})
                result.pop('finished')
                result.pop('running')
                if offset == contiguous:
                    contiguous = result['next_offset']
        with progress_lock(job) as progress:
            result['read_offset'] = update_read_progress(progress, 0, contiguous)
        if reclaimed_jobs:
            result['reclaimed_jobs'] = reclaimed_jobs
            result['reclaimed_bytes'] = reclaimed_bytes
        return result
    return handle_existing(root, job, request)


def wait_for_job(job, request):
    state = None
    for _ in range(100):
        try:
            state = json.loads(read_regular_text(job / 'state.json'))
            break
        except (FileNotFoundError, json.JSONDecodeError):
            time.sleep(0.01)
    if state is None:
        raise HelperError('JOB_STATE_UNAVAILABLE', 'Job worker did not publish a readable state; query again before taking action. A record abandoned before its worker started can be removed with cleanup after %d seconds.' % RESERVATION_GRACE_SECONDS)
    wait_ms = request.get('wait_ms', 50000)
    offset = request.get('offset', 0)
    until = request.get('until', 'exit')
    if type(wait_ms) is not int or not 0 <= wait_ms <= 600000:
        raise HelperError('INVALID_REQUEST', 'Invalid job wait budget')
    if type(offset) is not int or offset < 0:
        raise HelperError('INVALID_REQUEST', 'Invalid output offset')
    if until not in ('exit', 'output'):
        raise HelperError('INVALID_REQUEST', 'until must be exit or output')
    phase('wait')
    deadline = min(DEADLINE - 2.5, time.monotonic() + wait_ms / 1000)
    delay = 0.01
    while time.monotonic() < deadline:
        if (job / 'wait_done').exists() or not alive(state):
            break
        if until == 'output':
            try:
                info = (job / 'out').lstat()
                if not stat.S_ISREG(info.st_mode):
                    raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-regular job log')
                if info.st_size > offset:
                    break
            except FileNotFoundError:
                pass
        time.sleep(delay)
        delay = min(0.05, delay * 1.5)
    return state


def check_identity(job, identity):
    if not os.path.samestat(identity, require_job_directory(job)):
        raise HelperError('JOB_RECORD_INVALID', 'Job changed while waiting for its lock')


def stop_job(root, job, request, identity):
    state = wait_for_job(job, dict(request, wait_ms=0))
    with budget_lock(root, False):
        check_identity(job, identity)
        if (job / 'done').exists() or not alive(state):
            return
        (job / 'killed').touch()
        PROGRESS['committed'] = True
        signal_worker(state, signal.SIGTERM)
    # The worker owns escalation. Other jobs can start during its grace period.
    deadline = min(DEADLINE, time.monotonic() + 8)
    while alive(state) and not (job / 'done').exists() and time.monotonic() < deadline:
        time.sleep(0.05)


def handle_existing(root, job, request):
    # Waiting holds no budget lock: other jobs must remain startable and a
    # finished job must remain cleanable while a caller waits.
    identity = require_job_directory(job)
    if request['action'] == 'wait':
        wait_for_job(job, request)
        request = {**request, 'action': 'output'}
    # Acquire the per-job lock first. No global lock spans a contended
    # cursor, its fsync, or the worker's termination grace period.
    cleanup = bool(request.get('cleanup'))
    if request['action'] == 'kill':
        stop_job(root, job, request, identity)
        with budget_lock(root, False):
            check_identity(job, identity)
            return _existing_job(job, request)
    if not (job / 'state.json').exists():
        # Don't create read_state in an abandoned reservation: that would
        # refresh its directory mtime and restart the cleanup grace period.
        if cleanup:
            with budget_lock(root, True):
                check_identity(job, identity)
                if not (job / 'state.json').exists():
                    return clean_reservation(job)
        wait_for_job(job, dict(request, wait_ms=0))
    with progress_lock(job) as progress:
        with budget_lock(root, cleanup) as budget:
            check_identity(job, identity)
            result = _existing_job(job, request, progress)
            if cleanup:
                remove_record(root, budget, job, result['log_bytes'])
                result['cleaned_up'] = True
        if not cleanup:
            result['read_offset'] = update_read_progress(progress, request.get('offset', 0), result['next_offset'])
        return result


def read_progress(job):
    """Return the contiguous read cursor without creating or changing it."""
    path = job / 'read_state'
    flags = os.O_RDONLY | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return 0
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-regular job read-state file')
        raw = os.read(fd, 128)
    finally:
        os.close(fd)
    if not raw.strip():
        return 0
    try:
        value = int(raw)
    except ValueError:
        raise HelperError('JOB_RECORD_INVALID', 'Job read state is corrupt; refusing to report progress') from None
    if value < 0:
        raise HelperError('JOB_RECORD_INVALID', 'Job read state is corrupt; refusing to report progress')
    return value


@contextmanager
def progress_lock(job):
    phase('read_lock')
    path = job / 'read_state'
    flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NOFOLLOW', 0)
    with os.fdopen(os.open(path, flags, 0o600), 'r+b') as progress:
        if not stat.S_ISREG(os.fstat(progress.fileno()).st_mode):
            raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-regular job read-state file')
        acquire(progress, fcntl.LOCK_EX, 'job read-state')
        yield progress


def update_read_progress(progress, requested, next_offset, persist=True):
    phase('read_progress')
    raw = progress.read(128)
    if not raw.strip():
        current = 0
    else:
        try:
            current = int(raw)
        except ValueError:
            raise HelperError('JOB_RECORD_INVALID', 'Job read state is corrupt; refusing cleanup') from None
        if current < 0:
            raise HelperError('JOB_RECORD_INVALID', 'Job read state is corrupt; refusing cleanup')
    if requested <= current and next_offset > current:
        current = next_offset
        if not persist:
            return current
        progress.seek(0)
        progress.truncate()
        progress.write(str(current).encode('ascii'))
        progress.flush()
        os.fsync(progress.fileno())
    return current


def clean_reservation(job):
    if time.time() - job.lstat().st_mtime <= RESERVATION_GRACE_SECONDS:
        raise HelperError('JOB_STATE_UNAVAILABLE', 'Job worker has not published state; retry after the reservation grace period')
    try:
        info = (job / 'out').lstat()
        size = info.st_size if stat.S_ISREG(info.st_mode) else 0
    except FileNotFoundError:
        size = 0
    if (job / 'state.json').exists():
        raise HelperError('JOB_RECORD_INVALID', 'Job changed while it was being cleaned up')
    PROGRESS['committed'] = True
    shutil.rmtree(job)
    return {'job_id': job.name, 'status': 'lost', 'exit_code': None, 'output': '',
            'next_offset': 0, 'has_more': False, 'log_bytes': size, 'read_offset': 0,
            'cleaned_up': True,
            'warning': 'the helper exited before starting its worker; the abandoned record was removed'}


def _existing_job(job, request, progress=None):
    action = request['action']
    # kill is a control operation, not a log read. A 4-byte snapshot still
    # advances/validates the page structure but avoids returning up to 16 KiB
    # of output the caller did not request.
    result = job_snapshot(job, request if action == 'output' else {'offset': 0, 'limit': 4})
    clean = result.pop('finished')
    result.pop('running')
    if action == 'kill':
        result['read_offset'] = read_progress(job)
    if request.get('cleanup'):
        result['read_offset'] = update_read_progress(progress, request.get('offset', 0), result['next_offset'], persist=False)
        if result['has_more'] or not clean:
            if result['status'] == 'running':
                raise HelperError('JOB_NOT_CLEANABLE', 'Cleanup requires a finished job; this job is still running. Kill it or wait for it to exit')
            if result['has_more']:
                raise HelperError('JOB_NOT_CLEANABLE', 'Cleanup requires a finished job with no unread output after this chunk')
        if result.get('read_offset', 0) < result['log_bytes']:
            raise HelperError('JOB_NOT_CLEANABLE', 'Cleanup requires reading the log without gaps from offset 0 to the end; %d of %d bytes are still unread. Read from offset %d (offset="read_offset") until has_more is false, then clean up. The tail page of a large run skips bytes, so pass that read_offset instead of next_offset.' % (result['log_bytes'] - result.get('read_offset', 0), result['log_bytes'], result.get('read_offset', 0)))
        if result['status'] == 'lost':
            # The worker died, so nothing can append to this log any more.
            # Refusing forever would let one lost job consume the whole budget.
            result['warning'] = 'the job worker is missing; the log is final but its exit status is unknown'
        # The exclusive budget lock still guards removal. Close first so
        # NFS need not preserve an open cursor as a hidden .nfs file.
        progress.close()
        PROGRESS['committed'] = True
    return result


if __name__ == '__main__':
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='backslashreplace')
        except (AttributeError, ValueError):
            pass
    try:
        response = main()
        phase('response')
        print(json.dumps(response, ensure_ascii=True))
    except Exception as error:
        print(ERROR_MARK + json.dumps({
            'code': error_code(error), 'message': str(error), 'committed': PROGRESS['committed'],
        }, ensure_ascii=True), file=sys.stderr)
        sys.exit(1)
