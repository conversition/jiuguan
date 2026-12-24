"""Content fingerprint helper for an explicitly resolved local runtime.

This is a candidate building block, not an attestation that a running worker
loaded these assets. It must not enable production v8 by itself. Never hashes
the app config, which may contain credentials.
"""
import hashlib
import json
import os
from pathlib import Path
import argparse
import contextlib
import sys
import importlib.metadata
import site
import sysconfig


def runtime_code_digest():
    root = Path(__file__).resolve().parent
    digest = hashlib.sha256(b'jiuguan-voice-runtime-code-v1\n')
    for name in ('model_fingerprint.py', 'worker.py', 'worker_runtime.py', 'inference_adapter.py'):
        path = root / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('voice-model-fingerprint-unavailable')
        digest.update(name.encode('utf-8') + b'\0' + path.read_bytes() + b'\0')
    return digest.hexdigest()


def _files(root, python_only=False):
    root = Path(root).resolve(strict=True)
    if not root.is_dir():
        raise ValueError('voice-model-fingerprint-unavailable')
    found = []
    for directory, subdirs, files in os.walk(root, followlinks=False):
        subdirs[:] = sorted(name for name in subdirs if name != '__pycache__')
        for name in subdirs:
            if (Path(directory) / name).is_symlink():
                raise ValueError('voice-model-fingerprint-symlink')
        for name in sorted(files):
            path = Path(directory) / name
            if python_only and path.suffix != '.py':
                continue
            if path.is_symlink() or not path.is_file():
                raise ValueError('voice-model-fingerprint-symlink')
            found.append((path.relative_to(root).as_posix(), path))
    return sorted(found)


def fingerprint(model_dir, wetext_dir, implementation_roots, adapter_file):
    """Hash every model/WeText file and Python files of the supplied source roots.

    Resolving roots and verifying they match the actual running model is the
    caller's responsibility. Python and installed distribution versions are
    included, but installed package bytes are not. No paths are returned.
    """
    groups = [('model', _files(model_dir)), ('wetext', _files(wetext_dir))]
    groups.extend((f'implementation-{i}', _files(root, True)) for i, root in enumerate(implementation_roots))
    adapter = Path(adapter_file).resolve(strict=True)
    if not adapter.is_file() or Path(adapter_file).is_symlink():
        raise ValueError('voice-model-fingerprint-unavailable')
    groups.append(('adapter', [('inference_adapter.py', adapter)]))
    runtime_root = Path(__file__).resolve().parent
    runtime_files = [(name, runtime_root / name) for name in ('model_fingerprint.py', 'worker.py', 'worker_runtime.py')]
    if any(not path.is_file() or path.is_symlink() for _, path in runtime_files):
        raise ValueError('voice-model-fingerprint-unavailable')
    groups.append(('worker-runtime', runtime_files))
    if not groups[0][1] or not groups[1][1]:
        raise ValueError('voice-model-fingerprint-unavailable')
    digest = hashlib.sha256(b'jiuguan-voice-runtime-fingerprint-v1\n')
    # Some model dependencies add vendored setuptools directories to sys.path
    # while loading. Enumerating the live sys.path would make unchanged model
    # bytes appear to have a different identity after the model is loaded.
    # Stable installation roots still detect installed package version changes.
    paths = {str(Path(path).resolve()) for path in (*site.getsitepackages(), site.getusersitepackages(),
             sysconfig.get_path('purelib'), sysconfig.get_path('platlib')) if isinstance(path, str) and path}
    distributions = sorted((dist.metadata.get('Name', '').lower(), dist.version)
                           for dist in importlib.metadata.distributions(path=sorted(paths)) if dist.metadata.get('Name'))
    digest.update(json.dumps({'python': sys.version, 'platform': sys.platform, 'packages': distributions},
                             ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n')
    count = 0
    for group, entries in groups:
        for relative, path in entries:
            before = path.stat()
            file_hash = hashlib.sha256()
            with path.open('rb') as stream:
                for piece in iter(lambda: stream.read(1024 * 1024), b''):
                    file_hash.update(piece)
            after = path.stat()
            if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino):
                raise ValueError('voice-model-fingerprint-changed')
            record = [group, relative, after.st_size, file_hash.hexdigest()]
            digest.update(json.dumps(record, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n')
            count += 1
    return {'algorithm': 'jiuguan-voice-runtime-fingerprint-v1', 'digest': digest.hexdigest(), 'files': count}


def local_candidate(cosy_root):
    """Reproduce the installed loader's two path settings without printing config."""
    root = Path(cosy_root).resolve(strict=True)
    previous = Path.cwd()
    os.chdir(root)
    sys.path.insert(0, str(root))
    try:
        from core.config_manager import ConfigManager
        from core.download import get_model_catalog
        with contextlib.redirect_stdout(sys.stderr):
            config = ConfigManager()
        raw_model = config.get('cosyvoice_model_path') or './pretrained_models'
        raw_wetext = config.get('wetext_model_path') or './pretrained_models'
        catalog = get_model_catalog(os.path.abspath('./pretrained_models'), {'cosyvoice3': raw_model, 'wetext': raw_wetext})
        model = Path(catalog['cosyvoice3'][3])
        if not (model / 'cosyvoice3.yaml').exists() and (Path(raw_model).absolute() / 'cosyvoice3.yaml').exists():
            model = Path(raw_model).absolute()
        wetext = Path(catalog['wetext'][3])
        roots = [root / 'cosyvoice', root / 'core', root / 'third_party' / 'Matcha-TTS']
        result = fingerprint(model, wetext, roots, Path(__file__).with_name('inference_adapter.py'))
        return result, model.resolve(strict=True)
    finally:
        os.chdir(previous)
        sys.path.pop(0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--cosy-root', required=True)
    args = parser.parse_args()
    try:
        candidate, _ = local_candidate(args.cosy_root)
        print(json.dumps(candidate))
    except Exception:
        print(json.dumps({'error': 'voice-model-fingerprint-unavailable'}), file=sys.stderr)
        sys.exit(1)
