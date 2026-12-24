"""Anonymous CAMPPlus similarity proposals; never identifies people.

The caller authorizes the absolute paths and keeps source/manifest revisions.
Unknown overlap, speech and emotion are not converted to verified values.
CUDA mode uses ONNX Runtime's CUDA and CPU providers together.
"""
import argparse
import importlib.util
import json
import math
from pathlib import Path
import sys


def load_backend():
    location = Path(__file__).resolve().parents[2] / 'tools/voice/prepare-folder-reference.py'
    spec = importlib.util.spec_from_file_location('voice_preparation_backend', location)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def propose(config):
    if not isinstance(config, dict) or set(config) not in ({'source', 'ffmpeg', 'ffprobe', 'model', 'windows'}, {'source', 'ffmpeg', 'ffprobe', 'model', 'windows', 'device'}):
        raise ValueError('voice-speaker-request-invalid')
    device = config.get('device', 'cpu')
    if device not in ('cpu', 'cuda'):
        raise ValueError('voice-speaker-request-invalid')
    paths = {}
    for name in ('source', 'ffmpeg', 'ffprobe', 'model'):
        path = Path(config[name])
        if not path.is_absolute() or path.is_symlink() or not path.is_file():
            raise ValueError('voice-speaker-config-invalid')
        paths[name] = path.resolve(strict=True)
    windows = config['windows']
    if not isinstance(windows, list) or not 1 <= len(windows) <= 128:
        raise ValueError('voice-speaker-window-invalid')
    ids = set()
    for w in windows:
        if not isinstance(w, dict) or set(w) != {'id', 'startMs', 'endMs'} or not isinstance(w['id'], str) or not w['id'] or len(w['id']) > 128 or w['id'] in ids:
            raise ValueError('voice-speaker-window-invalid')
        if any(isinstance(w[k], bool) or not isinstance(w[k], int) for k in ('startMs', 'endMs')) or not (0 <= w['startMs'] < w['endMs']) or w['endMs'] - w['startMs'] > 15000 or w['endMs'] - w['startMs'] < 1000:
            raise ValueError('voice-speaker-window-invalid')
        ids.add(w['id'])
    backend = load_backend()
    source_digest, model_digest = backend.sha_file(paths['source']), backend.sha_file(paths['model'])
    metadata = backend.audio_metadata(paths['source'], paths['ffprobe'])
    if any(w['endMs'] > math.ceil(metadata['durationSeconds'] * 1000) for w in windows):
        raise ValueError('voice-speaker-window-invalid')
    try:
        processor = backend.SpeakerProcessor(paths['model'], paths['ffmpeg'], device)
    except Exception:
        if device == 'cuda':
            raise ValueError('voice-speaker-cuda-unavailable')
        raise
    np = processor.np
    # Per-job centroids provide only a similarity suggestion; 0.70 has not been
    # calibrated on the user's material, so no group receives an identity.
    centroids, members, outputs = [], [], []
    for window in windows:
        quality, vector = processor.analyze(paths['source'], metadata, window['startMs']/1000, window['endMs']/1000)
        item = {'id': window['id'], 'startMs': window['startMs'], 'endMs': window['endMs'],
                'quality': quality, 'clusterProposal': None, 'overlap': 'unknown',
                'speakerIdentity': 'unknown', 'expression': 'unknown', 'status': 'needs-review'}
        if vector is not None:
            similarities = [float(np.dot(vector, centroid)) for centroid in centroids]
            index = int(np.argmax(similarities)) if similarities else -1
            if index < 0 or similarities[index] < 0.70:
                index = len(centroids); centroids.append(vector.copy()); members.append(1)
            else:
                centroid = (centroids[index] * members[index] + vector) / (members[index] + 1)
                norm = float(np.linalg.norm(centroid))
                if not math.isfinite(norm) or norm <= 0:
                    raise ValueError('voice-speaker-embedding-invalid')
                centroids[index] = centroid / norm; members[index] += 1
            item['clusterProposal'] = f'proposal-{index+1:04d}'
        outputs.append(item)
    if backend.sha_file(paths['source']) != source_digest or backend.sha_file(paths['model']) != model_digest:
        raise ValueError('voice-speaker-source-changed')
    return {'schemaVersion': 1, 'sourceSha256': source_digest, 'modelSha256': model_digest,
            'method': 'campplus-cuda-cpu-incremental-cosine-v1' if device == 'cuda' else 'campplus-cpu-incremental-cosine-v1', 'threshold': 0.70,
            'thresholdCalibrated': False, 'speakerIdentityVerified': False,
            'overlapDetectionPerformed': False, 'transcriptProcessed': False,
            'versions': processor.versions, 'windows': outputs}


def main():
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--config', type=Path)
    source.add_argument('--stdin', action='store_true')
    args = parser.parse_args()
    try:
        if args.stdin:
            raw = sys.stdin.buffer.read(128*1024 + 1)
            if len(raw) > 128*1024:
                raise ValueError('voice-speaker-config-invalid')
            config = json.loads(raw.decode('utf-8-sig'))
        else:
            if not args.config.is_absolute() or not args.config.is_file() or args.config.is_symlink() or args.config.stat().st_size > 128*1024:
                raise ValueError('voice-speaker-config-invalid')
            config = json.loads(args.config.read_text(encoding='utf-8-sig'))
        print(json.dumps(propose(config), ensure_ascii=False, allow_nan=False))
    except Exception as error:
        code = str(error) if isinstance(error, ValueError) and str(error).startswith('voice-speaker-') else 'voice-speaker-failed'
        print(json.dumps({'error': code}), file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
