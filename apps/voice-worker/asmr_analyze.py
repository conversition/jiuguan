"""Job-scoped Japanese speech proposals. Clusters and styles are uncalibrated."""
import contextlib
import io
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import unicodedata
import wave

EXT = {'.wav', '.mp3', '.flac', '.m4a', '.ogg', '.aac', '.opus'}
MAX_FILES = 256
WINDOW = 90
MAX_BYTES = 2 * 1024**3
MAX_TOTAL = 10 * 1024**3
MEDIA_OPTIONS = ['-v', 'error', '-protocol_whitelist', 'file',
                 '-format_whitelist', 'wav,mp3,flac,mov,ogg,aac']


def checked(value, directory=False):
    path = Path(value)
    if (not path.is_absolute() or path == path.parent or len(str(value)) > 2048
            or re.search(r'[\x00-\x1f]', str(value)) or path.is_reserved() or '..' in path.parts or str(path).startswith(('\\\\', '//'))
            or (os.name == 'nt' and any(':' in p or p.endswith((' ', '.')) for p in path.parts[1:]))):
        raise ValueError('unsafe path')
    for part in (*reversed(path.parents), path):
        info = part.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 1024:
            raise ValueError('link')
    if not (path.is_dir() if directory else path.is_file()):
        raise ValueError('invalid path')
    return path


def sources(config):
    files = []
    visited = total = 0

    def add(path):
        if len(files) >= MAX_FILES or path.suffix.lower() not in EXT:
            raise ValueError('invalid audio list')
        nonlocal total
        path = checked(path)
        size = path.stat().st_size
        total += size
        if not 0 < size <= MAX_BYTES or total > MAX_TOTAL:
            raise ValueError('audio size limit')
        files.append(path)

    def walk(folder, depth):
        nonlocal visited
        with os.scandir(checked(folder, True)) as entries:
            for entry in entries:
                child = Path(entry.path)
                visited += 1
                if visited > 4096:
                    raise ValueError('folder too large')
                if child.is_symlink() or getattr(child.lstat(), 'st_file_attributes', 0) & 1024:
                    raise ValueError('link')
                if child.is_dir():
                    if depth < 4:
                        walk(child, depth + 1)
                elif child.suffix.lower() in EXT:
                    add(child)

    if 'folder' in config:
        walk(config['folder'], 0)
        # Re-enumerate before decoding so Windows reparse attributes are
        # checked on every entry, including ignored files and directories.
        if 'filePaths' in config and sorted(files) != sorted(map(Path, config['filePaths'])):
            raise ValueError('source inventory changed')
    else:
        for item in config['filePaths']:
            add(Path(item))
    if not files:
        raise ValueError('empty folder')
    return sorted(files)


def duration_of(ffprobe, path):
    result = subprocess.run([str(ffprobe), *MEDIA_OPTIONS, '-select_streams', 'a:0',
                             '-show_entries', 'format=duration:stream=channels,sample_rate',
                             '-of', 'json', str(checked(path))], stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=20, check=True)
    info = json.loads(result.stdout)
    stream = info['streams'][0]
    seconds = float(info['format']['duration'])
    if not (0 < seconds <= 4*3600 and 1 <= int(stream['channels']) <= 8
            and 8000 <= int(stream['sample_rate']) <= 192000):
        raise ValueError('invalid audio metadata')
    return seconds, int(stream["channels"])


def scan_plan(tracks):
    # First give every track one window. Divide the remaining budget by
    # uncovered duration, then span the entire track, including its tail.
    counts = [1] * len(tracks)
    for _ in range(MAX_FILES - len(tracks)):
        i = max(range(len(tracks)), key=lambda i: tracks[i][1]/counts[i], default=None)
        if i is None or tracks[i][1] <= WINDOW*counts[i]:
            break
        counts[i] += 1
    for i in range(max(counts, default=0)):
        for (path, duration), n in zip(tracks, counts):
            if i < n:
                span = max(0., duration - WINDOW)
                yield path, span*i/(n-1) if n > 1 else span/2


def decode(ffmpeg, path, offset, duration, rate=16000):
    if not 0 < duration <= WINDOW or rate not in (16000, 24000) or not 0 <= offset <= 14400:
        raise ValueError('invalid decode window')
    limit = math.ceil(rate*duration)
    return subprocess.run([str(ffmpeg), '-nostdin', *MEDIA_OPTIONS, '-ss', str(offset),
                           '-i', str(checked(path)), '-t', str(duration), '-vn', '-map', '0:a:0',
                           '-ac', '1', '-ar', str(rate), '-af', f'aresample={rate},atrim=end_sample={limit}',
                           '-f', 's16le', 'pipe:1'], stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=90, check=True).stdout


