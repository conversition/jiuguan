"""One-shot or resident RVC v1/v2 subprocess. Trusted caller supplies the allowed roots.

Python 3.9 compatible. stdin: one JSON object; stdout: one JSON result. The
legacy RVC process is never exposed as a network service. This bridge does not
make untrusted PyTorch checkpoints safe: only registered trusted models may be
passed by the caller.
"""
import argparse
import contextlib
import hashlib
import json
import math
import os
import re
import stat
from pathlib import Path
import sys
import tempfile


class BridgeError(Exception):
    pass


def contained(root, relative, suffix, existing=True):
    if not isinstance(relative, str) or not relative or len(relative) > 1024:
        raise BridgeError('invalid-path')
    p = Path(relative)
    if p.anchor or ':' in relative or '..' in p.parts or p.suffix.lower() != suffix:
        raise BridgeError('invalid-path')
    try:
        base = Path(root)
        candidate = base
        # Python 3.9 is_symlink alone does not detect Windows junctions.
        for part in ('', *p.parts):
            candidate = candidate / part
            if not existing and candidate == base / p and not os.path.lexists(candidate):
                break
            info = candidate.lstat()
            if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise BridgeError('invalid-path')
        if base.resolve(strict=True) != base:
            raise BridgeError('invalid-path')
        candidate = candidate.resolve(strict=existing)
        candidate.relative_to(base)
        if candidate.suffix.lower() != suffix:
            raise BridgeError('invalid-path')
        if existing and not candidate.is_file():
            raise BridgeError('file-missing')
        if not existing and (not candidate.parent.is_dir() or candidate.exists()):
            raise BridgeError('output-unavailable')
        return candidate
    except (OSError, ValueError):
        raise BridgeError('invalid-path')


