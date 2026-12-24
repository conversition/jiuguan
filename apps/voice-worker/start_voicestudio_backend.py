"""Start the installed VoiceStudio backend with explicit on-demand TTS load.

The supported installed source is pinned by version and file hashes. Only its
startup preload coroutine is replaced; normal warmup/generation is untouched.
"""
import argparse
import hashlib
from pathlib import Path
import runpy
import sys
import tomllib

EXPECTED_VERSION = '0.5.8'
EXPECTED = {
    'backend/main.py': '7401fe250fdaba95b4c5ced7ae4cd1f55de7102fac766ef38fe1e3fbbb3a617a',
    'backend/services/model_manager.py': 'b4049a02bdc6739266009b1a93d68adb2c484170f896b912f85ad37396a0bfb0',
}


def checked_source(root):
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        raise ValueError('voicestudio-source-invalid')
    try:
        with (root / 'pyproject.toml').open('rb') as stream:
            version = tomllib.load(stream)['project']['version']
        if version != EXPECTED_VERSION:
            raise ValueError('voicestudio-version-unsupported')
        for relative, expected in EXPECTED.items():
            path = root / relative
            if path.is_symlink() or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
                raise ValueError('voicestudio-source-unsupported')
    except (KeyError, OSError, tomllib.TOMLDecodeError):
        raise ValueError('voicestudio-source-invalid') from None
    return root / 'backend' / 'main.py'


def disable_startup_preload(manager):
    if not callable(getattr(manager, 'preload_model', None)) or not callable(getattr(manager, 'get_model', None)):
        raise ValueError('voicestudio-preload-policy-unsupported')
    async def no_startup_preload():
        return None
    manager.preload_model = no_startup_preload


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--studio-root', type=Path, required=True)
    args = parser.parse_args()
    backend_main = checked_source(args.studio_root)
    sys.path.insert(0, str(args.studio_root))
    sys.path.insert(0, str(args.studio_root / 'backend'))
    from services import model_manager
    disable_startup_preload(model_manager)
    sys.argv = [str(backend_main)]
    runpy.run_path(str(backend_main), run_name='__main__')


if __name__ == '__main__':
    main()