def proposal_score(f):
    if not all(math.isfinite(v) for v in f.values()):
        raise ValueError('invalid proposal features')
    vitality = min(1., f['f0StdHz']/35) * min(1., f['voicedRatio']/.5)
    return f['speechRatio']*(1-f['spectralFlatness'])*(1+.08*vitality)


def main_channel(pair):
    import numpy as np
    power = np.mean(pair**2, axis=0)
    # First differences emphasize breath detail. Bound their influence on RMS.
    clarity = np.mean(np.diff(pair, axis=0)**2, axis=0)/(power+1e-12)
    db = 10*np.log10(power+1e-12)
    rank = db + np.minimum(clarity, 1.)
    mono = pair.mean(axis=1)
    if abs(db[0]-db[1]) >= 3 or abs(rank[0]-rank[1]) >= 3 or np.mean(mono**2) < .25*max(power):
        return pair[:, np.argmax(rank)]
    return mono


def dereverb_session(path):
    if not path:
        return None
    try:
        model = checked(path)
    except FileNotFoundError:
        return None
    info = model.stat()
    if model.suffix.lower() != '.onnx' or info.st_nlink != 1 or not 0 < info.st_size <= 256*1024**2:
        raise ValueError('invalid model')
    try:
        import onnxruntime as ort
        # Load a standalone model, without resolving external tensor paths.
        with model.open('rb') as source:
            data = source.read(info.st_size+1)
        if len(data) != info.st_size:
            raise ValueError('model changed')
        session = ort.InferenceSession(data, providers=['CUDAExecutionProvider'])
        session.disable_fallback()
        if session.get_providers()[:1] != ['CUDAExecutionProvider']:
            raise RuntimeError('CUDA required')
        return session
    except (ImportError, OSError, RuntimeError):
        print('MDX unavailable, using original channel', file=sys.stderr)
        return None


def configured_dereverb(config):
    if config.get('enableDereverb') is True:
        return dereverb_session(config.get('dereverbModel'))
    return None


def dry_voice(audio, session):
    if session is None:
        return audio
    import numpy as np
    import torch
    hop, fft, trim = 1024, 6144, 3072
    size = hop*511
    stride = size-2*trim
    padded = np.pad(audio, (trim, trim+(-len(audio)) % stride))
    window = torch.hann_window(fft)
    parts = []
    for start in range(0, len(audio), stride):
        x = torch.from_numpy(padded[start:start+size])
        spec = torch.stft(x, fft, hop, window=window, return_complex=True)
        channels = torch.view_as_real(spec[:-1]).permute(2, 0, 1).repeat(2, 1, 1)
        pred = session.run(None, {session.get_inputs()[0].name: channels[None].numpy()})[0]
        stereo = torch.from_numpy(pred).reshape(2, 2, trim, 512)
        noise = torch.view_as_complex(stereo.mean(0).permute(1, 2, 0).contiguous())
        # FoxJoy's main vocal is the residual (mix minus predicted ambience).
        spec[:-1] -= noise
        parts.append(torch.istft(spec, fft, hop, window=window)[trim:-trim].numpy())
    return np.concatenate(parts)[:len(audio)]


def trim_edges(audio):
    import numpy as np
    active = np.flatnonzero(abs(audio) > .003*np.max(abs(audio)))
    if not len(active):
        return audio
    start = max(0, min(active[0]-4410, len(audio)-132300))
    return audio[start:max(start+132300, active[-1]+4411)]


