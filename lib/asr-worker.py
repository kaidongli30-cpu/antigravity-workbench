import base64
import io
import json
import os
import re
import sys
import time
import wave

import numpy as np
import sherpa_onnx

TAG_RE = re.compile(r'<\|[^|]*\|>')
CJK_SPACE_RE = re.compile(r'(?<=[\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\uff00-\uffef])')


def clean_text(text: str) -> str:
    s = TAG_RE.sub('', text or '')
    s = CJK_SPACE_RE.sub('', s)
    return s.strip()


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def main() -> None:
    if len(sys.argv) < 2:
        emit({'error': 'missing modelDir argument'})
        sys.exit(2)
    model_dir = sys.argv[1]
    model_path = os.path.join(model_dir, 'model.int8.onnx')
    if not os.path.isfile(model_path):
        model_path = os.path.join(model_dir, 'model.onnx')
    tokens_path = os.path.join(model_dir, 'tokens.txt')
    if not os.path.isfile(model_path) or not os.path.isfile(tokens_path):
        emit({'error': f'SenseVoice model files not found in {model_dir}'})
        sys.exit(2)

    t0 = time.perf_counter()
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=model_path,
        tokens=tokens_path,
        num_threads=int(os.environ.get('WORKBENCH_ASR_THREADS', '4')),
        use_itn=True,
        provider='cpu',
    )
    emit({'ready': True, 'loadMs': int((time.perf_counter() - t0) * 1000)})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get('id')
            if req.get('op') == 'ping':
                emit({'id': req_id, 'ok': True})
                continue
            wav_b64 = req.get('wavBase64') or ''
            raw = base64.b64decode(wav_b64)
            t1 = time.perf_counter()
            with wave.open(io.BytesIO(raw), 'rb') as wf:
                sr = wf.getframerate()
                channels = wf.getnchannels()
                sampwidth = wf.getsampwidth()
                frames = wf.readframes(wf.getnframes())
            if sampwidth != 2:
                raise ValueError(f'Unsupported sample width: {sampwidth}')
            pcm = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
            if channels > 1:
                pcm = pcm.reshape(-1, channels).mean(axis=1)
            if pcm.size == 0:
                emit({'id': req_id, 'text': '', 'elapsedMs': 0})
                continue
            stream = recognizer.create_stream()
            stream.accept_waveform(sr, pcm)
            recognizer.decode_stream(stream)
            text = clean_text(stream.result.text)
            emit({'id': req_id, 'text': text, 'elapsedMs': int((time.perf_counter() - t1) * 1000)})
        except Exception as exc:
            emit({'id': req_id, 'error': str(exc)})


if __name__ == '__main__':
    main()
