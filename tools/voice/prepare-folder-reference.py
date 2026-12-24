"""CPU-only, sampled speaker proposals and one bounded reference recording.

This is a directory preparation CLI, not diarization, source separation, training,
speaker identification, or a production pack importer. No subtitle text is saved.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path, PureWindowsPath
import re
import subprocess
import sys
import time

AUDIO_SUFFIXES = {'.wav', '.mp3', '.flac', '.m4a', '.ogg', '.opus', '.aac', '.wma', '.aif', '.aiff'}
LIMITS = {'files': 128, 'fileBytes': 2 * 1024**3, 'totalBytes': 10 * 1024**3,
          'fileSeconds': 4 * 3600, 'totalSeconds': 24 * 3600, 'referenceWindows': 32,
          'vttBytes': 5 * 1024**2, 'samplesPerFile': 6, 'referenceCandidates': 128}
QUALITY = {'minimumRms': 0.003, 'activeFrameRms': 0.003, 'minimumActiveRatio': 0.2,
           'clippedAmplitude': 0.999, 'maximumClippedRatio': 0.001, 'maximumPeak': 1.05}


class PreparationError(Exception):
    def __init__(self, code, **details):
        super().__init__(code)
        self.code, self.details = code, details


def sha_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def verify_source_lineage(source, entries):
    """Reject any source or timing sidecar changed since the initial scan."""
    for entry in entries:
        path = safe_relative(source, entry['relativePath'])
        if sha_file(path) != entry['sha256']:
            raise PreparationError('source-changed', sourceId=entry['id'])
        if entry.get('vtt'):
            sidecar = safe_relative(source, entry['vtt']['relativePath'])
            if sha_file(sidecar) != entry['vtt']['sha256']:
                raise PreparationError('source-timing-changed', sourceId=entry['id'])


def write_json(path, value):
    temporary = path.with_suffix(path.suffix + '.pending')
    with temporary.open('x', encoding='utf-8') as destination:
        json.dump(value, destination, ensure_ascii=False, indent=2, allow_nan=False)
        destination.write('\n')
    os.replace(temporary, path)


def finite_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def safe_relative(root, relative):
    if not isinstance(relative, str) or not relative or PureWindowsPath(relative).drive or PureWindowsPath(relative).root:
        raise PreparationError('relative-path-invalid')
    normalized = relative.replace('\\', '/')
    if Path(normalized).is_absolute() or '..' in Path(normalized).parts:
        raise PreparationError('relative-path-invalid')
    result = (root / normalized).resolve(strict=True)
    if not result.is_relative_to(root) or not result.is_file():
        raise PreparationError('source-path-escaped')
    return result


def validate_output(output, workspace, source):
    output = output.resolve()
    if output == workspace or not output.is_relative_to(workspace) or output.is_relative_to(source):
        raise PreparationError('output-must-be-new-workspace-directory')
    if output.exists():
        raise PreparationError('output-already-exists')
    return output


def timestamp(value):
    match = re.fullmatch(r'(?:(\d{1,3}):)?(\d{2}):(\d{2})[.,](\d{3})', value)
    if not match:
        return None
    hours, minutes, seconds, millis = match.groups()
    if int(minutes) >= 60 or int(seconds) >= 60:
        return None
    return int(hours or 0) * 3600 + int(minutes) * 60 + int(seconds) + int(millis) / 1000


def parse_vtt_intervals(content, duration):
    """Consume only cue timing lines. Caption contents never leave this function."""
    out = set()
    for line in content.splitlines():
        if '-->' not in line:
            continue
        left, right = line.split('-->', 1)
        right = right.strip().split()
        start, end = timestamp(left.strip()), timestamp(right[0]) if right else None
        if start is not None and end is not None and 0 <= start < end and start < duration:
            out.add((start, min(end, duration)))
    return sorted(out)


def uniform(items, limit):
    if len(items) <= limit:
        return list(items)
    return [items[round(index * (len(items)-1) / (limit-1))] for index in range(limit)]


def sample_windows(cues, limit=6):
    proposals = set()
    for index, (start, end) in enumerate(cues):
        cursor = index + 1
        while end-start < 2 and cursor < len(cues) and cues[cursor][0]-end <= 0.35:
            end = max(end, cues[cursor][1]); cursor += 1
        if end-start >= 2:
            # Center an oversized caption range, never pretend to cover it all.
            length = min(8.0, end-start)
            offset = (end-start-length)/2
            proposals.add((round(start+offset, 6), round(start+offset+length, 6)))
    return uniform(sorted(proposals), limit)


def reference_candidates(start, end, cues):
    if not finite_number(start) or not finite_number(end) or start < 0 or end-start < 6:
        raise PreparationError('reference-window-invalid')
    # Preserve exact supplied short windows, keeping independently checked
    # transcripts aligned with the original start/end supplied by the caller.
    if end-start <= 15:
        return [(start, end)]
    contained = [(a, b) for a, b in cues if a >= start and b <= end]
    choices = set()
    for index, (a, b) in enumerate(contained):
        finish = b
        for next_a, next_b in contained[index+1:]:
            if next_a-finish > 0.75 or next_b-a > 15:
                break
            finish = max(finish, next_b)
        if 6 <= finish-a <= 15:
            choices.add((a, finish))
    # With no usable caption boundaries, explicitly report range-based cutting.
    return uniform(sorted(choices), 6) if choices else [
        (round(start+(end-start-12)*i/5, 6), round(start+(end-start-12)*i/5+12, 6)) for i in range(6)]


def union_seconds(windows):
    total = 0.0; prior_end = -1.0
    for start, end in sorted(windows):
        total += max(0.0, end-max(start, prior_end)); prior_end = max(prior_end, end)
    return total


def linear_gain(input_i, input_tp):
    if not finite_number(input_i) or not finite_number(input_tp):
        raise PreparationError('loudness-unmeasurable')
    desired, peak_limit = -20.0-input_i, -3.05-input_tp
    gain = min(desired, peak_limit, 18.0)
    return {'gainDb': gain, 'targetLufs': -20.0, 'maximumTruePeakDbtp': -3.0,
            'peakSafetyMarginDb': 0.05, 'maximumBoostDb': 18.0,
            'limitedBy': [name for name, cap in [('true-peak', peak_limit), ('maximum-boost', 18.0)]
                          if cap < desired and abs(gain-cap) < 1e-8]}


def select_reference(candidates):
    accepted = [item for item in candidates if item.get('quality', {}).get('accepted')
                and item.get('clusterProposal') is not None and finite_number(item.get('selectionScore'))]
    if not accepted:
        raise PreparationError('no-admissible-reference-candidate')
    return max(accepted, key=lambda item: (item['selectionScore'], -item['index']))


def quality_reasons(peak, clipped, rms, active, decoded_seconds, requested_seconds):
    reasons = []
    if peak > QUALITY['maximumPeak'] or clipped > QUALITY['maximumClippedRatio']:
        reasons.append('clipped-audio')
    if rms < QUALITY['minimumRms']:
        reasons.append('low-energy')
    if active < QUALITY['minimumActiveRatio'] or decoded_seconds < requested_seconds-0.08:
        reasons.append('no-effective-content')
    return reasons


def command(executable, arguments, timeout=90, binary=False):
    try:
        result = subprocess.run([str(executable), *arguments], capture_output=True, timeout=timeout,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except subprocess.TimeoutExpired:
        raise PreparationError('audio-process-timeout') from None
    if result.returncode:
        raise PreparationError('audio-process-failed', returnCode=result.returncode)
    return result.stdout if binary else result.stdout.decode('utf-8', errors='replace')


def audio_metadata(path, ffprobe):
    raw = command(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
                           'stream=codec_name,sample_rate,channels,duration:format=duration', '-of', 'json', str(path)])
    try:
        value = json.loads(raw); stream = value['streams'][0]
        duration = float(value.get('format', {}).get('duration') or stream['duration'])
        rate, channels = int(stream['sample_rate']), int(stream['channels'])
    except (ValueError, KeyError, IndexError, TypeError):
        raise PreparationError('audio-metadata-invalid') from None
    if not math.isfinite(duration) or not 0 < duration <= LIMITS['fileSeconds'] or not 16000 <= rate <= 192000 or not 1 <= channels <= 8:
        raise PreparationError('audio-metadata-out-of-bounds')
    return {'durationSeconds': duration, 'sampleRate': rate, 'channels': channels, 'codec': stream.get('codec_name', 'unknown')}


def companion_vtt(path):
    siblings = {item.name.casefold(): item for item in path.parent.iterdir() if item.is_file() and not item.is_symlink()}
    return next((siblings[name.casefold()] for name in (path.name+'.vtt', path.with_suffix('.vtt').name)
                 if name.casefold() in siblings), None)


class SpeakerProcessor:
    def __init__(self, model_path, ffmpeg, device='cpu'):
        # Do not instantiate CosyVoiceFrontEnd, which also loads a speech tokenizer.
        if device not in ('cpu', 'cuda'):
            raise PreparationError('speaker-device-invalid')
        if device == 'cpu':
            os.environ['CUDA_VISIBLE_DEVICES'] = ''
        os.environ['OMP_NUM_THREADS'] = os.environ['MKL_NUM_THREADS'] = '1'
        import numpy as np
        import torch
        import torchaudio
        # The configured analysis interpreter's PyTorch bundle provides CUDA/cuDNN DLLs.
        self.dll_directory = None
        if device == 'cuda' and hasattr(os, 'add_dll_directory'):
            self.dll_directory = os.add_dll_directory(str(Path(torch.__file__).parent / 'lib'))
        import onnxruntime as ort
        self.np, self.torch, self.torchaudio, self.ffmpeg = np, torch, torchaudio, ffmpeg
        torch.set_num_threads(1)
        options = ort.SessionOptions(); options.intra_op_num_threads = 1; options.inter_op_num_threads = 1
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        providers = ['CUDAExecutionProvider', 'CPUExecutionProvider'] if device == 'cuda' else ['CPUExecutionProvider']
        self.session = ort.InferenceSession(str(model_path), sess_options=options, providers=providers)
        self.session.disable_fallback()
        actual = self.session.get_providers()
        if (device == 'cpu' and actual != ['CPUExecutionProvider']) or (device == 'cuda' and (not actual or actual[0] != 'CUDAExecutionProvider')):
            raise PreparationError('speaker-provider-unavailable')
        self.versions = {'numpy': np.__version__, 'onnxruntime': ort.__version__, 'torch': torch.__version__, 'torchaudio': torchaudio.__version__}

    def analyze(self, path, metadata, start, end):
        np, torch = self.np, self.torch
        raw = command(self.ffmpeg, ['-nostdin', '-v', 'error', '-ss', str(start), '-i', str(path), '-t', str(end-start),
                      '-map', '0:a:0', '-vn', '-ar', str(metadata['sampleRate']), '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], binary=True)
        channels, rate = metadata['channels'], metadata['sampleRate']
        if not raw or len(raw) % (4*channels) or len(raw) > math.ceil((end-start+0.1)*rate)*channels*4:
            raise PreparationError('decoded-window-invalid')
        samples = np.frombuffer(raw, dtype='<f4').reshape(-1, channels).copy()
        if not np.isfinite(samples).all():
            return {'accepted': False, 'reasons': ['nonfinite-audio']}, None
        peak = float(np.abs(samples).max()); clipped = float((np.abs(samples) >= QUALITY['clippedAmplitude']).mean())
        speech = torch.from_numpy(samples.T).mean(dim=0, keepdim=True)
        if rate != 16000:
            speech = self.torchaudio.transforms.Resample(orig_freq=rate, new_freq=16000)(speech)
        mono = speech.numpy().reshape(-1)
        frame_count = len(mono)//320
        if frame_count == 0:
            return {'accepted': False, 'reasons': ['no-effective-content']}, None
        rms = float(np.sqrt(np.mean(mono**2)))
        frame_rms = np.sqrt(np.mean(mono[:frame_count*320].reshape(-1,320)**2, axis=1))
        active = float((frame_rms >= QUALITY['activeFrameRms']).mean())
        reasons = quality_reasons(peak, clipped, rms, active, len(mono)/16000, end-start)
        quality = {'accepted': not reasons, 'reasons': reasons, 'peak': peak, 'rms': rms,
                   'activeFrameRatio': active, 'clippedSampleRatio': clipped, 'decodedSeconds': len(mono)/16000,
                   'score': 0.5*active + 0.3*min(1,rms/0.05) + 0.2*min(1,peak/0.5),
                   'speechContentVerified': False, 'overlap': 'unknown'}
        if reasons:
            return quality, None
        return quality, self.embedding(speech)

    def embedding(self, speech):
        np = self.np
        features = self.torchaudio.compliance.kaldi.fbank(speech, num_mel_bins=80, dither=0, sample_frequency=16000)
        features -= features.mean(dim=0, keepdim=True)
        embedding = self.session.run(None, {self.session.get_inputs()[0].name: features.unsqueeze(0).numpy()})[0].reshape(-1)
        norm = float(np.linalg.norm(embedding))
        if not 1 <= len(embedding) <= 4096 or not np.isfinite(embedding).all() or norm <= 0:
            raise PreparationError('speaker-embedding-invalid')
        return (embedding/norm).astype(np.float32)


def loudness(path, ffmpeg):
    try:
        result = subprocess.run([str(ffmpeg), '-nostdin', '-hide_banner', '-i', str(path), '-af',
                                 'loudnorm=I=-20:TP=-3:LRA=11:print_format=json', '-f', 'null', '-'],
                                capture_output=True, timeout=90, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except subprocess.TimeoutExpired:
        raise PreparationError('loudness-measurement-timeout') from None
    if result.returncode:
        raise PreparationError('loudness-measurement-failed', returnCode=result.returncode)
    for block in reversed(re.findall(r'\{[^{}]+\}', result.stderr.decode('utf-8', errors='replace'))):
        try:
            value = json.loads(block)
            metrics = {name: float(value[key]) for name, key in [('integratedLufs','input_i'), ('truePeakDbtp','input_tp'), ('loudnessRangeLu','input_lra'), ('thresholdLufs','input_thresh')]}
            if all(math.isfinite(item) for item in metrics.values()):
                return metrics
        except (ValueError, KeyError, TypeError):
            continue
    raise PreparationError('loudness-unmeasurable')


def main():
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, help='Workspace JSON with sourceRoot/outputRoot/ffmpeg/ffprobe/campplusModel/referenceWindows')
    args = parser.parse_args()
    workspace = Path(__file__).resolve().parents[2]
    stage, output, manifest = 'config', None, None
    started = time.monotonic()
    try:
        config_path = Path(args.config).resolve(strict=True)
        if not config_path.is_relative_to(workspace):
            raise PreparationError('config-must-be-in-workspace')
        config = json.loads(config_path.read_text(encoding='utf-8-sig'))
        paths = {key: Path(config[key]).resolve(strict=True) for key in ('sourceRoot','ffmpeg','ffprobe','campplusModel')}
        source = paths['sourceRoot']
        if not source.is_dir() or any(not paths[key].is_file() for key in ('ffmpeg','ffprobe','campplusModel')):
            raise PreparationError('config-path-invalid')
        allowed = config['referenceWindows']
        if not isinstance(allowed, list) or not 1 <= len(allowed) <= LIMITS['referenceWindows']:
            raise PreparationError('reference-windows-invalid')
        requested_output = validate_output(Path(config['outputRoot']), workspace, source)
        for item in allowed:
            safe_relative(source, item['relativePath'])
            if not finite_number(item['startSeconds']) or not finite_number(item['endSeconds']) or item['startSeconds'] < 0 or item['endSeconds']-item['startSeconds'] < 6:
                raise PreparationError('reference-window-invalid')
        requested_output.mkdir(parents=True, exist_ok=False); output = requested_output
        cache = output/'cache'; cache.mkdir(); (output/'embeddings').mkdir()
        for key in ('TEMP','TMP','TMPDIR','NUMBA_CACHE_DIR','XDG_CACHE_HOME'):
            os.environ[key] = str(cache)
        sys.dont_write_bytecode = True
        manifest = {'version': 1, 'status': 'running', 'sourceRoot': str(source), 'configSha256': sha_file(config_path),
                    'scriptSha256': sha_file(Path(__file__)), 'limits': LIMITS, 'qualityThresholds': QUALITY,
                    'claims': {'samplingOnly': True, 'speakerIdentityVerified': False, 'fullDiarization': False,
                               'overlapDetectionPerformed': False, 'waveformSeparationPerformed': False,
                               'trainingPerformed': False, 'humanListeningVerified': False, 'transcriptProcessed': False},
                    'sources': [], 'samples': [], 'referenceCandidates': []}
        write_json(output/'manifest.json', manifest)
        stage = 'scan'
        audio_paths = []
        for directory, directories, files in os.walk(source, followlinks=False):
            directories[:] = [name for name in directories if not (Path(directory)/name).is_symlink()
                              and not getattr(Path(directory)/name, 'is_junction', lambda: False)()]
            for name in files:
                path = Path(directory)/name
                if path.suffix.lower() not in AUDIO_SUFFIXES or path.is_symlink():
                    continue
                if not path.resolve().is_relative_to(source):
                    raise PreparationError('source-path-escaped')
                audio_paths.append(path)
                if len(audio_paths) > LIMITS['files']:
                    raise PreparationError('too-many-audio-files')
        audio_paths.sort(key=lambda path: path.relative_to(source).as_posix().casefold())
        if not audio_paths:
            raise PreparationError('no-audio-files')
        total_bytes = total_seconds = 0
        by_path, cues_by_id = {}, {}
        for index, path in enumerate(audio_paths):
            size = path.stat().st_size; total_bytes += size
            if not 0 < size <= LIMITS['fileBytes'] or total_bytes > LIMITS['totalBytes']:
                raise PreparationError('audio-byte-limit')
            entry = {'id': f'source-{index+1:04d}', 'relativePath': path.relative_to(source).as_posix(), 'bytes': size,
                     'sha256': sha_file(path), **audio_metadata(path, paths['ffprobe'])}
            total_seconds += entry['durationSeconds']
            if total_seconds > LIMITS['totalSeconds']:
                raise PreparationError('audio-duration-limit')
            vtt = companion_vtt(path); cues = []
            if vtt:
                if vtt.stat().st_size > LIMITS['vttBytes']:
                    raise PreparationError('subtitle-byte-limit', sourceId=entry['id'])
                cues = parse_vtt_intervals(vtt.read_text(encoding='utf-8-sig'), entry['durationSeconds'])
                entry['vtt'] = {'relativePath': vtt.relative_to(source).as_posix(), 'sha256': sha_file(vtt), 'cueCount': len(cues)}
            entry['sampleWindows'] = sample_windows(cues)
            covered = union_seconds(entry['sampleWindows'])
            entry['samplingCoverage'] = {'sampledSeconds': covered, 'fileFraction': covered/entry['durationSeconds'],
                                         'captionSeconds': union_seconds(cues), 'wholeFileAnalyzed': False}
            if not cues:
                entry['samplingReason'] = 'no-usable-vtt-timing'
            manifest['sources'].append(entry); by_path[path.resolve()] = entry; cues_by_id[entry['id']] = cues
        manifest['totals'] = {'files': len(audio_paths), 'bytes': total_bytes, 'durationSeconds': total_seconds}
        write_json(output/'manifest.json', manifest)
        stage = 'cpu-speaker-sampling'
        processor = SpeakerProcessor(paths['campplusModel'], paths['ffmpeg'])
        np = processor.np
        manifest['speakerModel'] = {'sha256': sha_file(paths['campplusModel']), 'bytes': paths['campplusModel'].stat().st_size,
                                    'provider': 'CPUExecutionProvider', 'threads': 1, 'versions': processor.versions,
                                    'frontend': '16k mono mean; torchaudio Resample; kaldi fbank80 dither=0; feature mean subtraction',
                                    'embeddingNormalization': 'l2'}
        vectors, accepted_samples = [], []
        for path, entry in by_path.items():
            for start, end in entry['sampleWindows']:
                item = {'id': f'sample-{len(manifest["samples"])+1:04d}', 'sourceId': entry['id'], 'startSeconds': start,
                        'endSeconds': end, 'basis': 'vtt-timing-proposal', 'overlap': 'unknown'}
                quality, vector = processor.analyze(path, entry, start, end); item['quality'] = quality
                if vector is not None:
                    name = f'embeddings/{item["id"]}.npy'; np.save(output/name, vector, allow_pickle=False)
                    item['embedding'] = {'file': name, 'sha256': sha_file(output/name), 'dimensions': len(vector)}
                    vectors.append(vector); accepted_samples.append(item)
                manifest['samples'].append(item)
        if not vectors:
            raise PreparationError('no-valid-sampling-embeddings')
        stage = 'cluster-proposals'
        from sklearn.cluster import AgglomerativeClustering
        matrix = np.stack(vectors)
        labels = AgglomerativeClustering(n_clusters=None, metric='cosine', linkage='average', distance_threshold=0.30).fit_predict(matrix) if len(vectors)>1 else [0]
        ordered_labels = list(dict.fromkeys(int(label) for label in labels))
        proposals, members = [], {}
        for number, label in enumerate(ordered_labels):
            cluster = f'proposal-{number+1:03d}'; indices = [i for i, value in enumerate(labels) if int(value)==label]
            members[cluster] = matrix[indices]
            for index in indices:
                accepted_samples[index]['clusterProposal'] = cluster
            proposals.append({'id': cluster, 'sampleIds': [accepted_samples[i]['id'] for i in indices], 'identity': 'unverified', 'overlap': 'unknown'})
        manifest['clustering'] = {'method': 'agglomerative-average-cosine', 'distanceThreshold': 0.30,
                                  'referenceCentroidMinimumCosine': 0.65, 'thresholdCalibratedForDataset': False,
                                  'proposals': proposals, 'interpretation': 'sampled voice similarity groups, not verified persons'}
        stage = 'reference-selection'
        for window_index, window in enumerate(allowed):
            path = safe_relative(source, window['relativePath']); entry = by_path.get(path)
            if entry is None or window['endSeconds'] > entry['durationSeconds']+0.02:
                raise PreparationError('reference-window-outside-source', allowedWindowIndex=window_index)
            for start, end in reference_candidates(window['startSeconds'], window['endSeconds'], cues_by_id[entry['id']]):
                index = len(manifest['referenceCandidates'])
                if index >= LIMITS['referenceCandidates']:
                    raise PreparationError('too-many-reference-candidates')
                item = {'id': f'reference-{index+1:03d}', 'index': index, 'sourceId': entry['id'], 'sourceSha256': entry['sha256'],
                        'relativePath': entry['relativePath'], 'allowedWindowIndex': window_index,
                        'allowedStartSeconds': window['startSeconds'], 'allowedEndSeconds': window['endSeconds'],
                        'startSeconds': start, 'endSeconds': end, 'humanListeningVerified': False, 'overlap': 'unknown'}
                quality, vector = processor.analyze(path, entry, start, end); item['quality'] = quality
                if vector is not None:
                    name=f'embeddings/{item["id"]}.npy'; np.save(output/name, vector, allow_pickle=False)
                    item['embedding'] = {'file': name, 'sha256': sha_file(output/name), 'dimensions': len(vector)}
                    similarities = []
                    for cluster, cluster_vectors in members.items():
                        centroid=cluster_vectors.mean(axis=0); centroid /= max(float(np.linalg.norm(centroid)), 1e-12)
                        similarities.append((float(np.dot(vector,centroid)), cluster, float((cluster_vectors@vector).mean())))
                    cosine, cluster, mean_similarity = max(similarities)
                    item.update(centroidCosine=cosine, sameClusterMeanCosine=mean_similarity, sameClusterSamples=len(members[cluster]),
                                clusterProposal=cluster if cosine >= 0.65 else None, selectionScore=0.7*mean_similarity+0.3*quality['score'])
                manifest['referenceCandidates'].append(item)
        chosen = select_reference(manifest['referenceCandidates'])
        manifest['selection'] = {'candidateId': chosen['id'], 'rule': '0.7 * same-cluster mean cosine + 0.3 * signal-quality score',
                                 'scoreIsNotPerceptualQualityOrIdentityConfidence': True, 'allowedWindowsSha256': hashlib.sha256(json.dumps(allowed,sort_keys=True).encode()).hexdigest()}
        write_json(output/'manifest.json', manifest)
        stage = 'reference-loudness'
        selected_source = safe_relative(source, chosen['relativePath']); entry=by_path[selected_source]
        if sha_file(selected_source) != chosen['sourceSha256']:
            raise PreparationError('selected-source-changed')
        mean_pan = 'pan=mono|c0=' + '+'.join(f'{1/entry["channels"]:.12g}*c{i}' for i in range(entry['channels']))
        before_path, reference_path = output/'reference-before.wav', output/'reference.wav'
        command(paths['ffmpeg'], ['-nostdin','-v','error','-ss',str(chosen['startSeconds']),'-i',str(selected_source),
                '-t',str(chosen['endSeconds']-chosen['startSeconds']),'-map','0:a:0','-map_metadata','-1','-af',mean_pan,
                '-ar','24000','-ac','1','-c:a','pcm_f32le','-n',str(before_path)])
        before = loudness(before_path,paths['ffmpeg']); gain = linear_gain(before['integratedLufs'],before['truePeakDbtp'])
        command(paths['ffmpeg'], ['-nostdin','-v','error','-i',str(before_path),'-map_metadata','-1','-af',f'volume={gain["gainDb"]:.9f}dB',
                '-ar','24000','-ac','1','-c:a','pcm_s16le','-n',str(reference_path)])
        after = loudness(reference_path,paths['ffmpeg'])
        if after['truePeakDbtp'] > -3.0:
            raise PreparationError('normalized-reference-peak-exceeded', truePeakDbtp=after['truePeakDbtp'])
        if sha_file(selected_source) != chosen['sourceSha256']:
            raise PreparationError('selected-source-changed')
        prepared_meta = audio_metadata(reference_path, paths['ffprobe'])
        if abs(prepared_meta['durationSeconds']-(chosen['endSeconds']-chosen['startSeconds'])) > 0.08:
            raise PreparationError('prepared-duration-changed')
        manifest['reference'] = {'file':'reference.wav', 'sha256':sha_file(reference_path), **prepared_meta,
                                  'sourceId':chosen['sourceId'], 'sourceSha256':chosen['sourceSha256'], 'relativePath':chosen['relativePath'],
                                  'startSeconds':chosen['startSeconds'], 'endSeconds':chosen['endSeconds'], 'allowedWindowIndex':chosen['allowedWindowIndex'],
                                  'clusterProposal':chosen['clusterProposal'], 'transcriptStatus':'not-processed', 'humanListeningVerified':False,
                                  'normalization':{'method':'measured-linear-gain', **gain, 'before':before, 'after':after,
                                                   'targetLufsReached':abs(after['integratedLufs']+20)<=0.3,
                                                   'compressionApplied':False, 'speedChanged':False, 'universalOptimalityClaimed':False}}
        manifest['tools'] = {'ffmpeg':command(paths['ffmpeg'],['-version']).splitlines()[0],
                             'ffprobe':command(paths['ffprobe'],['-version']).splitlines()[0]}
        stage = 'source-lineage-verification'
        verify_source_lineage(source, manifest['sources'])
        manifest['sourceIntegrity'] = {'allAudioSha256Reverified': True, 'allTimingSidecarSha256Reverified': True,
                                       'verifiedAt': 'after-reference-export-before-completion'}
        manifest.update(status='complete', elapsedSeconds=time.monotonic()-started)
        write_json(output/'manifest.json',manifest); write_json(output/'completed.json',{'manifestSha256':sha_file(output/'manifest.json')})
        print(json.dumps({'status':'complete','outputRoot':str(output),'sourceFiles':len(by_path),'sampleWindows':len(manifest['samples']),
                          'clusterProposals':len(proposals),'selectedReference':chosen['id'],'sourceId':chosen['sourceId'],
                          'startSeconds':chosen['startSeconds'],'endSeconds':chosen['endSeconds'],'targetLufsReached':manifest['reference']['normalization']['targetLufsReached']},ensure_ascii=False))
        return 0
    except Exception as error:
        detail={'status':'failed','stage':stage,'code':error.code if isinstance(error,PreparationError) else 'unexpected-preparation-error',
                'exceptionType':type(error).__name__, **(error.details if isinstance(error,PreparationError) else {})}
        if output is not None:
            try:
                write_json(output/'error.json',detail)
                if manifest is not None:
                    manifest.update(status='failed',failure=detail,elapsedSeconds=time.monotonic()-started);write_json(output/'manifest.json',manifest)
            except OSError:
                pass
        print(json.dumps(detail,ensure_ascii=False),file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
