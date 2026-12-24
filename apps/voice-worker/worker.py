"""Authenticated local speech worker, protocol v1 transport / lifecycle v2."""
import argparse
import hmac
import json
import math
import multiprocessing
import os
import pathlib
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from worker_runtime import VoiceRuntime, available_gpu
from inference_adapter import SYNTHESIS_VERSION, validate_speech_fields


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=17930)
    parser.add_argument('--token-file', required=True)
    parser.add_argument('--nonce', required=True)
    parser.add_argument('--user-data-dir', required=True)
    parser.add_argument('--cosy-root', required=True)
    parser.add_argument('--idle-unload-seconds', type=float, default=60.0)
    parser.add_argument('--fake', action='store_true', help='Synthetic protocol testing only')
    parser.add_argument('--fake-delay-seconds', type=float, default=0.0)
    args = parser.parse_args()
    if not math.isfinite(args.idle_unload_seconds) or not 0.1 <= args.idle_unload_seconds <= 3600:
        parser.error('idle unload must be between 0.1 and 3600 seconds')
    if not math.isfinite(args.fake_delay_seconds) or not 0 <= args.fake_delay_seconds <= 5 or (args.fake_delay_seconds and not args.fake):
        parser.error('fake delay requires fake mode and must be between 0 and 5 seconds')
    token = pathlib.Path(args.token_file).read_text(encoding='utf-8-sig').strip()
    if len(token) < 32:
        raise SystemExit('invalid token')
    sources_root = (pathlib.Path(args.user_data_dir).resolve() / 'voice/sources').resolve()
    runtime = VoiceRuntime(args.cosy_root, args.fake, args.idle_unload_seconds, args.fake_delay_seconds)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def send_json(self, status, obj):
            data = json.dumps(obj, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers(); self.wfile.write(data)

        def authorized(self):
            return hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + token)

        def do_GET(self):
            if not self.authorized():
                return self.send_json(401, {'error': 'unauthorized'})
            if self.path == '/identity':
                return self.send_json(200, {'service': 'jiuguan-voice-worker', 'version': 1,
                    'lifecycleVersion': 2, 'synthesisVersion': SYNTHESIS_VERSION, 'modelFingerprintVersion': 1, 'pid': os.getpid(), 'nonce': args.nonce,
                    'userDataRoot': str(pathlib.Path(args.user_data_dir).resolve())})
            if self.path == '/ready':
                return self.send_json(200, {**runtime.snapshot(), 'gpuFreeMiB': None if args.fake else available_gpu()})
            if self.path == '/model-fingerprint':
                # Candidate is checked again against the child which actually
                # loads the model; this endpoint never loads GPU state.
                if args.fake:
                    return self.send_json(503, {'error': 'model-fingerprint-unavailable'})
                try:
                    result = subprocess.run([sys.executable, '-B', str(pathlib.Path(__file__).with_name('model_fingerprint.py')),
                        '--cosy-root', args.cosy_root], capture_output=True, timeout=180, check=True,
                        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                    if len(result.stdout) > 4096:
                        raise ValueError()
                    candidate = json.loads(result.stdout)
                    if candidate.get('algorithm') != 'jiuguan-voice-runtime-fingerprint-v1' or not re.fullmatch('[a-f0-9]{64}', candidate.get('digest', '')):
                        raise ValueError()
                    return self.send_json(200, candidate)
                except (OSError, ValueError, TypeError, subprocess.SubprocessError, json.JSONDecodeError):
                    return self.send_json(503, {'error': 'model-fingerprint-unavailable'})
            return self.send_json(404, {'error': 'not-found'})

        def do_POST(self):
            if not self.authorized():
                return self.send_json(401, {'error': 'unauthorized'})
            if self.path == '/shutdown':
                if not runtime.close():
                    return self.send_json(409, {'error': 'busy'})
                self.send_json(200, {'stopping': True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return
            if self.path in ('/enable', '/disable', '/unload'):
                try:
                    status = runtime.control(self.path[1:])
                    return self.send_json(202 if status['unloadPending'] else 200, status)
                except RuntimeError:
                    return self.send_json(503, {'error': 'model-unload-failed'})
            if self.path != '/synthesize':
                return self.send_json(404, {'error': 'not-found'})
            try:
                size = int(self.headers.get('Content-Length', '0'))
                if size <= 0 or size > 32768:
                    raise ValueError()
                payload = json.loads(self.rfile.read(size))
                expected = payload.get('expected_model_digest')
                if expected is not None and (not isinstance(expected, str) or not re.fullmatch('[a-f0-9]{64}', expected)):
                    raise ValueError()
                fields = validate_speech_fields(payload)
                ref = pathlib.Path(payload['reference_path']).resolve(strict=True)
                if not ref.is_relative_to(sources_root) or not ref.is_file():
                    raise ValueError()
                payload = {**fields, 'reference_path': str(ref), **({'expected_model_digest': expected} if expected else {})}
            except (KeyError, TypeError, ValueError, OSError, json.JSONDecodeError):
                return self.send_json(400, {'error': 'invalid-request'})
            try:
                data = runtime.synthesize(payload)
                self.send_response(200); self.send_header('Content-Type', 'audio/wav')
                if expected:
                    self.send_header('X-Jiuguan-Model-Digest', expected)
                self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)
            except RuntimeError as exc:
                code = str(exc)
                if code not in ('disabled', 'busy', 'waiting-resource', 'model-load-failed', 'model-identity-mismatch', 'synthesis-timeout', 'synthesis-failed'):
                    code = 'synthesis-failed'
                status = 409 if code in ('busy','model-identity-mismatch') else 503 if code in ('disabled', 'waiting-resource') else 500
                self.send_json(status, {'error': code})

    server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    server.daemon_threads = True
    try:
        server.serve_forever()
    finally:
        runtime.close()
        server.server_close()


if __name__ == '__main__':
    multiprocessing.freeze_support()
    main()
