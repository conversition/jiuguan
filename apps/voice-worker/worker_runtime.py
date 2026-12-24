"""CPU-only controller; GPU references live in a disposable on-demand child."""
import gc
import io
import multiprocessing
import os
import pathlib
import subprocess
import sys
import threading
import time
from inference_adapter import synthesize_wav
from model_fingerprint import local_candidate, runtime_code_digest


def available_gpu():
    try:
        result = subprocess.run(['nvidia-smi', '--query-gpu=memory.free', '--format=csv,noheader,nounits'], capture_output=True, text=True, timeout=5, check=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        return int(result.stdout.splitlines()[0].strip())
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def model_process(connection, cosy_root, fake, fake_delay, controller_code_digest):
    parent = multiprocessing.parent_process()
    def watch_parent():
        # A killed HTTP controller must not leave an in-flight model behind.
        # The OS releases its CUDA context even if third-party inference hangs.
        while parent is not None:
            time.sleep(0.5)
            if not parent.is_alive():
                os._exit(0)
    threading.Thread(target=watch_parent, daemon=True).start()
    api = None
    try:
        payload = connection.recv()
        if payload is None:
            return
        expected = payload.get('expected_model_digest')
        loaded_digest = None
        if not fake:
            free = available_gpu()
            if free is None or free < 8192:
                connection.send(('error', 'waiting-resource'))
                return
            cache = pathlib.Path(__file__).resolve().parents[2] / 'runtime/voice/tmp/numba'
            cache.mkdir(parents=True, exist_ok=True)
            os.environ['NUMBA_CACHE_DIR'] = str(cache)
            os.chdir(cosy_root)
            sys.path.insert(0, cosy_root)
            try:
                if expected and runtime_code_digest() != controller_code_digest:
                    connection.send(('error', 'model-identity-mismatch'))
                    return
                before, expected_path = local_candidate(cosy_root) if expected else (None, None)
                if expected and before['digest'] != expected:
                    connection.send(('error', 'model-identity-mismatch'))
                    return
                import core.api as api
                api.api_logger.disabled = True
                api.cosyvoice = api.load_cosyvoice_model()
                if api.cosyvoice is None:
                    raise RuntimeError('model-load-failed')
                if expected:
                    after, actual_path = local_candidate(cosy_root)
                    model_path = pathlib.Path(api.cosyvoice.model_dir).resolve(strict=True)
                    if after['digest'] != expected or actual_path != expected_path or model_path != expected_path or runtime_code_digest() != controller_code_digest:
                        connection.send(('error', 'model-identity-mismatch'))
                        return
                    loaded_digest = expected
            except Exception:
                connection.send(('error', 'model-load-failed'))
                return
        elif expected:
            connection.send(('error', 'model-identity-mismatch'))
            return
        connection.send(('loaded', loaded_digest))
        while True:
            if payload is None:
                return
            try:
                if payload.get('expected_model_digest') and payload['expected_model_digest'] != loaded_digest:
                    connection.send(('error', 'model-identity-mismatch'))
                    return
                if fake:
                    import wave
                    time.sleep(fake_delay)
                    buffer = io.BytesIO()
                    with wave.open(buffer, 'wb') as wav:
                        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(16000)
                        wav.writeframes(b'\0\0' * 1600)
                else:
                    buffer = synthesize_wav(api.cosyvoice, payload)
                if buffer is None:
                    raise RuntimeError('synthesis-failed')
                data = buffer.getvalue()
                if len(data) < 44 or len(data) > 128 * 1024 * 1024 or data[:4] != b'RIFF':
                    raise RuntimeError('invalid-audio')
                connection.send(('audio', data))
                buffer = data = None
                payload = connection.recv()
            except Exception:
                connection.send(('error', 'synthesis-failed'))
                return
    except (EOFError, BrokenPipeError, OSError):
        pass
    finally:
        # Drop the public reference before process exit; exit also frees hidden
        # ONNX/CUDA handles that gc/empty_cache alone cannot reliably release.
        if api is not None:
            api.cosyvoice = None
        api = None
        gc.collect()
        torch = sys.modules.get('torch')
        if torch is not None:
            try:
                if torch.cuda.is_initialized():
                    torch.cuda.empty_cache()
                    torch.cuda.ipc_collect()
            except Exception:
                pass
        connection.close()


class VoiceRuntime:
    def __init__(self, cosy_root, fake=False, idle_seconds=60.0, fake_delay=0.0):
        self.lock = threading.RLock()
        self.cosy_root, self.fake, self.fake_delay = cosy_root, fake, fake_delay
        self.controller_code_digest = runtime_code_digest()
        self.idle_seconds = idle_seconds
        self.enabled = False
        self.loaded = self.loading = self.busy = self.unload_pending = False
        self.error = None
        self.process = self.connection = None
        self.model_digest = None
        self.last_used = time.monotonic()
        self.closed = threading.Event()
        self.monitor = threading.Thread(target=self._idle_monitor, daemon=True)
        self.monitor.start()

    def snapshot(self):
        with self.lock:
            if self.process is not None and not self.process.is_alive() and not self.busy:
                self._stop_locked()
            return {'enabled': self.enabled, 'loaded': self.loaded,
                    'ready': self.enabled and self.loaded,
                    'available': self.enabled and not self.loading and not self.unload_pending,
                    'loading': self.loading, 'busy': self.busy, 'error': self.error,
                    'unloadPending': self.unload_pending, 'idleUnloadSeconds': self.idle_seconds,
                    'modelPid': self.process.pid if self.process else None, 'loadedModelDigest': self.model_digest}

    def control(self, action):
        with self.lock:
            if self.closed.is_set():
                raise RuntimeError('disabled')
            if action == 'enable':
                self.enabled = True
                self.error = None
            elif action in ('disable', 'unload'):
                if action == 'disable':
                    self.enabled = False
                if self.busy:
                    self.unload_pending = True
                else:
                    self._stop_locked()
            else:
                raise ValueError('invalid-action')
            return self.snapshot()

    def _stop_locked(self):
        # Hold the lock until exit; never create a replacement child while the
        # previous one still owns GPU memory. Only our own child may be killed.
        process, connection = self.process, self.connection
        try:
            if process:
                try:
                    if process.is_alive() and connection:
                        try:
                            connection.send(None)
                        except (EOFError, OSError):
                            pass
                        process.join(4)
                    if process.is_alive():
                        process.terminate()
                        process.join(4)
                    if process.is_alive():
                        process.kill()
                        process.join(4)
                    if process.is_alive():
                        raise RuntimeError('model-unload-failed')
                finally:
                    if connection:
                        try:
                            connection.close()
                        except OSError:
                            pass
                    if not process.is_alive():
                        try:
                            process.close()
                        except (ValueError, OSError):
                            pass
        finally:
            self.process = self.connection = None
            self.model_digest = None
            self.loaded = self.loading = self.unload_pending = False

    def _idle_monitor(self):
        while not self.closed.wait(min(1.0, self.idle_seconds / 2)):
            with self.lock:
                if not self.busy and self.process is not None and time.monotonic() - self.last_used >= self.idle_seconds:
                    try:
                        self._stop_locked()
                    except Exception:
                        self.enabled = False
                        self.error = 'model-unload-failed'

    def synthesize(self, payload):
        with self.lock:
            if not self.enabled or self.closed.is_set():
                raise RuntimeError('disabled')
            if self.busy or self.unload_pending:
                raise RuntimeError('busy')
            expected = payload.get('expected_model_digest')
            # A v7-loaded child has no verified identity. Retire it before a
            # v8 request instead of repeatedly sending it an unverifiable job.
            if expected and self.process is not None and self.model_digest != expected:
                self._stop_locked()
            self.busy = True
            if self.process is None:
                self.loading = True
                parent, child = multiprocessing.get_context('spawn').Pipe()
                process = multiprocessing.get_context('spawn').Process(target=model_process,
                    args=(child, self.cosy_root, self.fake, self.fake_delay, self.controller_code_digest), daemon=True)
                try:
                    process.start()
                except Exception:
                    parent.close(); child.close()
                    self.busy = self.loading = False
                    raise RuntimeError('model-load-failed')
                child.close()
                self.process, self.connection = process, parent
            connection = self.connection
        failed = True
        failure_code = 'synthesis-failed'
        try:
            connection.send(payload)
            deadline = time.monotonic() + 600
            while time.monotonic() < deadline:
                if not connection.poll(min(1.0, max(0.0, deadline - time.monotonic()))):
                    continue
                kind, value = connection.recv()
                if kind == 'loaded':
                    with self.lock:
                        self.loaded, self.loading = True, False
                        self.model_digest = value
                        self.error = None
                elif kind == 'audio':
                    failed = False
                    return value
                elif kind == 'error':
                    failure_code = str(value) or 'synthesis-failed'
                    raise RuntimeError(failure_code)
                else:
                    raise RuntimeError('synthesis-failed')
            failure_code = 'synthesis-timeout'
            raise RuntimeError(failure_code)
        except (EOFError, OSError):
            raise RuntimeError('synthesis-failed') from None
        finally:
            with self.lock:
                self.busy = False
                self.loading = False
                self.last_used = time.monotonic()
                if failed:
                    self.error = failure_code
                if failed or self.unload_pending or not self.enabled:
                    try:
                        self._stop_locked()
                    except Exception:
                        if not failed:
                            raise

    def close(self):
        with self.lock:
            if self.busy:
                return False
            self.enabled = False
            self.closed.set()
            self._stop_locked()
            return True
