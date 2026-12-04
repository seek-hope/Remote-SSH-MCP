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
import subprocess
import sys
import time

DEFAULT_OUTPUT_LIMIT = 16 * 1024 * 1024
DEFAULT_TOTAL_OUTPUT_LIMIT = 256 * 1024 * 1024
DEFAULT_RETENTION_DAYS = 30


def positive_limit(name, fallback):
    value = int(os.environ.get(name, fallback))
    if value < 1:
        raise ValueError('%s must be a positive integer' % name)
    return value


def retention_days():
    value = int(os.environ.get('REMOTE_SSH_JOB_RETENTION_DAYS', DEFAULT_RETENTION_DAYS))
    if value < 0:
        raise ValueError('REMOTE_SSH_JOB_RETENTION_DAYS must be a non-negative integer')
    return value


@contextmanager
def budget_lock(root, exclusive):
    """Coordinate admission/reaping with readers using one cross-process lock."""
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / '.budget').open('a+b') as budget_file:
        fcntl.flock(budget_file, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield budget_file


def finished_marker(job, state):
    """Return the timestamp proving a job ended, or None for running/lost."""
    if state is not None and alive(state):
        return None
    done = job / 'done'
    if done.exists():
        return done
    exit_file = job / 'exit'
    if state is not None and state.get('version', 1) < 3 and exit_file.exists():
        return exit_file
    return None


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
wait_ms = int(request.get('wait_ms', 0))
result_limit = int(request.get('result_limit', 16384))
pid = os.getpid()
pgid = os.getpgrp()
session_id = os.getsid(pid)
stopping = None
lock = threading.Lock()
output_done = threading.Event()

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


def signal_members(sig):
    for member in members():
        try:
            os.kill(member, sig)
        except (ProcessLookupError, PermissionError):
            pass


def terminate(*_):
    global stopping
    if stopping is None:
        stopping = time.monotonic()
        (job / 'killed').touch()
        (job / 'wait_output').touch()
        signal_members(signal.SIGTERM)


def capture(stream):
    written = 0
    with (job / 'out').open('wb', buffering=0) as log:
        while True:
            data = os.read(stream.fileno(), 65536)
            if not data:
                break
            with lock:
                remaining = limit - written
                if remaining > 0:
                    log.write(data[:remaining])
                    written += min(remaining, len(data))
                if len(data) > remaining and stopping is None:
                    record('output_limit_exceeded', str(limit))
                    terminate()
                if wait_ms > 0 and written >= result_limit:
                    (job / 'wait_output').touch()
    output_done.set()
    # Completion is gated by the reader thread, not Popen's stream wrappers.
    (job / 'output_eof').touch()


signal.signal(signal.SIGTERM, terminate)
stamp = Path('/proc/self/stat').read_text(errors='surrogateescape').rsplit(')', 1)[1].split()[19]
record('state.json', json.dumps({'pid': pid, 'stamp': stamp, 'version': 4}))
command = job / 'command.sh'
command.write_text(request['command'], encoding='utf-8')
child = None
try:
    if stopping is None:
        input_text = request.get('stdin', '')
        child = subprocess.Popen(['bash', str(command)], cwd=request['workdir'],
                                 stdin=subprocess.PIPE if input_text else subprocess.DEVNULL,
                                 stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, umask=account_umask)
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
                    (job / 'stdin_done').touch()
            threading.Thread(target=feed_stdin, daemon=True).start()
        else:
            (job / 'stdin_done').touch()
    else:
        record('worker_error', 'job cancelled before start')
except Exception as error:
    record('worker_error', str(error))
    child = None

quiet = 0
escalated_at = 0.0
while True:
    code = child.poll() if child is not None else 127
    if code is not None:
        record('exit', str(code))
        if (job / 'output_eof').exists() or child is None:
            members_remain = False
            for _ in members():
                members_remain = True
                break
            if members_remain:
                quiet = 0
            else:
                quiet += 1
                if quiet >= 2:
                    (job / 'done').touch()
                    (job / 'wait_done').touch()
                    break
    if stopping is not None and time.monotonic() - stopping >= 3:
        now = time.monotonic()
        if now - escalated_at >= 1:
            signal_members(signal.SIGKILL)
            escalated_at = now
    time.sleep(0.05 if code is None else 0.1)
'''


def job_snapshot(job, request, status_override=None):
    state_file = job / 'state.json'
    for _ in range(100):
        try:
            state = json.loads(state_file.read_text(encoding='utf-8'))
            break
        except (FileNotFoundError, json.JSONDecodeError):
            time.sleep(0.01)
    else:
        raise ValueError('Job worker did not publish a readable state; query again before taking action')
    finished = (job / 'done').exists()
    running = alive(state) and not (finished and state.get('version', 1) >= 3)
    version = state.get('version', 1)
    exit_file = job / 'exit'
    try:
        code = int(exit_file.read_text()) if exit_file.exists() else None
    except (OSError, ValueError):
        code = None
    clean = version < 3 or finished
    status = 'running' if running else (
        'killed' if (job / 'killed').exists() and clean else
        'completed' if code is not None and clean else 'lost')
    if not running and not finished and version >= 3:
        status = 'lost'
    elif (job / 'killed').exists() and finished:
        status = 'killed'
        running = False
    if status_override is not None:
        status = status_override
    offset = request.get('offset', 0)
    limit = request.get('limit', 16384)
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 4 <= limit <= 65536:
        raise ValueError('Invalid output offset or limit (limit must be between 4 and 65536)')
    try:
        output = (job / 'out').open('rb')
    except FileNotFoundError:
        return {'job_id': job.name, 'status': status, 'exit_code': code,
                'output': '', 'next_offset': offset, 'has_more': False,
                'finished': clean, 'running': running}
    with output:
        output.seek(offset)
        raw = output.read(limit)
        decoder = codecs.getincrementaldecoder('utf-8')(errors='replace')
        text = decoder.decode(raw, final=len(raw) < limit and status not in ('running', 'lost'))
        buffered, _ = decoder.getstate()
        next_offset = offset + len(raw) - len(buffered)
        output.seek(next_offset)
        has_more = bool(output.read(1))
    result = {'job_id': job.name, 'status': status, 'exit_code': code,
              'output': text, 'next_offset': next_offset, 'has_more': has_more,
              'finished': clean, 'running': running}
    if status == 'lost':
        result['worker_missing'] = True
        result['warning'] = 'the job worker is not running; descendants may still be running'
    if (job / 'output_limit_exceeded').exists():
        result['output_limit_exceeded'] = True
        result['output_limit_bytes'] = int((job / 'output_limit_exceeded').read_text())
        if status != 'running':
            result['stop_reason'] = 'output_limit_exceeded'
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
    job_id = request['job_id'].lower()
    if not re.fullmatch(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', job_id):
        raise ValueError('Invalid job ID')
    # Keep 077 while the helper/worker create job records, and pass the
    # inherited account umask to the worker so only the user command gets it.
    previous_umask = os.umask(0o077)
    root = Path(os.environ.get('REMOTE_SSH_JOB_DIR', str(Path.home() / '.cache' / 'remote-ssh' / 'jobs')))
    job = root / job_id
    if job.is_symlink():
        raise ValueError('Refusing a symlink job directory')
    action = request['action']
    if action not in ('start', 'output', 'kill'):
        raise ValueError('Unknown job action')
    if action in ('output', 'kill') and not job.is_dir():
        raise ValueError('No job found with this ID on this remote host; check job_id and target')
    if action == 'start':
        limit = positive_limit('REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES', DEFAULT_OUTPUT_LIMIT)
        total_limit = positive_limit('REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES', DEFAULT_TOTAL_OUTPUT_LIMIT)
        if limit > total_limit:
            raise ValueError('Per-job output limit exceeds the total job log budget')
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
            reserved = 0
            for candidate in root.iterdir():
                if not candidate.is_dir() or candidate.is_symlink():
                    continue
                state_file = candidate / 'state.json'
                out_file = candidate / 'out'
                try:
                    size = out_file.stat().st_size if out_file.exists() else 0
                    candidate_state = None
                    if state_file.exists():
                        candidate_state = json.loads(state_file.read_text())
                        if alive(candidate_state) and candidate_state.get('version', 1) >= 4:
                            size = int(json.loads((candidate / 'reservation.json').read_text())['bytes'])
                    marker = finished_marker(candidate, candidate_state)
                    if marker is not None and retention > 0 and now - marker.stat().st_mtime > retention * 86400:
                        shutil.rmtree(candidate)
                        reclaimed_jobs += 1
                        reclaimed_bytes += size
                        continue
                    reserved += size
                except (OSError, ValueError, KeyError):
                    raise ValueError('Cannot account for an existing job log; inspect the remote job directory')
            if reserved + limit > total_limit:
                raise ValueError('Remote job log budget exhausted: read and clean up finished jobs before starting another')
            job.mkdir(mode=0o700)
            (job / 'reservation.json').write_text(json.dumps({'bytes': limit}), encoding='utf-8')
            worker = None
        try:
            (job / 'request.json').write_text(json.dumps(request), encoding='utf-8')
            worker = subprocess.Popen(
                [sys.executable, '-I', '-X', 'utf8', '-c', WORKER, str(job), str(previous_umask)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=(job / 'worker.log').open('wb'), start_new_session=True,
            )
            deadline = time.monotonic() + 10
            while not (job / 'ready').exists():
                if worker.poll() is not None or time.monotonic() >= deadline:
                    detail = (job / 'worker.log').read_text(errors='replace').strip()
                    raise RuntimeError('Job failed to initialize; the job record was removed' + (': ' + detail if detail else ''))
                time.sleep(0.01)
            wait_ms = request.get('wait_ms', 0)
            if type(wait_ms) is not int or not 0 <= wait_ms <= 600000:
                raise ValueError('Invalid foreground wait budget')
            request.setdefault('result_limit', 16384)
            if type(request['result_limit']) is not int or not 4 <= request['result_limit'] <= 65536:
                raise ValueError('Invalid result page size')
            if wait_ms > 0:
                wait_deadline = time.monotonic() + wait_ms / 1000
                while time.monotonic() < wait_deadline:
                    if (job / 'wait_done').exists() or (job / 'wait_output').exists() or not alive(json.loads((job / 'state.json').read_text())):
                        break
                    time.sleep(0.02)
        except Exception:
            # A worker that has not published state.json cannot be observed or
            # cleaned up later; terminate it and remove the orphan record.
            if worker is not None:
                try:
                    os.killpg(worker.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
            shutil.rmtree(job, ignore_errors=True)
            raise
        result = job_snapshot(job, {
            'offset': 0, 'limit': request.get('result_limit', 16384),
        }, 'started' if wait_ms == 0 else None)
        # Once stdin is delivered, give the reader a short opportunity to make
        # it observable without waiting for a long-running command to finish.
        if wait_ms > 0 and not result['output'] and result['status'] == 'running' and request.get('stdin'):
            time.sleep(0.05)
            result = job_snapshot(job, {
                'offset': 0, 'limit': request.get('result_limit', 16384),
            })
        result.pop('finished')
        result.pop('running')
        if reclaimed_jobs:
            result['reclaimed_jobs'] = reclaimed_jobs
            result['reclaimed_bytes'] = reclaimed_bytes
        return result
    return handle_existing(root, job, request)


def handle_existing(root, job, request):
    # The shared lock blocks age-based reaping while a caller reads or kills a
    # job. Cleanup takes the exclusive side so two cleaners cannot interleave.
    with budget_lock(root, bool(request.get('cleanup'))):
        return _existing_job(job, request)


def _existing_job(job, request):
    action = request['action']
    state = None
    for _ in range(100):
        try:
            state = json.loads((job / 'state.json').read_text(encoding='utf-8'))
            break
        except (FileNotFoundError, json.JSONDecodeError):
            time.sleep(0.01)
    if state is None:
        raise ValueError('Job worker did not publish a readable state; query again before taking action')
    if action == 'kill' and alive(state):
        (job / 'killed').touch()
        (job / 'wait_output').touch()
        try:
            if state.get('version', 1) >= 2:
                signal_worker(state, signal.SIGTERM)
                deadline = time.monotonic() + 8
                while alive(state) and time.monotonic() < deadline:
                    time.sleep(0.05)
            else:
                # Compatibility for jobs started by an older release.
                os.killpg(state['pid'], signal.SIGTERM)
                deadline = time.monotonic() + 3
                while alive(state) and time.monotonic() < deadline:
                    time.sleep(0.05)
                if alive(state):
                    os.killpg(state['pid'], signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    # kill is a control operation, not a log read. A 4-byte snapshot still
    # advances/validates the page structure but avoids returning up to 16 KiB
    # of output the caller did not request.
    result = job_snapshot(job, request if action == 'output' else {'offset': 0, 'limit': 4})
    clean = result.pop('finished')
    result.pop('running')
    if request.get('cleanup'):
        if result['status'] == 'lost':
            raise ValueError('Refusing cleanup of a lost job: its worker did not finish and descendants may still be running; verify on the remote host first')
        if result['has_more'] or not clean:
            raise ValueError('Cleanup requires a finished job with no unread output after this chunk')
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
        print(str(error), file=sys.stderr)
        sys.exit(1)
