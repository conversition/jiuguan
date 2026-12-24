"""Explicit CosyVoice3 inference contract; importing this module never loads a model.

The host splits story text into coherent utterances. Normalize their bare text
once before adding CosyVoice3 control tokens, then disable the model API's second
normalization/splitting pass. These controls are requests, not quality guarantees.
"""
import io
import math
import re


SYNTHESIS_VERSION = 3
END_OF_PROMPT = '<|endofprompt|>'
SYSTEM_PROMPT = 'You are a helpful assistant.'
DELIVERY_INSTRUCTIONS = {
    'gentle': '请用温柔、自然连贯的语气说这句话。',
    'whisper': '请用轻声耳语说这句话。',
    'excited': '请非常开心地说一句话。',
    'sad': '请非常伤心地说一句话。',
    'angry': '请非常生气地说一句话。',
}
DELIVERIES = frozenset(('neutral', *DELIVERY_INSTRUCTIONS))


def _plain_text(value, maximum, required=False):
    if not isinstance(value, str) or len(value) > maximum:
        raise ValueError('invalid-request')
    # User/story fields cannot inject model control delimiters. The adapter owns
    # the single official prefix; ordinary quotations and bracket contents stay.
    if '<|' in value or '|>' in value or '\x00' in value:
        raise ValueError('invalid-request')
    if required and not value.strip():
        raise ValueError('invalid-request')
    return value


def validate_speech_fields(payload):
    """Validate the transport fields before starting the lazy GPU runtime."""
    if not isinstance(payload, dict):
        raise ValueError('invalid-request')
    text = _plain_text(payload.get('text'), 600, required=True)
    reference_text = _plain_text(payload.get('reference_text', ''), 2000)
    instruct_text = _plain_text(payload.get('instruct_text', ''), 2000)
    mode = payload.get('mode', 'cross_lingual')
    delivery = payload.get('delivery', 'neutral')
    reference_expression = payload.get('reference_expression', False)
    if not isinstance(reference_expression, bool) or (reference_expression and (mode != 'zero_shot' or not reference_text.strip())):
        raise ValueError('invalid-request')
    if mode not in ('cross_lingual', 'zero_shot', 'instruct') or not isinstance(delivery, str) or delivery not in DELIVERIES:
        raise ValueError('invalid-request')
    if delivery == 'neutral' and ((mode == 'zero_shot' and not reference_text.strip()) or (mode == 'instruct' and not instruct_text.strip())):
        raise ValueError('invalid-request')
    speed = payload.get('speed', 1.0)
    if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not math.isfinite(speed) or speed != 1.0:
        raise ValueError('invalid-request')
    return {'text': text, 'mode': mode, 'reference_text': reference_text,
            'instruct_text': instruct_text, 'delivery': delivery, 'reference_expression': reference_expression}


def normalize_utterance(model, text):
    text = _plain_text(text, 600, required=True).replace('\r\n', '\n').replace('\r', '\n').strip()
    # A typographic line break must not concatenate two unfinished phrases when
    # the Chinese frontend removes newlines. Existing punctuation is retained.
    text = re.sub(r'[\t\f\v ]+', ' ', text)
    chinese = bool(re.search(r'[\u3400-\u9fff]', text))
    text = re.sub(r'''([。！？!?；;，,:：.][”’」』"'）)\]]*) *\n+ *''', lambda match: match[1] + ('' if chinese else ' '), text)
    text = re.sub(r' *\n+ *', '，' if chinese else ', ', text)
    normalized = model.frontend.text_normalize(text, split=False, text_frontend=True)
    if not isinstance(normalized, str) or not normalized.strip() or len(normalized) > 6000:
        raise ValueError('invalid-normalized-text')
    if '<|' in normalized or '|>' in normalized:
        raise ValueError('invalid-normalized-text')
    return normalized.strip()


def infer_speech(model, payload):
    """Yield engine output without privately calling core.api._inference."""
    fields = validate_speech_fields(payload)
    text = normalize_utterance(model, fields['text'])
    reference_path = payload['reference_path']  # Worker owns path confinement.
    kwargs = {'stream': False, 'speed': 1.0, 'text_frontend': False}
    delivery, mode = fields['delivery'], fields['mode']
    if fields['reference_expression']:
        prompt_text = SYSTEM_PROMPT + END_OF_PROMPT + fields['reference_text']
        yield from model.inference_zero_shot(text, prompt_text, reference_path, **kwargs)
    elif delivery != 'neutral' or mode == 'instruct':
        instruction = DELIVERY_INSTRUCTIONS[delivery] if delivery != 'neutral' else fields['instruct_text'].strip()
        instruction = f'{SYSTEM_PROMPT} {instruction}{END_OF_PROMPT}'
        yield from model.inference_instruct2(text, instruction, reference_path, **kwargs)
    elif mode == 'zero_shot':
        # A verified transcript belongs to the reference, not to the generated
        # story. Preserve its original language and wording, including spacing.
        prompt_text = SYSTEM_PROMPT + END_OF_PROMPT + fields['reference_text']
        yield from model.inference_zero_shot(text, prompt_text, reference_path, **kwargs)
    else:
        yield from model.inference_cross_lingual(SYSTEM_PROMPT + END_OF_PROMPT + text, reference_path, **kwargs)


def synthesize_wav(model, payload, torch_module=None, audio_module=None):
    """Serialize the engine's native sample rate; no respeeding or added silence."""
    if torch_module is None:
        import torch as torch_module
    if audio_module is None:
        import torchaudio as audio_module
    speeches = [output['tts_speech'] for output in infer_speech(model, payload)]
    if not speeches:
        raise RuntimeError('synthesis-failed')
    speech = torch_module.concat(speeches, dim=1)
    if speech.numel() == 0:
        raise RuntimeError('synthesis-failed')
    buffer = io.BytesIO()
    audio_module.save(buffer, speech, model.sample_rate, format='wav')
    buffer.seek(0)
    return buffer
