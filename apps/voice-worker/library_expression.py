"""SenseVoice whole-window emotion suggestion; no transcript is returned.

The caller owns source authorization, GPU admission and result persistence.
Model labels are uncalibrated audio suggestions, not identity or a diagnosis.
"""
import argparse
import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys

MODEL_FILES = ('model.pt', 'config.yaml', 'configuration.json', 'am.mvn', 'chn_jpn_yue_eng_ko_spectok.bpe.model')
MODEL_HASHES = {
    'model.pt': '833ca2dcfdf8ec91bd4f31cfac36d6124e0c459074d5e909aec9cabe6204a3ea',
    'config.yaml': 'f71e239ba36705564b5bf2d2ffd07eece07b8e3f2bbf6d2c99d8df856339ac19',
    'configuration.json': '02810a7f8e9e8aee10370a265f7e799728ce25b4c00cdbf4602b303ee395a38e',
    'am.mvn': '29b3c740a2c0cfc6b308126d31d7f265fa2be74f3bb095cd2f143ea970896ae5',
    'chn_jpn_yue_eng_ko_spectok.bpe.model': 'aa87f86064c3730d799ddf7af3c04659151102cba548bce325cf06ba4da4e6a8',
}
TAGS = {'NEUTRAL': 'neutral', 'HAPPY': 'happy', 'SAD': 'sad', 'ANGRY': 'angry'}
ALL_EMOTIONS = frozenset((*TAGS, 'FEARFUL', 'DISGUSTED', 'SURPRISED', 'EMO_UNKNOWN'))


def digest_file(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def model_digest(directory):
    value = hashlib.sha256()
    for name in MODEL_FILES:
        path = directory / name
        if not path.is_file() or path.is_symlink():
            raise ValueError('voice-expression-model-invalid')
        file_hash = digest_file(path)
        if file_hash != MODEL_HASHES[name]:
            raise ValueError('voice-expression-model-invalid')
        value.update(name.encode('utf-8') + b'\0' + bytes.fromhex(file_hash))
    return value.hexdigest()


def parse_emotion(raw):
    if not isinstance(raw, str) or len(raw) > 65536:
        raise ValueError('voice-expression-response-invalid')
    found = {tag for tag in re.findall(r'<\|([A-Z_]+)\|>', raw) if tag in ALL_EMOTIONS}
    return TAGS.get(next(iter(found))) if len(found) == 1 else None


def load_engine(model):
    import torch
    if not torch.cuda.is_available():
        raise ValueError('voice-expression-cuda-unavailable')
    # No model-supplied executable code, downloads, speech transcript or logs.
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['MODELSCOPE_OFFLINE'] = '1'
    os.environ['FUNASR_DISABLE_UPDATE'] = '1'
    with open(os.devnull, 'w', encoding='utf-8') as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        from funasr import AutoModel
        # sentencepiece's native LoadFromFile uses a narrow Windows path. Read
        # the already validated model bytes via Python to support Unicode roots.
        from funasr.tokenizer.sentencepiece_tokenizer import SentencepiecesTokenizer
        import sentencepiece as spm
        def build_tokenizer(instance):
            if instance.sp is None:
                instance.sp = spm.SentencePieceProcessor()
                if not instance.sp.LoadFromSerializedProto(Path(instance.bpemodel).read_bytes()):
                    raise ValueError('voice-expression-model-invalid')
        SentencepiecesTokenizer._build_sentence_piece_processor = build_tokenizer
        engine = AutoModel(model=str(model), device='cuda:0', disable_update=True, trust_remote_code=False,
                           vad_model=None, punc_model=None, spk_model=None)
        if next(engine.model.parameters()).device.type != 'cuda':
            raise ValueError('voice-expression-device-mismatch')
    return engine


def classify(engine, pcm):
    import numpy as np
    audio = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768.0
    with contextlib.redirect_stdout(sys.stderr):
        result = engine.generate(input=audio, fs=16000, batch_size=1, language='auto', use_itn=True, output_timestamp=False, disable_pbar=True)
    if not isinstance(result, list) or len(result) != 1 or not isinstance(result[0], dict):
        raise ValueError('voice-expression-response-invalid')
    return parse_emotion(result[0].get('text'))


def analyze(source, model, ffmpeg, start, end, pcm_input=None):
    if not all(math.isfinite(v) for v in (start, end)) or start < 0 or end <= start or end-start > 30:
        raise ValueError('voice-expression-window-invalid')
    if not source.is_absolute() or source.is_symlink() or not source.is_file() or not ffmpeg.is_absolute() or ffmpeg.is_symlink() or not ffmpeg.is_file() or not model.is_absolute() or model.is_symlink() or not model.is_dir():
        raise ValueError('voice-expression-config-invalid')
    source_hash, model_hash = digest_file(source), model_digest(model)
    if pcm_input is None:
        process = subprocess.run([str(ffmpeg), '-nostdin', '-v', 'error', '-ss', str(start), '-i', str(source), '-t', str(end-start), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60, check=True)
        pcm = process.stdout
    else:
        pcm = pcm_input
    if not pcm or len(pcm) % 2 or len(pcm) > 30 * 16000 * 2 + 3200 or abs(len(pcm)/32000 - (end-start)) > 0.15:
        raise ValueError('voice-expression-window-invalid')
    emotion = classify(load_engine(model), pcm)
    if digest_file(source) != source_hash or model_digest(model) != model_hash:
        raise ValueError('voice-expression-source-changed')
    return {'version': 1, 'emotion': emotion, 'delivery': None, 'modelDigest': model_hash,
            'sourceDigest': source_hash, 'startMs': round(start*1000), 'endMs': round(end*1000),
            'device': 'cuda', 'calibrated': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', required=True, type=Path)
    parser.add_argument('--model', required=True, type=Path)
    parser.add_argument('--ffmpeg', required=True, type=Path)
    parser.add_argument('--start', required=True, type=float)
    parser.add_argument('--end', required=True, type=float)
    parser.add_argument('--pcm-input', action='store_true', help='Read bounded mono 16 kHz PCM on stdin; host owns FFmpeg lifecycle')
    args = parser.parse_args()
    try:
        pcm = sys.stdin.buffer.read(30 * 16000 * 2 + 3201) if args.pcm_input else None
        print(json.dumps(analyze(args.source, args.model, args.ffmpeg, args.start, args.end, pcm), ensure_ascii=True, allow_nan=False))
    except Exception as error:
        code = str(error) if isinstance(error, ValueError) and str(error).startswith('voice-expression-') else 'voice-expression-failed'
        print(json.dumps({'error': code}), file=sys.stderr)
        sys.exit(1)
