"""Local, bounded Whisper transcription. No download or auto-publish.

The host must authorize source/model paths and ensure the model file is trusted.
Only short candidate windows are accepted; this is not a diarization pipeline.
"""
import argparse
import contextlib
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys


def file_digest(path):
    result = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def decode_audio(model, audio, language=None):
    return model.transcribe(audio, fp16=model.device.type == 'cuda', verbose=None,
                            **({'language': language} if language else {}))


def transcribe(source, model_path, ffmpeg, start, end, pcm_input=None, device='cpu'):
    if device not in ('cpu', 'cuda'):
        raise ValueError('voice-asr-device-invalid')
    if not all(math.isfinite(x) for x in (start, end)) or start < 0 or end <= start or end - start > 30:
        raise ValueError('voice-asr-window-invalid')
    for path in (source, model_path) if pcm_input is not None else (source, model_path, ffmpeg):
        if not path.is_absolute() or not path.is_file() or path.is_symlink():
            raise ValueError('voice-asr-config-invalid')
    import numpy as np
    import torch
    import whisper
    if device == 'cuda' and not torch.cuda.is_available():
        raise ValueError('voice-asr-cuda-unavailable')
    model_hash = file_digest(model_path)
    source_hash = file_digest(source)
    if pcm_input is None:
        result = subprocess.run([str(ffmpeg), '-nostdin', '-v', 'error', '-ss', str(start), '-i', str(source),
                                 '-t', str(end-start), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000',
                                 '-f', 's16le', 'pipe:1'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=60, check=True)
        pcm_input = result.stdout
    if not pcm_input or len(pcm_input) > 30 * 16000 * 2 + 3200 or len(pcm_input) % 2:
        raise ValueError('voice-asr-audio-invalid')
    if abs(len(pcm_input) / 32000.0 - (end-start)) > 0.15:
        raise ValueError('voice-asr-window-outside-source')
    audio = np.frombuffer(pcm_input, np.int16).astype(np.float32) / 32768.0
    torch.set_num_threads(2)
    # A filename is passed, so Whisper never resolves or downloads a named model.
    with contextlib.redirect_stdout(sys.stderr):
        model = whisper.load_model(str(model_path), device=device)
        if model.device.type != device:
            raise ValueError('voice-asr-device-mismatch')
        decoded = decode_audio(model, audio)
    if file_digest(source) != source_hash or file_digest(model_path) != model_hash:
        raise ValueError('voice-asr-source-changed')
    return {'schemaVersion': 1, 'sourceSha256': source_hash, 'modelSha256': model_hash,
            'startMs': round(start*1000), 'endMs': round(end*1000),
            'text': str(decoded.get('text', '')).strip(), 'language': decoded.get('language'),
            'transcriptSource': 'whisper-machine', 'humanVerified': False, 'device': device,
            'precision': 'fp16' if device == 'cuda' else 'fp32'}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', required=True, type=Path)
    parser.add_argument('--model', required=True, type=Path)
    parser.add_argument('--ffmpeg', required=True, type=Path)
    parser.add_argument('--start', required=True, type=float)
    parser.add_argument('--end', required=True, type=float)
    parser.add_argument('--device', choices=('cpu', 'cuda'), default='cpu')
    parser.add_argument('--pcm-input', action='store_true', help='Read bounded 16 kHz mono PCM from stdin; host owns FFmpeg lifecycle')
    args = parser.parse_args()
    try:
        pcm = sys.stdin.buffer.read(30 * 16000 * 2 + 3201) if args.pcm_input else None
        # stdout may use a Windows legacy code page when redirected.  Escaped
        # JSON is portable UTF-8/ASCII and preserves Japanese and other text.
        print(json.dumps(transcribe(args.source, args.model, args.ffmpeg, args.start, args.end, pcm, args.device), ensure_ascii=True))
    except Exception as error:
        code = str(error) if isinstance(error, ValueError) and str(error).startswith('voice-asr-') else 'voice-asr-failed'
        print(json.dumps({'error': code}), file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