def reference(ffmpeg, item, channels, session):
    import numpy as np
    duration = len(item['pcm'])/32000
    if len(item['pcm']) % 2 or not 3 <= duration <= 12 or not 0 <= item['start'] <= 14400 or not 1 <= channels <= 8:
        raise ValueError('invalid reference window')
    count = min(channels, 2)
    raw = subprocess.run([str(ffmpeg), '-nostdin', *MEDIA_OPTIONS, '-ss', str(item['start']),
                          '-i', str(checked(item['path'])), '-t', str(duration), '-vn',
                          '-map', '0:a:0', '-ac', str(count), '-ar', '44100',
                          '-af', 'aresample=44100,atrim=end_sample=529200', '-f', 'f32le', 'pipe:1'],
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=90, check=True).stdout
    if len(raw) % (4*count) or not 3*44100*count*4 <= len(raw) <= 12*44100*count*4:
        return b''
    samples = np.frombuffer(raw, '<f4')
    if not np.isfinite(samples).all() or np.max(abs(samples)) > 8:
        return b''
    mono = main_channel(samples.reshape(-1, 2)) if count == 2 else samples
    dry = dry_voice(mono, session)
    if dry.shape != mono.shape or not np.isfinite(dry).all() or np.max(abs(dry)) > 8:
        return b''
    audio = trim_edges(dry)
    peak = float(np.max(abs(audio)))
    if peak:
        rms = float(np.sqrt(np.mean(audio**2)))
        gain = min(10**(14/20), .1/max(rms, 1e-12), 10**(-3/20)/peak)
        audio = audio * np.float32(gain)
    # Keep float headroom until after resampling. Converting straight to s16
    # can clip overshoots before the final peak check.
    resampled = subprocess.run([str(ffmpeg), '-nostdin', '-v', 'error', '-f', 'f32le', '-ar', '44100',
                           '-ac', '1', '-i', 'pipe:0',
                           '-t', '12', '-ar', '24000', '-f', 'f32le', 'pipe:1'], input=audio.tobytes(),
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=90, check=True).stdout
    if len(resampled) % 4 or not 3*96000 <= len(resampled) <= 12*96000:
        return b''
    out = np.frombuffer(resampled, '<f4').astype(np.float64)
    peak = float(np.max(abs(out)))
    if not 0 < peak <= 8:
        return b''
    scale = min(32768., math.floor(32768 * 10**(-3/20)) / peak)
    pcm = np.rint(out * scale).astype('<i2')
    return pcm.tobytes() if pcm.any() else b''


def segments(audio, intervals):
    # Merge short pauses, then cut long speech near the lowest 20 ms RMS.
    import numpy as np
    groups = []
    for a, b in intervals:
        if groups and a - groups[-1][1] <= 600:
            groups[-1][1] = b
        else:
            groups.append([a, b])
    for a, b in groups:
        start, end = max(0, a-100)*16, min(len(audio), (b+120)*16)
        while end-start >= 48000:
            stop = end
            if end-start > 192000:
                frames = audio[start+96000:start+144000].reshape(-1, 320)
                stop = start+96000+int(np.argmin((frames**2).mean(axis=1)))*320
            active = sum(max(0, min(stop, y*16)-max(start, x*16)) for x, y in intervals)
            yield start, stop, active/(stop-start)
            start = stop