def finite_number(value, low, high, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
        raise BridgeError('invalid-' + name)
    return value


def parse_request(request, args):
    if not isinstance(request, dict) or set(request) - {'model', 'index', 'model_sha256', 'index_sha256', 'input', 'output', 'pitch', 'index_rate', 'filter_radius', 'rms_mix_rate', 'protect', 'f0_method', 'device'}:
        raise BridgeError('invalid-request')
    model = contained(args.model_root, request.get('model'), '.pth')
    source = contained(args.io_root, request.get('input'), '.wav')
    output = contained(args.io_root, request.get('output'), '.wav', existing=False)
    idx = request.get('index')
    index = contained(args.index_root, idx, '.index') if idx is not None else None
    if not args.validate_only:
        for field in (['model_sha256', 'index_sha256'] if index else ['model_sha256']):
            value = request.get(field)
            if not isinstance(value, str) or not re.fullmatch('[a-f0-9]{64}', value):
                raise BridgeError('digest-required')
    pitch = finite_number(request.get('pitch', 0), -24, 24, 'pitch')
    radius = finite_number(request.get('filter_radius', 3), 0, 7, 'filter-radius')
    if int(pitch) != pitch or int(radius) != radius:
        raise BridgeError('invalid-request')
    index_rate = finite_number(request.get('index_rate', 0.7 if index else 0), 0, 1, 'index-rate')
    if index is None and index_rate != 0:
        raise BridgeError('index-required')
    rms = finite_number(request.get('rms_mix_rate', 0.25), 0, 1, 'rms-mix-rate')
    protect = finite_number(request.get('protect', 0.33), 0, 0.5, 'protect')
    method = request.get('f0_method', 'rmvpe')
    device = request.get('device', 'cuda:0')
    if method not in ('rmvpe', 'harvest', 'pm', 'crepe') or device not in ('cuda:0', 'cpu'):
        raise BridgeError('invalid-request')
    return dict(model=model, source=source, output=output, index=index, pitch=int(pitch), radius=int(radius), index_rate=float(index_rate), rms=float(rms), protect=float(protect), method=method, device=device,
                model_sha256=request.get('model_sha256'), index_sha256=request.get('index_sha256'))


_active = {}


def verified_copy(path, expected, destination):
    # Legacy torch and FAISS reopen by filename. Give them only the bytes
    # hashed here, even if the original changes after registry resolution.
    digest = hashlib.sha256()
    with path.open('rb') as source, destination.open('xb') as target:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
            target.write(chunk)
    if digest.hexdigest() != expected:
        raise BridgeError('digest-mismatch')


def infer(params, args):
    with tempfile.TemporaryDirectory(dir=str(params['output'].parent)) as private:
        key = (params['model'], params['model_sha256'], params['device'])
        if key not in _active:
            model = Path(private) / 'model.pth'
            verified_copy(params['model'], params['model_sha256'], model)
            params['model'] = model
        if params['index']:
            index = Path(private) / 'selected.index'
            verified_copy(params['index'], params['index_sha256'], index)
            params['index'] = index
        return run_engine(params, args, key)


def run_engine(params, args, key):
    # Legacy imports use hard-coded relative paths for HuBERT/RMVPE; Config()
    # rewrites its installation, so use a read-only minimal config instead.
    root = Path(args.rvc_root).resolve(strict=True)
    if not (root / 'infer' / 'modules' / 'vc' / 'modules.py').is_file():
        raise BridgeError('rvc-install-invalid')
    os.chdir(str(root))
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    os.environ['weight_root'] = str(params['model'].parent)
    os.environ['index_root'] = str(Path(args.index_root).resolve(strict=True))
    os.environ['rmvpe_root'] = str(root / 'assets' / 'rmvpe')
    if not os.environ.get('PATH', '').startswith(str(root) + os.pathsep):
        os.environ['PATH'] = str(root) + os.pathsep + os.environ.get('PATH', '')
    cache = Path(args.io_root).resolve(strict=True) / '.rvc-cache'
    cache.mkdir(exist_ok=True)
    if not cache.is_dir() or cache.resolve(strict=True) != cache:
        raise BridgeError('invalid-path')
    os.environ['NUMBA_CACHE_DIR'] = str(cache)
    os.environ['TEMP'] = os.environ['TMP'] = str(cache)
    import torch
    import soundfile as sf
    import infer.modules.vc.modules as legacy
    from types import SimpleNamespace
    if params['device'] == 'cuda:0' and not torch.cuda.is_available():
        raise BridgeError('cuda-unavailable')
    if params['index']:
        import faiss
        try:
            # The bundled FAISS filename overload cannot open Unicode paths
            # on Windows. Read the verified bytes once via Python instead.
            with params['index'].open('rb') as source:
                idx = faiss.read_index(faiss.PyCallbackIOReader(source.read))
            if idx.ntotal < 8:
                raise ValueError('index too small')
            idx.reconstruct_n(0, min(idx.ntotal, 8))
        except Exception:
            raise BridgeError('index-invalid')
    legacy.get_index_path_from_model = lambda _: ''  # never guess another index
    cfg = SimpleNamespace(device=params['device'], is_half=params['device'].startswith('cuda'), x_pad=1, x_query=6, x_center=38, x_max=41)
    engine = _active.get(key)
    if engine is None:
        old = next(iter(_active.values()), None)
        hubert = getattr(old, 'hubert_model', None) if any(k[2] == params['device'] for k in _active) else None
        _active.clear()
        del old
        engine = legacy.VC(cfg)
        engine.get_vc(params['model'].name)
        if hubert is not None:
            engine.hubert_model = hubert
        if getattr(args, 'resident', False):
            _active[key] = engine
    # The legacy pipeline reopens the index by filename. Restrict that call
    # to the verified object for this request, then restore the module.
    with contextlib.ExitStack() as stack:
        if params['index']:
            from unittest.mock import patch

            def selected_index(path):
                if path != str(params['index']):
                    raise BridgeError('invalid-path')
                return idx

            stack.enter_context(patch.object(faiss, 'read_index', selected_index))
        status, audio = engine.vc_single(0, str(params['source']), params['pitch'], None, params['method'], '', str(params['index'] or ''), params['index_rate'], params['radius'], 0, params['rms'], params['protect'])
    if not audio or audio[0] is None or audio[1] is None or not str(status).startswith('Success.'):
        raise BridgeError('conversion-failed')
    rate, samples = audio
    fd, temp = tempfile.mkstemp(prefix='.rvc-', suffix='.wav', dir=str(params['output'].parent))
    os.close(fd)
    try:
        sf.write(temp, samples, rate, format='WAV')
        # Same-directory hard link publishes a complete file atomically and
        # fails if the requested output already exists.
        os.link(temp, str(params['output']))
    except FileExistsError:
        raise BridgeError('output-unavailable')
    finally:
        if os.path.exists(temp):
            os.unlink(temp)
    return {'sample_rate': int(rate), 'frames': len(samples)}


def main():
    parser = argparse.ArgumentParser()
    for flag in ('rvc-root', 'model-root', 'index-root', 'io-root'):
        parser.add_argument('--' + flag, required=True)
    parser.add_argument('--validate-only', action='store_true')
    parser.add_argument('--resident', action='store_true')
    args = parser.parse_args()
    for name in ('rvc_root', 'model_root', 'index_root', 'io_root'):
        setattr(args, name, os.path.abspath(getattr(args, name)))
    # Keep fd 1, sys.__stdout__ and Python logging away from the JSON pipe,
    # including native libraries and unload hooks.
    replies = os.fdopen(os.dup(sys.stdout.fileno()), 'w', encoding='utf-8')
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    if args.resident:
        while True:
            line = sys.stdin.readline(32769)
            if not line:
                break
            try:
                if len(line) > 32768:
                    while line and not line.endswith('\n'):
                        line = sys.stdin.readline(32769)
                    raise BridgeError('request-too-large')
                data = json.loads(line)
                if data in ({'op': 'unload'}, {'op': 'shutdown'}):
                    import gc
                    _active.clear()
                    gc.collect()
                    if 'torch' in sys.modules:
                        sys.modules['torch'].cuda.empty_cache()
                    print('{"ok":true,"unloaded":true}', file=replies, flush=True)
                    return 0
                params = parse_request(data, args)
                with contextlib.redirect_stdout(sys.stderr):
                    result = {'ok': True, 'validated_only': True} if args.validate_only else {'ok': True, **infer(params, args)}
            except Exception as exc:
                result = {'ok': False, 'code': str(exc) if isinstance(exc, BridgeError) else 'bridge-failed'}
            print(json.dumps(result), file=replies, flush=True)
        return 0
    try:
        text = sys.stdin.read(32769)
        if len(text) > 32768:
            raise BridgeError('request-too-large')
        params = parse_request(json.loads(text), args)
        if args.validate_only:
            result = {'ok': True, 'validated_only': True}
        else:
            # Third-party imports print startup messages. Keep stdout machine-only.
            with contextlib.redirect_stdout(sys.stderr):
                result = {'ok': True, **infer(params, args)}
        print(json.dumps(result, ensure_ascii=True), file=replies, flush=True)
        return 0
    except BridgeError as exc:
        print(json.dumps({'ok': False, 'code': str(exc)}), file=replies, flush=True)
        return 2
    except Exception:
        print(json.dumps({'ok': False, 'code': 'bridge-failed'}), file=replies, flush=True)
        return 1


if __name__ == '__main__':
    sys.exit(main())
