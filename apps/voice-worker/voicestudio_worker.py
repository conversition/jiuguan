"""Authenticated loopback bridge to a separately managed VoiceStudio backend.

The bridge never launches or terminates VoiceStudio. It accepts only a fully
local checkpoint, verifies its contents and the backend's loaded CUDA evidence,
and refuses to impersonate a previously frozen model digest.
"""
import argparse
import datetime
import hashlib
import hmac
import http.client
import io
import json
import os
from pathlib import Path
import re
import socket
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, ProxyHandler, build_opener, HTTPRedirectHandler

VERSION = 5
REFERENCE_TRIAL_VERSION = 1
HEX = re.compile(r'^[a-f0-9]{64}$')
MAX_REFERENCE = 10 * 1024 * 1024
MAX_AUDIO = 10 * 1024 * 1024


def validate_speech_fields(payload):
    if not isinstance(payload, dict): raise ValueError('invalid-request')
    text, ref = payload.get('text'), payload.get('reference_text', '')
    mode, delivery = payload.get('mode', 'cross_lingual'), payload.get('delivery', 'neutral')
    expression = payload.get('reference_expression', False)
    trial = payload.get('reference_trial') if 'reference_trial' in payload else None
    if (not isinstance(text, str) or not text.strip() or len(text)>600 or not isinstance(ref, str) or len(ref)>2000
        or any(x in value for value in (text,ref) for x in ('<|','|>','\0'))
        or mode not in ('zero_shot','cross_lingual') or delivery not in ('neutral','gentle','whisper','excited','sad','angry')
        or not isinstance(expression, bool) or expression and (mode!='zero_shot' or not ref.strip())
        or mode=='zero_shot' and not ref.strip() or isinstance(payload.get('speed',1.0),bool) or payload.get('speed',1.0)!=1.0):
        raise ValueError('invalid-request')
    if 'reference_trial' in payload:
        if (not isinstance(trial, dict) or set(trial) != {'version','target_emotion','target_delivery'}
            or type(trial['version']) is not int or trial['version'] != REFERENCE_TRIAL_VERSION
            or trial['target_emotion'] not in ('neutral','happy','sad','angry')
            or trial['target_delivery'] not in ('normal','gentle','whisper')
            or mode != 'zero_shot' or not ref.strip() or delivery != 'neutral' or expression):
            raise ValueError('invalid-request')
    return {'text':text,'reference_text':ref,'delivery':delivery,'mode':mode,'reference_expression':expression,
            **({'reference_trial':trial} if trial is not None else {})}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise HTTPError(req.full_url, code, 'redirect-refused', headers, fp)


class BackendRequestError(RuntimeError):
    def __init__(self, uncertain):
        super().__init__('voicestudio-unavailable')
        self.uncertain = uncertain


def local_backend(value):
    p = urlsplit(value)
    if p.scheme != 'http' or p.hostname not in ('127.0.0.1', '::1') or p.username or p.password or p.query or p.fragment or p.path not in ('', '/'):
        raise ValueError('backend-url-invalid')
    return value.rstrip('/')


def checkpoint_digest(root, version):
    root = Path(root)
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        raise ValueError('model-unavailable')
    if not (root / 'config.json').is_file():
        raise ValueError('model-unavailable')
    files = []
    for directory, names, filenames in os.walk(root, followlinks=False):
        names[:] = sorted(name for name in names if name not in ('.git','.cache','__pycache__'))
        if any((Path(directory)/name).is_symlink() for name in names): raise ValueError('model-invalid')
        for name in sorted(filenames):
            path=Path(directory)/name
            if path.is_symlink(): raise ValueError('model-invalid')
            if path.is_file(): files.append(path)
    if not files or not any(p.suffix in ('.safetensors', '.bin', '.pt') and p.stat().st_size > 0 for p in files):
        raise ValueError('model-unavailable')
    h = hashlib.sha256()
    h.update(json.dumps({'provider':'voicestudio','engine':'omnivoice','version':version,'protocol':VERSION},sort_keys=True).encode())
    h.update(hashlib.sha256(Path(__file__).read_bytes()).digest())
    latest = 0
    for path in files:
        before = path.stat()
        latest = max(latest, before.st_mtime_ns)
        h.update(str(path.relative_to(root)).replace('\\','/').encode('utf8') + b'\0')
        h.update(str(before.st_size).encode() + b'\0')
        with path.open('rb') as stream:
            while True:
                block = stream.read(1024 * 1024)
                if not block: break
                h.update(block)
        after = path.stat()
        if before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns:
            raise ValueError('model-identity-mismatch')
    return h.hexdigest(), latest


