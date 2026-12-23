function cleanCjkSpaces(text = '') {
  return String(text || '')
    .replace(/(?<=[\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\uff00-\uffef])/g, '');
}

function downsampleTo16k(chunks, inputRate) {
  let total = 0;
  for (const c of chunks) total += c.length;
  if (!total) return new Int16Array(0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) { merged.set(c, offset); offset += c.length; }

  const targetRate = 16000;
  const ratio = inputRate / targetRate;
  const outLen = Math.max(1, Math.floor(merged.length / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(merged.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += merged[j];
    const sample = Math.max(-1, Math.min(1, sum / (end - start)));
    pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return pcm;
}

function chunkRms(float32) {
  let sum = 0;
  for (let i = 0; i < float32.length; i++) sum += float32[i] * float32[i];
  return Math.sqrt(sum / Math.max(1, float32.length));
}

function encodeWavBase64(pcm16, sampleRate = 16000) {
  const dataBytes = pcm16.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  new Int16Array(buf, 44).set(pcm16);

  const bytes = new Uint8Array(buf);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function createDictation({ field, mic, status, consent, startBtn, dismissBtn, api, getState, getDraft, isLocked }) {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let mode = 'idle'; // 'idle' | 'local-recording' | 'local-finishing' | 'browser'
  let sessionToken = 0;
  let stream = null;
  let audioCtx = null;
  let processor = null;
  let source = null;
  let silentGain = null;
  let chunks = [];
  let capturedSamples = 0;
  let lastPreviewSamples = 0;
  let lastSpeechAt = 0;
  let previewInFlight = false;
  let ownerDraft = null;
  let basePrefix = '';
  let baseSuffix = '';
  let committedText = '';
  let liveText = '';
  let startedAt = 0;
  let tickTimer = null;
  let previewTimer = null;
  let maxTimer = null;
  let browserRec = null;
  let browserListening = false;
  let browserStopping = false;

  function show(message, active = false) {
    status.textContent = message;
    mic.setAttribute('aria-pressed', String(active));
    mic.classList.toggle('recording', active);
    mic.title = mic.ariaLabel = active ? '停止听写' : '一键实时语音听写';
  }

  function showCancel(visible) {
    consent.hidden = !visible;
    if (startBtn) startBtn.hidden = visible;
    if (dismissBtn) dismissBtn.textContent = visible ? '取消并还原' : '取消';
  }

  function renderDictatedIntoField() {
    if (ownerDraft && getDraft() !== ownerDraft) return;
    const spoken = cleanCjkSpaces(committedText + liveText);
    const nextVal = basePrefix + spoken + baseSuffix;
    if (field.value === nextVal) return;
    field.value = nextVal;
    const caret = basePrefix.length + spoken.length;
    try { field.setSelectionRange(caret, caret); } catch {}
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function cleanupAudio() {
    clearInterval(tickTimer);
    clearInterval(previewTimer);
    clearTimeout(maxTimer);
    tickTimer = previewTimer = maxTimer = null;
    try { processor?.disconnect(); } catch {}
    try { source?.disconnect(); } catch {}
    try { silentGain?.disconnect(); } catch {}
    try { audioCtx?.close(); } catch {}
    if (stream) {
      for (const t of stream.getTracks()) { try { t.stop(); } catch {} }
    }
    processor = source = silentGain = audioCtx = stream = null;
  }

  function reset(message = '', { restore = false } = {}) {
    sessionToken++;
    cleanupAudio();
    if (restore && ownerDraft && getDraft() === ownerDraft) {
      field.value = basePrefix + baseSuffix;
      const caret = basePrefix.length;
      try { field.setSelectionRange(caret, caret); } catch {}
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    chunks = [];
    capturedSamples = lastPreviewSamples = 0;
    previewInFlight = false;
    ownerDraft = null;
    committedText = liveText = '';
    const prev = browserRec;
    browserRec = null;
    browserListening = browserStopping = false;
    mode = 'idle';
    mic.disabled = false;
    showCancel(false);
    show(message, false);
    if (prev) { try { prev.abort(); } catch {} }
  }

  async function runLivePreview(token) {
    if (token !== sessionToken || mode !== 'local-recording' || previewInFlight) return;
    const rate = audioCtx?.sampleRate || 48000;
    const minSamples = Math.floor(rate * 0.35);
    if (capturedSamples < minSamples || capturedSamples === lastPreviewSamples) return;

    const now = Date.now();
    const quietMs = lastSpeechAt ? (now - lastSpeechAt) : 0;
    const segDurationSec = capturedSamples / rate;
    // Commit current segment once user pauses >1.25s after speaking or segment reaches 18s
    const shouldCommit = Boolean(lastSpeechAt && ((quietMs >= 1250 && segDurationSec >= 0.8) || segDurationSec >= 18));

    const snapshot = chunks.slice();
    const snapSamples = capturedSamples;
    if (shouldCommit) {
      chunks = [];
      capturedSamples = 0;
      lastPreviewSamples = 0;
      lastSpeechAt = 0;
    } else {
      lastPreviewSamples = snapSamples;
    }

    const pcm = downsampleTo16k(snapshot, rate);
    if (pcm.length < 2400) return;

    previewInFlight = true;
    try {
      const wavBase64 = encodeWavBase64(pcm, 16000);
      const res = await api('asr', { op: 'transcribe', wavBase64 });
      if (token !== sessionToken || mode !== 'local-recording') return;
      const text = cleanCjkSpaces(res.text || '');
      if (shouldCommit) {
        if (text) committedText += text;
        liveText = '';
      } else {
        liveText = text;
      }
      renderDictatedIntoField();
    } catch {
      // Transient preview error won't abort live recording; final pass will still decode.
    } finally {
      previewInFlight = false;
    }
  }

  async function startLocalRecording() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      show('需要 localhost 或 HTTPS 环境才能使用麦克风录音。');
      return;
    }
    if (isLocked()) { show('草稿正在提交，请稍后再听写。'); return; }
    const token = ++sessionToken;
    mode = 'local-recording';
    ownerDraft = getDraft();
    const selStart = field.selectionStart ?? field.value.length;
    const selEnd = field.selectionEnd ?? field.value.length;
    basePrefix = field.value.slice(0, selStart);
    baseSuffix = field.value.slice(selEnd);
    committedText = '';
    liveText = '';
    chunks = [];
    capturedSamples = lastPreviewSamples = lastSpeechAt = 0;
    previewInFlight = false;

    // Warm up SenseVoice immediately while opening mic
    api('asr', { op: 'warmup' }).catch(() => {});
    show('正在开启麦克风…', true);

    try {
      const mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (token !== sessionToken) {
        for (const t of mediaStream.getTracks()) t.stop();
        return;
      }
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      if (ctx.state === 'suspended') await ctx.resume();
      const src = ctx.createMediaStreamSource(mediaStream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const gain = ctx.createGain();
      gain.gain.value = 0;

      proc.onaudioprocess = ev => {
        if (token !== sessionToken || mode !== 'local-recording') return;
        const copy = new Float32Array(ev.inputBuffer.getChannelData(0));
        chunks.push(copy);
        capturedSamples += copy.length;
        if (chunkRms(copy) > 0.012) lastSpeechAt = Date.now();
      };
      src.connect(proc);
      proc.connect(gain);
      gain.connect(ctx.destination);

      stream = mediaStream;
      audioCtx = ctx;
      source = src;
      processor = proc;
      silentGain = gain;
      startedAt = Date.now();
      showCancel(true);
      const updateTick = () => {
        if (token !== sessionToken || mode !== 'local-recording') return;
        show(`正在实时听写 ${formatDuration(Date.now() - startedAt)}（本地 SenseVoice）· 边说边出字，再点麦克风结束`, true);
      };
      updateTick();
      tickTimer = setInterval(updateTick, 500);
      previewTimer = setInterval(() => runLivePreview(token), 900);
      maxTimer = setTimeout(() => {
        if (token === sessionToken && mode === 'local-recording') finishLocalRecording();
      }, 180_000);
      field.focus();
    } catch (err) {
      if (token !== sessionToken) return;
      const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
      reset(denied ? '麦克风权限未获准，请在浏览器地址栏允许麦克风后重试。' : '无法开启麦克风：' + (err?.message || String(err)));
    }
  }

  async function finishLocalRecording() {
    if (mode !== 'local-recording') return;
    const token = sessionToken;
    const rate = audioCtx?.sampleRate || 48000;
    const remaining = chunks.slice();
    chunks = [];
    capturedSamples = 0;
    cleanupAudio();
    showCancel(false);
    mode = 'local-finishing';

    const pcm = downsampleTo16k(remaining, rate);
    if (pcm.length >= 2400) {
      show('正在收尾最后一句…', false);
      mic.disabled = true;
      try {
        const wavBase64 = encodeWavBase64(pcm, 16000);
        const res = await api('asr', { op: 'transcribe', wavBase64 });
        if (token !== sessionToken) return;
        const tail = cleanCjkSpaces(res.text || '');
        if (tail) liveText = tail;
        renderDictatedIntoField();
      } catch (err) {
        if (token !== sessionToken) return;
        mode = 'idle';
        mic.disabled = false;
        show('最后一句转写失败：' + (err?.message || String(err)), false);
        return;
      } finally {
        mic.disabled = false;
      }
    }

    const finalText = cleanCjkSpaces(committedText + liveText);
    mode = 'idle';
    ownerDraft = null;
    committedText = liveText = '';
    show(finalText ? '听写完成，文字可继续编辑或直接发送。' : '没有听清语音内容，点麦克风再试一次。', false);
    field.focus();
  }

  function startBrowserFallback() {
    if (!window.isSecureContext) { show('请通过 localhost 或 HTTPS 打开工作台后使用麦克风。'); return; }
    if (!Recognition) { show('当前浏览器不支持网页听写，且本机未配置本地 SenseVoice 模型。'); return; }
    if (isLocked()) { show('草稿正在提交，请稍后再听写。'); return; }
    ownerDraft = getDraft();
    const selStart = field.selectionStart ?? field.value.length;
    const selEnd = field.selectionEnd ?? field.value.length;
    basePrefix = field.value.slice(0, selStart);
    baseSuffix = field.value.slice(selEnd);
    committedText = '';
    liveText = '';
    const token = ++sessionToken;
    mode = 'browser';
    browserListening = false;
    browserStopping = false;
    try {
      const rec = new Recognition();
      browserRec = rec;
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = true;
      let heard = false;
      const valid = () => token === sessionToken && browserRec === rec && getDraft() === ownerDraft;
      rec.onstart = () => {
        if (!valid() || browserStopping) return;
        browserListening = true;
        showCancel(true);
        show('正在实时听写（浏览器引擎），边说边出字，再点麦克风停止。', true);
      };
      rec.onresult = event => {
        if (!valid()) return;
        let finalStr = '', interimStr = '';
        for (let i = 0; i < event.results.length; i++) {
          const r = event.results[i];
          if (r.isFinal) finalStr += r[0].transcript;
          else interimStr += r[0].transcript;
        }
        committedText = cleanCjkSpaces(finalStr);
        liveText = cleanCjkSpaces(interimStr);
        if (committedText || liveText) heard = true;
        renderDictatedIntoField();
      };
      rec.onerror = event => {
        if (!valid()) return;
        reset('浏览器听写失败（' + event.error + '），请重试。');
      };
      rec.onend = () => {
        if (!valid()) return;
        browserRec = null;
        mode = 'idle';
        showCancel(false);
        ownerDraft = null;
        show(heard ? '听写已停止，文字可继续编辑。' : '听写已停止，未收到转写文字。');
      };
      show('正在启动浏览器听写…', true);
      field.focus();
      rec.start();
    } catch (e) {
      reset('无法启动听写：' + (e?.message || String(e)));
    }
  }

  function toggle() {
    if (mode === 'local-recording') { finishLocalRecording(); return; }
    if (mode === 'local-finishing') return;
    if (mode === 'browser' && browserRec) {
      if (!browserListening) { reset('已取消听写。', { restore: true }); return; }
      if (browserStopping) { reset('听写已停止。'); return; }
      browserStopping = true;
      show('正在收尾最后一句…', true);
      try { browserRec.stop(); } catch { reset('听写已停止。'); }
      return;
    }
    if (getState()?.asr?.available) startLocalRecording();
    else startBrowserFallback();
  }

  mic.onclick = toggle;
  if (dismissBtn) dismissBtn.onclick = () => { reset('已取消录音并还原原文字。', { restore: true }); field.focus(); };
  window.addEventListener('pagehide', () => reset());
  return reset;
}