def features(audio, ratio):
    import numpy as np
    frames = audio[:len(audio)//640*640].reshape(-1, 640)
    envelope = np.sqrt(np.mean(frames**2, axis=1))
    power = abs(np.fft.rfft(frames*np.hanning(640), n=1280))**2
    spectrum = power[:, :641]
    flatness = np.exp(np.log(spectrum+1e-12).mean(axis=1))/(spectrum.mean(axis=1)+1e-12)
    corr = np.fft.irfft(power)
    lag = corr[:, 36:229].argmax(axis=1)+36
    strength = corr[np.arange(len(lag)), lag]/(corr[:, 0]+1e-9)
    pitch = 16000/lag[strength > .32]
    return dict(rmsVariation=float(envelope.std()/(envelope.mean()+1e-12)),
                rmsDb=float(10*np.log10(np.mean(audio**2)+1e-12)), speechRatio=ratio,
                f0MeanHz=float(pitch.mean()) if pitch.size else 0.,
                f0StdHz=float(pitch.std()) if pitch.size else 0.,
                breathinessRatio=float(spectrum[:, 240:].sum()/(spectrum.sum()+1e-12)),
                spectralFlatness=float(np.median(flatness)), voicedRatio=len(pitch)/len(frames))


def bucket(f, emotion=None, baseline=200, typical_db=-24):
    if not all(math.isfinite(v) for v in f.values()):
        return None
    db, breath, pitch, spread = (f[k] for k in ('rmsDb', 'breathinessRatio', 'f0MeanHz', 'f0StdHz'))
    if (f['speechRatio'] < .55 or db < -52 or f['spectralFlatness'] > .4 or breath > .72
            or emotion == 'angry'):
        return None
    # A quiet ASMR recording can have a very wide absolute pitch range.
    # Compare against the dominant speaker, keeping distinct evidence for
    # a low, subdued register and for weakly voiced, breathy delivery.
    soft = db < min(-24, typical_db - 1)
    if (breath >= .105 and db < -25) or (soft and breath >= .035 and f['voicedRatio'] < .64):
        return 'whisper'
    if f['voicedRatio'] < .12 or spread < 1:
        return None
    if emotion in ('happy', 'sad'):
        return emotion
    if pitch > baseline*1.13 and spread > 32:
        return 'happy'
    if db < -26 and (pitch < baseline*.82 and spread < 26
                     or soft and pitch < baseline*.925 and spread < baseline*.21):
        return 'sad'
    if db < -24 and (spread < 34 or soft and spread < baseline*.28 and pitch < baseline*1.09):
        return 'gentle'
    return 'neutral'


def dominant(items):
    import numpy as np
    groups, centers = [], []
    for item in items:
        vector = item['vector']
        scores = [float(np.dot(vector, center)) for center in centers]
        if not scores or max(scores) < .70:
            groups.append([item])
            centers.append(vector)
        else:
            i = int(np.argmax(scores))
            groups[i].append(item)
            center = np.sum([x['vector'] for x in groups[i]], axis=0)
            centers[i] = center / np.linalg.norm(center)
    return max(groups, key=len, default=[]), len(groups)


def safe_transcript(text):
    if not isinstance(text, str) or len(text) > 512 or len(text.encode('utf-16-le', 'surrogatepass')) > 1024:
        return False
    text = unicodedata.normalize('NFKC', text)
    if any(ch in '<>[]' or unicodedata.category(ch) in {'Cc','Cf','Cs','Zl','Zp'} for ch in text):
        return False
    return not re.search(r'ご視聴ありがとうございました|チャンネル登録', text)


def min_no_speech_prob(segments):
    best = 1.
    for segment in segments:
        prob = segment.get('no_speech_prob')
        if isinstance(prob, bool) or not isinstance(prob, (int, float)) or not 0 <= prob <= 1:
            return None
        best = min(best, prob)
    return best


def meaningful_whisper(text, f, no_speech_prob):
    if (not safe_transcript(text) or not 0 <= no_speech_prob <= 1
            or not all(math.isfinite(v) for v in f.values())):
        return False
    chars = re.findall(r'[ぁ-んァ-ヶ一-龯]', text)
    return len(chars) >= 1 or (no_speech_prob < .78 and f['breathinessRatio'] >= .04
                               and f['voicedRatio'] >= .08 and -48 <= f['rmsDb'] <= -12)


def whisper_score(f):
    # Reward breath energy and changes in the 40 ms amplitude envelope.
    return proposal_score(f) + .2*min(1., f['breathinessRatio']/.2) + .15*min(1., f['rmsVariation'])


def meaningful(text):
    if not safe_transcript(text):
        return False
    chars = re.findall(r'[ぁ-んァ-ヶ一-龯]', text)
    return (5 <= len(chars) <= 100 and len(set(chars)) >= 4 and
            len(re.findall(r'[ぁ-んァ-ヶ]', text)) >= 2)


def raw_limit(config):
    limit = config.get('rawLimit', 0)
    if type(limit) is not int or not 0 <= limit <= 5:
        raise ValueError('invalid rawLimit')
    return limit


def raw_clips(main, limit, ffmpeg, channels, scratch):
    import numpy as np
    limit = raw_limit({'rawLimit': limit})
    ranked = []
    for item in main:
        f = item['features']
        duration = len(item['pcm']) / 32000
        variation, breath = f['rmsVariation'], f['breathinessRatio']
        if not (3 <= duration <= 10 and .15 <= variation <= 2 and .015 <= breath <= .72):
            continue
        audio = np.frombuffer(item['pcm'], '<i2').astype(np.float32)
        if abs(audio).max() >= .995 * 32768:
            continue
        # Rank proportionally so quieter recordings retain their own breath peaks.
        score = breath / (1 + abs(variation - .8))
        ranked.append((score, item, duration))
    clips, windows = [], []
    for _, item, duration in sorted(ranked, key=lambda row: -row[0])[:limit*4]:
        path, start = item['path'], item['start']
        if any(path == p and start < end and start+duration > begin for p, begin, end in windows):
            continue
        try:
            pcm = reference(ffmpeg, item, channels[path], None)
        except subprocess.SubprocessError:
            continue
        if not 3*48000 <= len(pcm) <= 10*48000 or len(pcm) % 2:
            continue
        name = f'raw-{len(clips)}.wav'
        with (scratch/name).open('xb') as output, wave.open(output, 'wb') as wav:
            wav.setparams((1, 2, 24000, 0, 'NONE', ''))
            wav.writeframes(pcm)
        # An empty transcript requests the explicit breath marker, never invented speech.
        clips.append(dict(file=name, promptText='', features=item['features']))
        windows.append((path, start, start+duration))
        if len(clips) == limit:
            break
    return clips


def analyze(c, scratch):
    raw_count = raw_limit(c)
    import numpy as np
    import torch
    import library_expression as expression
    import library_silero_vad as vad
    import library_speaker as speaker
    from library_whisper import decode_audio
    import whisper

    if c['device'] != 'cuda' or not torch.cuda.is_available():
        raise RuntimeError('CUDA required')
    ffmpeg = checked(c['ffmpeg'])

    def load_whisper():
        model = whisper.load_model(str(checked(c['whisperModel'])), device='cuda')
        if model.device.type != 'cuda':
            raise RuntimeError('CUDA required')
        return model

    def floats(pcm):
        return np.frombuffer(pcm, '<i2').astype(np.float32)/32768

    if 'verify' in c:
        paths = c['verify']
        if not isinstance(paths, list) or not 1 <= len(paths) <= 5:
            raise ValueError('invalid verification batch')
        model = load_whisper()
        texts = []
        for value in paths:
            path = checked(value)
            if (path.parent != scratch or not re.fullmatch(r'zh-[a-z]+[0-2]\.wav', path.name)
                    or path.stat().st_nlink != 1 or path.stat().st_size > 600000):
                raise ValueError('invalid verification file')
            pcm = decode(ffmpeg, path, 0, 15)
            result = decode_audio(model, floats(pcm), 'zh')
            prob = min_no_speech_prob(result['segments'])
            texts.append(result['text'] if prob is not None and prob < .6 else '')
        return {'texts': texts}

    files = sources(c)
    ffprobe = checked(c['ffprobe'])
    tracks, rejected, channels = [], 0, {}
    for path in files:
        if path.is_relative_to(scratch) or ('folder' in c and scratch.is_relative_to(c['folder'])):
            raise ValueError('source inside scratch')
        try:
            duration, channels[path] = duration_of(ffprobe, path)
            tracks.append((path, duration))
        except (subprocess.SubprocessError, KeyError, IndexError, ValueError, TypeError):
            rejected += 1
    if not tracks or sum(d for _, d in tracks) > 86400:
        raise ValueError('no usable tracks or duration limit')
    plan = list(scan_plan(tracks))
    limit = max(1, min(3, int(c.get('maxClipsPerBucket', 3))))
    vad_path = str(checked(c['vadModel']))
    session = vad.load_session(vad_path, 'cuda', c['vadOrtPythonPath'])
    processor = speaker.load_backend().SpeakerProcessor(checked(c['speakerModel']), ffmpeg, 'cuda')
    items = []
    for index, (path, offset) in enumerate(plan):
        quota = math.ceil((320 - len(items))/(len(plan) - index))
        proposals = []
        try:
            raw = decode(ffmpeg, path, offset, WINDOW)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            rejected += 1
            continue
        if not raw or len(raw) % 2 or len(raw) > WINDOW*32000:
            rejected += 1
            continue
        audio = floats(raw)
        intervals = vad.run(vad_path, 'cuda', stream=io.BytesIO(raw), loaded=session)['intervals']
        for start, end, ratio in segments(audio, intervals):
            clip = audio[start:end]
            f = features(clip, ratio)
            if not bucket(f) or (abs(clip) > .995).mean() > .005:
                rejected += 1
                continue
            proposals.append(dict(path=path, start=offset+start/16000, pcm=raw[start*2:end*2],
                                  features=f, score=proposal_score(f)))
        for item in sorted(proposals, key=lambda x: -x['score'])[:quota]:
            clip = floats(item['pcm'])
            item['vector'] = processor.embedding(torch.from_numpy(clip[None, :]))
            items.append(item)
        rejected += max(0, len(proposals)-quota)
    del processor, session
    torch.cuda.empty_cache()
    print('JG_CLUSTER', file=sys.stderr, flush=True)
    main, count = dominant(items)
    rejected += len(items)-len(main)
    pitches = [x['features']['f0MeanHz'] for x in main if x['features']['f0MeanHz']]
    baseline = float(np.median(pitches)) if pitches else 200
    typical_db = float(np.median([x['features']['rmsDb'] for x in main])) if main else -24
    if not main:
        return dict(candidates=[], clustersFound=count, rejectedCount=rejected, rawClips=[])
    originals = raw_clips(main, raw_count, ffmpeg, channels, scratch) if raw_count else []
    model_path = checked(c['expressionModel'], True)
    expression.model_digest(model_path)
    engine = expression.load_engine(model_path)
    groups = {}
    for item in main:
        label = expression.classify(engine, item['pcm'])
        key = bucket(item['features'], label, baseline, typical_db)
        if key and key in c.get('buckets', ['neutral', 'gentle', 'happy', 'sad', 'whisper']):
            if key == 'whisper':
                item['score'] = whisper_score(item['features'])
            groups.setdefault(key, []).append(item)
        else:
            rejected += 1
    del engine
    torch.cuda.empty_cache()
    model = load_whisper() if groups else None
    mdx = configured_dereverb(c) if groups else None
    candidates = []
    for key, group in groups.items():
        saved = processed = 0
        for item in sorted(group, key=lambda x: -x['score'])[:limit*3]:
            if processed >= limit:
                break
            result = decode_audio(model, floats(item['pcm']), 'ja')
            text = result['text']
            prob = min_no_speech_prob(result['segments'])
            if prob is None or not safe_transcript(text):
                rejected += 1
                continue
            text = text.strip()
            if key == 'whisper':
                keep = meaningful_whisper(text, item['features'], prob)
                text = text or 'はぁ……んっ……'
            else:
                keep = meaningful(text) and prob < .6
            if not keep:
                rejected += 1
                continue
            # Bound expensive MDX calls even if the export fails.
            processed += 1
            try:
                pcm = reference(ffmpeg, item, channels[item['path']], mdx)
            except subprocess.SubprocessError:
                rejected += 1
                continue
            if not pcm:
                rejected += 1
                continue
            name = f'{key}-{saved}.wav'
            with (scratch/name).open('xb') as output, wave.open(output, 'wb') as wav:
                wav.setparams((1, 2, 24000, 0, 'NONE', ''))
                wav.writeframes(pcm)
            candidates.append(dict(bucket=key, file=name, promptText=text, features=item['features']))
            saved += 1
    return dict(candidates=candidates, clustersFound=count, rejectedCount=rejected, rawClips=originals)


def bind_worker(parent):
    # A non-inheritable Job handle ties ffmpeg/ffprobe to this worker even
    # when Node disappears or forcibly terminates it during a decode.
    if os.name != 'nt':
        return
    import ctypes as ct
    import threading
    kernel = ct.WinDLL('kernel32', use_last_error=True)
    kernel.CreateJobObjectW.restype = kernel.OpenProcess.restype = ct.c_void_p
    job = kernel.CreateJobObjectW(None, None)
    owner = kernel.OpenProcess(0x100000, False, parent)
    if not job or not owner:
        raise ct.WinError(ct.get_last_error())
    # JOBOBJECT_EXTENDED_LIMIT_INFORMATION on the managed 64-bit runtime.
    limits = ct.create_string_buffer(144)
    ct.c_uint32.from_buffer(limits, 16).value = 0x2000  # KILL_ON_JOB_CLOSE
    if (not kernel.SetInformationJobObject(ct.c_void_p(job), 9, limits, ct.sizeof(limits))
            or not kernel.AssignProcessToJobObject(ct.c_void_p(job), ct.c_void_p(-1))):
        raise ct.WinError(ct.get_last_error())

    def watch():
        kernel.WaitForSingleObject(ct.c_void_p(owner), -1)
        os._exit(1)
    threading.Thread(target=watch, daemon=True).start()


if __name__ == '__main__':
    raw = sys.stdin.buffer.read(1048577)
    if len(raw) > 1048576:
        raise ValueError('config too large')
    config = json.loads(raw)
    bind_worker(config['parent'])
    root = checked(config['scratch'], True)
    if root != Path.cwd() or not root.name.startswith('asmr-'):
        raise ValueError('invalid job workspace')
    sys.path[:0] = [str(Path(__file__).parent), str(checked(config['analysisDependencies'], True)),
                    str(checked(config['analysisRuntimeSite'], True))]
    with contextlib.redirect_stdout(sys.stderr):
        manifest = analyze(config, root)
    print(json.dumps(manifest, allow_nan=False))