def multipart(fields, path):
    boundary = 'jg-' + os.urandom(16).hex()
    chunks = []
    for key, value in fields.items():
        chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode('utf8'))
    data = path.read_bytes()
    if not data or len(data) > MAX_REFERENCE:
        raise ValueError('invalid-request')
    try:
        with wave.open(io.BytesIO(data),'rb') as audio:
            if audio.getnchannels() not in (1,2) or audio.getsampwidth() not in (2,3,4) or not 8000<=audio.getframerate()<=192000 or audio.getnframes()<1 or len(audio.readframes(audio.getnframes()))!=audio.getnframes()*audio.getnchannels()*audio.getsampwidth():
                raise ValueError('invalid-request')
    except (wave.Error, EOFError): raise ValueError('invalid-request')
    chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="ref_audio"; filename="reference.wav"\r\nContent-Type: audio/wav\r\n\r\n'.encode())
    chunks.append(data)
    chunks.append(f'\r\n--{boundary}--\r\n'.encode())
    return b''.join(chunks), 'multipart/form-data; boundary=' + boundary


class Bridge:
    def __init__(self, backend, model_path, version):
        self.backend = local_backend(backend)
        requested = Path(model_path)
        if not requested.is_absolute() or requested.is_symlink(): raise ValueError('model-unavailable')
        self.model_path = requested.resolve(strict=True)
        self.version = version
        if not re.fullmatch(r'[A-Za-z0-9._-]{1,80}', version): raise ValueError('invalid-version')
        self.label = self.model_path.name
        self.enabled = False
        self.loading = False
        self.physical_loading = False
        self.warmup_pending = False
        self.warmup_observed = False
        self.busy = False
        self.in_flight = False
        self.synthesis_uncertain = False
        self.closed = False
        self.error = None
        self.generation = 0
        self.lock = threading.RLock()

    def request(self, path, body=None, content_type='application/json', timeout=15):
        headers = {'Accept':'application/json' if body is None else '*/*'}
        if body is not None: headers['Content-Type'] = content_type
        req = Request(self.backend + path, data=body, headers=headers)
        try:
            with build_opener(ProxyHandler({}), NoRedirect).open(req, timeout=timeout) as response:
                data = response.read(MAX_AUDIO + 1)
                if len(data) > MAX_AUDIO: raise BackendRequestError(True)
                return data, response.headers
        except HTTPError as error:
            # A 408 or server failure does not prove that generation stopped.
            raise BackendRequestError(not (400 <= error.code < 500 and error.code != 408)) from error
        except (OSError, URLError, http.client.HTTPException) as error:
            raise BackendRequestError(True) from error

    def get_json(self, path):
        data, _ = self.request(path)
        try: value = json.loads(data)
        except (ValueError, UnicodeDecodeError) as error: raise RuntimeError('voicestudio-invalid-response') from error
        if not isinstance(value, dict): raise RuntimeError('voicestudio-invalid-response')
        return value

    def same_model(self, value):
        if not isinstance(value, str) or not Path(value).is_absolute(): return False
        try: return Path(value).resolve(strict=True) == self.model_path
        except OSError: return False

    def probe(self, require_loaded=True):
        health = self.get_json('/health')
        if health.get('status') != 'ok' or health.get('version') != self.version: raise RuntimeError('voicestudio-version-mismatch')
        licence = self.get_json('/models/licenses/acceptance/k2-fsa/OmniVoice')
        required, accepted, state = licence.get('required'), licence.get('accepted'), licence.get('state')
        if (licence.get('repo_id') != 'k2-fsa/OmniVoice' or type(required) is not bool or type(accepted) is not bool
            or state not in ('accepted','not_required','not_accepted','terms_updated','withdrawn')
            or accepted != (state in ('accepted','not_required')) or required != (state != 'not_required')):
            raise RuntimeError('voice-voicestudio-license-invalid')
        if required and not accepted: raise RuntimeError('voice-voicestudio-license-required')
        info = self.get_json('/engines/tts')
        if info.get('active') != 'omnivoice' or not self.same_model(info.get('active_model')): raise RuntimeError('model-identity-mismatch')
        entry = next((x for x in info.get('backends', []) if isinstance(x, dict) and x.get('id') == 'omnivoice'), None)
        if not isinstance(entry, dict) or entry.get('routing_status') != 'accelerated' or not str(entry.get('effective_device') or '').lower().startswith('cuda'):
            raise RuntimeError('cuda-unverified')
        status = self.get_json('/model/status')
        if not require_loaded: return status
        if status.get('status') != 'ready' or not self.same_model(status.get('checkpoint')): raise RuntimeError('waiting-resource')
        evidence = entry.get('execution_evidence')
        if not isinstance(evidence, dict) or evidence.get('evidence_state') != 'loaded' or not str(evidence.get('actual_execution_device') or '').lower().startswith('cuda'):
            raise RuntimeError('cuda-unverified')
        if not isinstance(status.get('loaded_at'), str): raise RuntimeError('model-identity-mismatch')
        return status

    def fingerprint(self):
        before = self.probe()
        digest, latest = checkpoint_digest(self.model_path, self.version)
        try: loaded = datetime.datetime.fromisoformat(before['loaded_at'].replace('Z', '+00:00')).timestamp()
        except (ValueError, TypeError): raise RuntimeError('model-identity-mismatch')
        if latest > int((loaded + 1) * 1_000_000_000): raise RuntimeError('model-identity-mismatch')
        after = self.probe()
        if after.get('loaded_at') != before.get('loaded_at'): raise RuntimeError('model-identity-mismatch')
        return digest, before['loaded_at']

    def warm(self, revision):
        try:
            status = self.probe(False)
            with self.lock:
                if status.get('status') == 'loading': self.physical_loading = True
            if status.get('status') != 'ready':
                checkpoint_digest(self.model_path, self.version)
                # Mark before dispatch, so disable cannot hide an in-flight load.
                with self.lock:
                    if self.closed or self.generation != revision or not self.enabled: return
                    self.physical_loading = True
                    self.warmup_pending = True
                    self.warmup_observed = False
                self.request('/setup/warmup', b'{}', timeout=15)
            deadline = time.monotonic() + 600
            while time.monotonic() < deadline:
                with self.lock:
                    if self.closed or self.generation != revision: return
                status = self.get_json('/model/status')
                if status.get('status') == 'idle' and status.get('error'):
                    with self.lock:
                        self.physical_loading = False
                        self.warmup_pending = False
                    raise RuntimeError('model-load-failed')
                try:
                    self.fingerprint()
                    with self.lock:
                        if self.generation == revision: self.error = None
                    return
                except RuntimeError as error:
                    if str(error) not in ('waiting-resource', 'cuda-unverified'): raise
                time.sleep(1)
            raise RuntimeError('model-load-timeout')
        except (RuntimeError, ValueError, OSError) as error:
            with self.lock:
                if self.generation == revision: self.error = str(error); self.enabled = False
        finally:
            with self.lock:
                if self.generation == revision: self.loading = False

    def control(self, action):
        with self.lock:
            if action == 'unload': raise RuntimeError('shared-backend-unload-unsupported')
            self.generation += 1
            if action == 'disable': self.enabled = False; self.loading = False; self.error = 'voice-voicestudio-synthesis-uncertain' if self.synthesis_uncertain else None
            elif action == 'enable':
                if self.closed: raise RuntimeError('disabled')
                if self.synthesis_uncertain: raise RuntimeError('voice-voicestudio-synthesis-uncertain')
                self.enabled = True; self.loading = True; self.error = None
                threading.Thread(target=self.warm, args=(self.generation,), daemon=True).start()
            return self.snapshot(probe=False)

    def snapshot(self, probe=True):
        with self.lock: enabled, loading, busy, error = self.enabled, self.loading, self.busy, self.error
        loaded = False
        if probe:
            try:
                status = self.get_json('/model/status')
                if status.get('status') in ('idle','ready','loading'):
                    with self.lock:
                        if status['status']=='loading':
                            self.warmup_observed = True
                            self.physical_loading = True
                        elif status['status']=='ready' or (status['status']=='idle' and (not self.warmup_pending or self.warmup_observed or status.get('error'))):
                            self.warmup_pending = False
                            self.physical_loading = False
                if not loading and status.get('status')=='ready': self.probe(); loaded = True
            except (RuntimeError, OSError) as failure:
                if enabled and not loading: error = str(failure)
        with self.lock: physical_loading = self.physical_loading
        return {'enabled':enabled,'loaded':loaded,'busy':busy,'loading':loading or physical_loading,'physicalLoading':physical_loading,'unloadPending':False,
                'idleUnloadSeconds':0,'gpuFreeMiB':None,'error':error,'provider':'voicestudio','engine':'omnivoice',
                'engineVersion':self.version,'modelLabel':self.label,'device':'cuda' if loaded else None}

    def synthesize(self, payload, reference):
        with self.lock:
            if not self.enabled or self.closed: raise RuntimeError('disabled')
            if self.synthesis_uncertain: raise RuntimeError('voice-voicestudio-synthesis-uncertain')
            if self.loading: raise RuntimeError('waiting-resource')
            if self.busy or self.in_flight: raise RuntimeError('busy')
            self.in_flight = True
            self.busy = True
        try:
            expected = payload.get('expected_model_digest')
            digest, loaded_at = self.fingerprint()
            if expected and not hmac.compare_digest(expected, digest): raise RuntimeError('model-identity-mismatch')
            delivery = payload['delivery']
            # OmniVoice does not advertise graded emotion. Never silently
            # claim unsupported styles were applied.
            if delivery not in ('neutral', 'whisper') and not payload.get('reference_expression'):
                raise RuntimeError('unsupported-delivery')
            fields = {'text':payload['text'],'language':'zh','engine':'omnivoice','effect_preset':'raw',
                      'ref_text':payload['reference_text'],'stream':'false','pronounce':'false',
                      'postprocess_output':'false','denoise':'false','num_step':'32',
                      'guidance_scale':'2.0','speed':'1.0','seed':'42','max_chunk_chars':'0'}
            if delivery == 'whisper' and not payload.get('reference_expression'): fields['instruct'] = 'whisper'
            body, content_type = multipart(fields, reference)
            try:
                wav, headers = self.request('/generate', body, content_type, timeout=600)
            except BackendRequestError as error:
                if error.uncertain:
                    with self.lock:
                        self.synthesis_uncertain = True
                        self.error = 'voice-voicestudio-synthesis-uncertain'
                    raise RuntimeError('voice-voicestudio-synthesis-uncertain') from error
                raise
            if not headers.get('Content-Type', '').lower().startswith('audio/wav') or len(wav) < 44 or wav[:4] != b'RIFF' or wav[8:12] != b'WAVE': raise RuntimeError('synthesis-failed')
            dropped = headers.get('X-OmniVoice-Dropped-Chunks')
            if dropped is not None and (not dropped.isdecimal() or int(dropped)>0): raise RuntimeError('incomplete-output')
            if headers.get('X-OmniVoice-Routing', '').lower() in ('cpu_fallback', 'cpu_only', 'unavailable'): raise RuntimeError('cuda-unverified')
            after, after_loaded = self.fingerprint()
            if after != digest or after_loaded != loaded_at: raise RuntimeError('model-identity-mismatch')
            return wav, digest
        finally:
            with self.lock:
                self.in_flight = False
                self.busy = self.synthesis_uncertain


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--backend-url', default='http://127.0.0.1:3900'); parser.add_argument('--model-path', required=True)
    parser.add_argument('--voice-studio-version', required=True); parser.add_argument('--port', type=int, default=17930)
    parser.add_argument('--token-file', required=True); parser.add_argument('--nonce', required=True); parser.add_argument('--user-data-dir', required=True)
    args = parser.parse_args()
    token = Path(args.token_file).read_text(encoding='utf-8-sig').strip()
    if len(token) < 32: raise SystemExit('invalid token')
    data_root = Path(args.user_data_dir).resolve(strict=True)
    source_path = data_root / 'voice/sources'
    if source_path.is_symlink() or source_path.parent.is_symlink(): raise SystemExit('invalid sources')
    sources_root = source_path.resolve()
    if not sources_root.is_relative_to(data_root): raise SystemExit('invalid sources')
    bridge = Bridge(args.backend_url, args.model_path, args.voice_studio_version)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_): pass
        def send_json(self, status, value):
            data=json.dumps(value,ensure_ascii=False).encode('utf8');self.send_response(status);self.send_header('Content-Type','application/json; charset=utf-8');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
        def authorized(self): return hmac.compare_digest(self.headers.get('Authorization',''), 'Bearer '+token)
        def do_GET(self):
            if not self.authorized(): return self.send_json(401,{'error':'unauthorized'})
            if self.path == '/identity': return self.send_json(200,{'service':'jiuguan-voice-worker','version':1,'lifecycleVersion':2,'synthesisVersion':VERSION,'referenceTrialVersion':REFERENCE_TRIAL_VERSION,'modelFingerprintVersion':1,'pid':os.getpid(),'nonce':args.nonce,'userDataRoot':str(data_root),'provider':'voicestudio','engine':'omnivoice'})
            if self.path == '/ready': return self.send_json(200,bridge.snapshot())
            if self.path == '/model-fingerprint':
                try:
                    digest,_=bridge.fingerprint()
                    return self.send_json(200,{'algorithm':'jiuguan-voice-runtime-fingerprint-v1','digest':digest,'provider':'voicestudio','engine':'omnivoice','engineVersion':bridge.version,'modelLabel':bridge.label,'device':'cuda'})
                except (RuntimeError,ValueError,OSError): return self.send_json(503,{'error':'model-fingerprint-unavailable'})
            return self.send_json(404,{'error':'not-found'})
        def do_POST(self):
            if not self.authorized(): return self.send_json(401,{'error':'unauthorized'})
            if self.path == '/shutdown':
                with bridge.lock:
                    if bridge.in_flight: return self.send_json(409,{'error':'busy'})
                    bridge.closed=True;bridge.enabled=False;bridge.generation+=1
                self.send_json(200,{'stopping':True});threading.Thread(target=self.server.shutdown,daemon=True).start();return
            if self.path in ('/enable','/disable','/unload'):
                try: return self.send_json(200,bridge.control(self.path[1:]))
                except RuntimeError as error: return self.send_json(409,{'error':str(error)})
            if self.path != '/synthesize': return self.send_json(404,{'error':'not-found'})
            try:
                size=int(self.headers.get('Content-Length','0'))
                if size<=0 or size>32768: raise ValueError('invalid-request')
                raw=json.loads(self.rfile.read(size))
                if not isinstance(raw,dict): raise ValueError('invalid-request')
                expected=raw.get('expected_model_digest')
                if expected is not None and (not isinstance(expected,str) or not HEX.fullmatch(expected)): raise ValueError('invalid-request')
                payload={**validate_speech_fields(raw),'expected_model_digest':expected}
                if payload.get('reference_trial') is not None and expected is None: raise ValueError('invalid-request')
                reference=Path(raw['reference_path']).resolve(strict=True)
                if not reference.is_relative_to(sources_root) or not reference.is_file(): raise ValueError('invalid-request')
            except (ValueError,KeyError,TypeError,OSError,json.JSONDecodeError): return self.send_json(400,{'error':'invalid-request'})
            try:
                wav,digest=bridge.synthesize(payload,reference)
                self.send_response(200);self.send_header('Content-Type','audio/wav');self.send_header('Content-Length',str(len(wav)))
                if expected:self.send_header('X-Jiuguan-Model-Digest',digest)
                trial=payload.get('reference_trial')
                if trial is not None:
                    self.send_header('X-Jiuguan-Reference-Mode','trial-v1')
                    self.send_header('X-Jiuguan-Expression-Result','unverified')
                    self.send_header('X-Jiuguan-Target-Emotion',trial['target_emotion'])
                    self.send_header('X-Jiuguan-Target-Delivery',trial['target_delivery'])
                self.end_headers();self.wfile.write(wav)
            except (RuntimeError,ValueError,OSError) as error:
                code=str(error);status=409 if code in ('busy','model-identity-mismatch','unsupported-delivery') else 503
                self.send_json(status,{'error':code})
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler);server.daemon_threads=True
    try: server.serve_forever()
    finally:
        with bridge.lock: bridge.closed=True;bridge.enabled=False;bridge.generation+=1
        server.server_close()


if __name__ == '__main__': main()
