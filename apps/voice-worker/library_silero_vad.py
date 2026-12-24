"""Silero VAD 6.2.3, 16 kHz signed PCM on stdin.

This returns uncalibrated activity proposals, not speaker identity, overlap,
or proof that the recording is suitable for a voice reference.
"""
import argparse
import hashlib
import json
import math
import sys
import os
from pathlib import Path


def digest(path):
    value = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def load_session(model, device='cpu', ort_root=None):
    if device not in ('cpu', 'cuda'):
        raise ValueError('voice-vad-device-invalid')
    dll_directory = None
    try:
        if device == 'cuda':
            import torch
            if hasattr(os, 'add_dll_directory'):
                dll_directory = os.add_dll_directory(str(Path(torch.__file__).parent / 'lib'))
        import onnxruntime as ort
        if device == 'cuda' and (ort.__version__ != '1.22.0' or not ort_root or not Path(ort.__file__).resolve().is_relative_to(Path(ort_root).resolve())):
            raise ValueError('unverified runtime')
        import numpy as np
    except Exception as error:
        raise ValueError('voice-vad-cuda-unavailable' if device == 'cuda' else 'voice-vad-unavailable') from error
    model_hash = digest(model)
    options = ort.SessionOptions()
    options.inter_op_num_threads = 1
    options.intra_op_num_threads = 1
    try:
        session = ort.InferenceSession(model, sess_options=options, providers=['CUDAExecutionProvider','CPUExecutionProvider'] if device == 'cuda' else ['CPUExecutionProvider'])
        session.disable_fallback()
        if not session.get_providers() or session.get_providers()[0] != ('CUDAExecutionProvider' if device == 'cuda' else 'CPUExecutionProvider'):
            raise ValueError('provider unavailable')
    except Exception as error:
        raise ValueError('voice-vad-cuda-unavailable' if device == 'cuda' else 'voice-vad-unavailable') from error
    return session, model_hash, ort.__version__, dll_directory


def run(model, device='cpu', ort_root=None, stream=None, loaded=None):
    session, model_hash, version, dll_directory = loaded or load_session(model, device, ort_root)
    import numpy as np
    stream = stream or sys.stdin.buffer
    state = np.zeros((2, 1, 128), dtype=np.float32)
    context = np.zeros((1, 64), dtype=np.float32)
    intervals = []
    start = None
    pending_end = None
    samples = 0
    while True:
        chunk = stream.read(1024)
        if not chunk:
            break
        if len(chunk) % 2:
            raise ValueError('odd PCM length')
        actual = len(chunk) // 2
        if samples + actual > 16000 * 86400:
            raise ValueError('audio too long')
        data = np.zeros(512, dtype=np.float32)
        data[:actual] = np.frombuffer(chunk, dtype='<i2').astype(np.float32) / 32768.0
        joined = np.concatenate((context, data[None, :]), axis=1)
        score, state = session.run(None, {'input': joined, 'state': state, 'sr': np.array(16000, dtype=np.int64)})
        probability = float(score[0, 0])
        if not math.isfinite(probability) or probability < 0 or probability > 1:
            raise ValueError('invalid model output')
        context = joined[:, -64:]
        now = samples
        samples += actual
        if probability >= 0.5:
            if start is None:
                start = now
            pending_end = None
        elif probability < 0.35 and start is not None:
            if pending_end is None:
                pending_end = now
            if samples - pending_end >= 4000:
                intervals.append([round(start / 16), round(pending_end / 16)])
                start = None
                pending_end = None
                if len(intervals) > 100000:
                    raise ValueError('too many intervals')
    if start is not None:
        intervals.append([round(start / 16), round(samples / 16)])
    if not samples or digest(model) != model_hash:
        raise ValueError('missing audio or changed model')
    return {'schemaVersion': 1, 'method': 'silero-vad-6.2.3-onnx-cuda-cpu' if device == 'cuda' else 'silero-vad-6.2.3-onnx', 'modelSha256': model_hash,
            **({'onnxRuntimeVersion': version} if device == 'cuda' else {}),
            'sampleRate': 16000, 'samples': samples, 'threshold': 0.5, 'thresholdCalibrated': False,
            'overlapDetectionPerformed': False, 'speakerIdentityVerified': False, 'intervals': intervals}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', required=True)
    parser.add_argument('--device', choices=('cpu','cuda'), default='cpu')
    parser.add_argument('--ort-root')
    args = parser.parse_args()
    try:
        print(json.dumps(run(args.model, args.device, args.ort_root), separators=(',', ':')))
    except Exception as error:
        print(str(error) if str(error).startswith('voice-vad-') else 'voice-vad-failed', file=sys.stderr)
        sys.exit(1)
