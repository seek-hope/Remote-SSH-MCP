"""Remote Linux job operations, invoked over SSH with a JSON request on stdin."""
import codecs
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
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


@contextmanager
def budget_lock(root, exclusive):
    """Coordinate admission/reaping with readers using one cross-process lock."""
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(root / '.budget', flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-regular job budget lock')
        with os.fdopen(fd, 'r+b') as budget_file:
            fd = None
            fcntl.flock(budget_file, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
            yield budget_file
    finally:
        if fd is not None:
            os.close(fd)


def finished_marker(job):
    """Return the current-protocol completion marker, or None for running/lost."""
    done = job / 'done'
    return done if done.exists() else None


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
            text = decoder.decode(raw, final=len(raw) < limit and status not in ('running', 'lost'))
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
    request = json.load(sys.stdin)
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
        with budget_lock(root, True):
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
            reserved = 0
            for candidate in root.iterdir():
                if not candidate.is_dir() or candidate.is_symlink():
                    continue
                state_file = candidate / 'state.json'
                reservation_file = candidate / 'reservation.json'
                out_file = candidate / 'out'
                try:
                    reservation = 0
                    candidate_state = None
                    if state_file.exists():
                        candidate_state = json.loads(read_regular_text(state_file))
                    if reservation_file.exists() and (
                        (candidate_state is None and not (candidate / 'done').exists())
                        or (candidate_state is not None and alive(candidate_state)
                            and candidate_state.get('version', 1) >= 4 and not (candidate / 'done').exists())
                    ):
                        reservation = int(json.loads(read_regular_text(reservation_file))['bytes'])
                    # Sample retained bytes after liveness: the final write can
                    # precede worker exit between these two observations.
                    try:
                        out_info = out_file.lstat()
                    except FileNotFoundError:
                        size = 0
                    else:
                        if not stat.S_ISREG(out_info.st_mode):
                            raise ValueError('Refusing a non-regular job log')
                        size = out_info.st_size
                    size = max(size, reservation)
                    marker = finished_marker(candidate)
                    if marker is not None and retention > 0 and now - marker.stat().st_mtime > retention * 86400:
                        shutil.rmtree(candidate)
                        reclaimed_jobs += 1
                        reclaimed_bytes += size
                        continue
                    # A reservation without state.json belongs to a helper that
                    # died before spawning its worker. Nothing can finish it, so
                    # reclaiming it keeps the budget usable.
                    if (candidate_state is None and not (candidate / 'done').exists() and reservation > 0
                            and now - candidate.lstat().st_mtime > RESERVATION_GRACE_SECONDS):
                        shutil.rmtree(candidate)
                        reclaimed_jobs += 1
                        reclaimed_bytes += size
                        continue
                    # A lost job has no done marker, so the marker-based reaper
                    # never sees it. Its log stopped growing when its worker
                    # died; retention still bounds how long it may consume space.
                    if (candidate_state is not None and not alive(candidate_state)
                            and not (candidate / 'done').exists() and retention > 0
                            and now - state_file.stat().st_mtime > retention * 86400):
                        shutil.rmtree(candidate)
                        reclaimed_jobs += 1
                        reclaimed_bytes += size
                        continue
                    reserved += size
                except (OSError, ValueError, KeyError, HelperError):
                    raise HelperError('JOB_RECORD_INVALID', 'Cannot account for the existing job record %s; inspect the remote job directory' % candidate.name) from None
            if reserved + limit > total_limit:
                raise HelperError('JOB_BUDGET_EXHAUSTED', 'Remote job log budget exhausted: read and clean up finished jobs before starting another')
            job.mkdir(mode=0o700)
            (job / 'reservation.json').write_text(json.dumps({'bytes': limit}), encoding='utf-8')
            job_identity = job.lstat()
            worker = None
        try:
            (job / 'request.json').write_text(json.dumps(request), encoding='utf-8')
            with (job / 'worker.log').open('wb') as worker_log:
                worker = subprocess.Popen(
                    [sys.executable, '-I', '-X', 'utf8', '-c', WORKER, str(job), str(previous_umask)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=worker_log, start_new_session=True,
                )
            deadline = time.monotonic() + 10
            while not (job / 'ready').exists():
                if worker.poll() is not None or time.monotonic() >= deadline:
                    if (job / 'ready').exists():
                        break
                    detail = ''
                    if (job / 'worker_error').exists():
                        detail = read_regular_text(job / 'worker_error', errors='replace').strip()
                    if not detail and (job / 'worker.log').exists():
                        detail = read_regular_text(job / 'worker.log', errors='replace').strip()
                    raise HelperError('JOB_START_FAILED', 'Job failed to initialize; the job record was removed' + (': ' + detail if detail else ''))
                time.sleep(0.01)
        except Exception:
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
            with budget_lock(root, True):
                try:
                    current = job.lstat()
                    if (current.st_dev, current.st_ino) == (job_identity.st_dev, job_identity.st_ino):
                        shutil.rmtree(job)
                except (FileNotFoundError, NotADirectoryError):
                    pass
            raise
        PROGRESS['committed'] = True
        if wait_ms > 0:
            # A foreground run waits for the job to finish, up to its budget.
            wait_state = None
            try:
                wait_state = json.loads(read_regular_text(job / 'state.json'))
            except (OSError, ValueError):
                pass
            wait_deadline = time.monotonic() + wait_ms / 1000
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
        # The start/run response itself delivers the first output page. Record
        # its cursor so the next output/wait call remains contiguous.
        result['read_offset'] = update_read_progress(job, {'offset': 0}, result)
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
    deadline = time.monotonic() + wait_ms / 1000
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


def handle_existing(root, job, request):
    # Waiting holds no budget lock: other jobs must remain startable and a
    # finished job must remain cleanable while a caller waits.
    if request['action'] == 'wait':
        require_job_directory(job)
        wait_for_job(job, request)
        request = {**request, 'action': 'output'}
    # The shared lock blocks age-based reaping while a caller reads or kills a
    # job. Cleanup takes the exclusive side so two cleaners cannot interleave.
    with budget_lock(root, bool(request.get('cleanup'))):
        require_job_directory(job)
        return _existing_job(job, request)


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


def update_read_progress(job, request, result, persist=True):
    """Compute contiguous progress and optionally persist it."""
    path = job / 'read_state'
    flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(path, flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise HelperError('JOB_RECORD_INVALID', 'Refusing a non-regular job read-state file')
        with os.fdopen(fd, 'r+b') as progress:
            fd = None
            fcntl.flock(progress.fileno(), fcntl.LOCK_EX)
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
            requested = request.get('offset', 0)
            if requested <= current and result['next_offset'] > current:
                current = result['next_offset']
                if not persist:
                    return current
                progress.seek(0)
                progress.truncate()
                progress.write(str(current).encode('ascii'))
                progress.flush()
                os.fsync(progress.fileno())
            return current
    finally:
        if fd is not None:
            os.close(fd)


def _existing_job(job, request):
    action = request['action']
    state = None
    for _ in range(100):
        try:
            state = json.loads(read_regular_text(job / 'state.json'))
            break
        except (FileNotFoundError, json.JSONDecodeError):
            time.sleep(0.01)
    if state is None:
        if request.get('cleanup'):
            # Only reservation.json exists: the helper died before its worker
            # published state.json. After the grace period nothing can adopt
            # the record, so cleanup removes it and frees the budget.
            try:
                age = time.time() - job.lstat().st_mtime
                out_info = (job / 'out').lstat()
                size = out_info.st_size if stat.S_ISREG(out_info.st_mode) else 0
            except FileNotFoundError:
                size = 0
            except OSError:
                age, size = 0, 0
            if age > RESERVATION_GRACE_SECONDS:
                # handle_existing already holds the exclusive budget lock.
                info = job.lstat()
                if not stat.S_ISDIR(info.st_mode) or (job / 'state.json').exists():
                    raise HelperError('JOB_RECORD_INVALID', 'Job record changed while it was being cleaned up; inspect the remote job directory')
                shutil.rmtree(job)
                PROGRESS['committed'] = True
                return {'job_id': job.name, 'status': 'lost', 'exit_code': None, 'output': '',
                        'next_offset': 0, 'has_more': False, 'log_bytes': size, 'read_offset': 0,
                        'cleaned_up': True,
                        'warning': 'the helper exited before starting its worker; the abandoned record was removed'}
        raise HelperError('JOB_STATE_UNAVAILABLE', 'Job worker did not publish a readable state; query again before taking action. A record abandoned before its worker started can be removed with cleanup after %d seconds.' % RESERVATION_GRACE_SECONDS)
    if action == 'kill' and not (job / 'done').exists() and alive(state):
        (job / 'killed').touch()
        try:
            signal_worker(state, signal.SIGTERM)
            PROGRESS['committed'] = True
            # The worker escalates to KILL after 3 s and finishes the record
            # at most 5 s after the stop request.
            deadline = time.monotonic() + 8
            while alive(state) and not (job / 'done').exists() and time.monotonic() < deadline:
                time.sleep(0.05)
        except (ProcessLookupError, PermissionError):
            pass
    # kill is a control operation, not a log read. A 4-byte snapshot still
    # advances/validates the page structure but avoids returning up to 16 KiB
    # of output the caller did not request.
    result = job_snapshot(job, request if action == 'output' else {'offset': 0, 'limit': 4})
    clean = result.pop('finished')
    result.pop('running')
    if action == 'output':
        # Failed cleanup returns no output page, so it must not mark that page
        # as read. Successful cleanup deletes the record and needs no write.
        result['read_offset'] = update_read_progress(job, request, result, persist=not request.get('cleanup'))
    else:
        # Control actions (kill) and waits report the contiguous cursor so the
        # caller knows where an unread gap starts without another round trip.
        result['read_offset'] = read_progress(job)
    if request.get('cleanup'):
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
        PROGRESS['committed'] = True
        shutil.rmtree(job)
        result['cleaned_up'] = True
    return result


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
            'code': error_code(error), 'message': str(error), 'committed': PROGRESS['committed'],
        }, ensure_ascii=True), file=sys.stderr)
        sys.exit(1)
