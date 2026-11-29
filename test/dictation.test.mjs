import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const origin = 'http://127.0.0.1:18479';
const driver = process.env.WORKBENCH_PLAYWRIGHT ? pathToFileURL(process.env.WORKBENCH_PLAYWRIGHT).href : 'playwright-core';
const { chromium } = await import(driver).catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || process.env.WORKBENCH_PLAYWRIGHT) throw error;
  return {};
});

async function fixture(t, mode = 'mock') {
  const audio = mode === 'native' ? process.env.WORKBENCH_SYNTHETIC_WAV : null;
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    ...(audio ? ['--use-file-for-fake-audio-capture=' + path.resolve(audio) + '%noloop'] : [])
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [], sends = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(mode => {
    window.EventSource = class {};
    if (mode === 'native') return;
    window.SpeechRecognition = undefined;
    window.webkitSpeechRecognition = undefined;
    window.recognizers = [];
    if (mode === 'unsupported') return;
    const mock = class {
      constructor() { window.recognizers.push(this); }
      start() {}
      stop() { this.stopped = true; }
      abort() { this.aborted = true; }
      result(texts, offset = 0, isFinal = true) {
        const results = texts.map(transcript => Object.assign([{ transcript }], { isFinal }));
        this.onresult({ resultIndex: offset, results });
      }
    };
    if (mode === 'standard') window.SpeechRecognition = mock;
    else window.webkitSpeechRecognition = mock;
  }, mode);
  const model = { id:'example', base:'example', family:'Example', name:'Example', available:true };
  const thread = { id:'busy', repoId:null, title:'会话样本', mode:'plan', model:model.id,
    busy:true, messages:[], permissions:[], queued:[], details:{} };
  const vendor = { '/vendor/marked.js':'node_modules/marked/lib/marked.esm.js', '/vendor/purify.js':'node_modules/dompurify/dist/purify.es.mjs' };
  // Fulfill the entire workbench locally. A send records the mock payload only.
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const name = url.pathname;
    if (audio && name === '/fixture.wav') {
      return route.fulfill({ contentType:'audio/wav', body:await readFile(audio) });
    }
    if (name.startsWith('/api/')) {
      if (name === '/api/send') sends.push(route.request().postDataJSON());
      const json = name === '/api/state' ? { repos:[], threads:[thread], models:[model], defaultModel:model.id, mcp:[], version:'fixture' }
        : name === '/api/thread' ? thread : {};
      return route.fulfill({ json });
    }
    const relative = vendor[name] || (name === '/' ? 'public/index.html' : /^\/[\w-]+\.(js|css)$/.test(name) ? 'public' + name : null);
    if (!relative) return route.fulfill({ status:404, body:'' });
    const type = { '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css', '.html':'text/html' }[path.extname(relative)];
    await route.fulfill({ contentType:type+'; charset=utf-8', body:await readFile(path.join(root,relative)) });
  });
  await page.goto(origin);
  await page.waitForFunction(() => document.getElementById('version').textContent === 'fixture');
  return { page, sends, mic:page.locator('#dictation'), field:page.locator('#prompt'), status:page.locator('#dictation-status') };
}

test('中文听写只写入当前草稿，支持回复中编辑、显式停止和迟到结果隔离', { skip:!chromium }, async t => {
  const { page, sends, field, mic, status } = await fixture(t);
  await field.fill('甲旧乙');
  await field.evaluate(el => el.setSelectionRange(1,2));
  await mic.click();
  assert.match(await status.textContent(), /音频.*语音识别服务/);
  assert.equal(await page.evaluate(() => window.recognizers.length), 0);
  await page.locator('#dictation-dismiss').click();
  await mic.click();
  await page.locator('#dictation-start').click();
  assert.equal(await page.evaluate(() => window.recognizers[0].lang), 'zh-CN');
  await page.evaluate(() => {
    const r = window.recognizers[0]; r.onstart(); r.result(['预览'],0,false);
  });
  assert.equal(await field.inputValue(),'甲旧乙');
  await page.evaluate(() => { const r = window.recognizers[0]; r.result(['新']); r.result(['新']); });
  assert.equal(await field.inputValue(),'甲新乙');
  await field.press('End'); await field.pressSequentially('x');
  await mic.click();
  assert.equal(await page.evaluate(() => window.recognizers[0].stopped), true);
  await page.evaluate(() => { const r=window.recognizers[0]; r.result(['新','末'],1); r.onend(); });
  assert.equal(await field.inputValue(),'甲新乙x末');
  assert.match(await status.textContent(), /可继续编辑/);
  await mic.click();
  await page.getByRole('button',{ name:'会话样本', exact:true }).click();
  await page.waitForFunction(() => !document.getElementById('stop').hidden);
  await page.evaluate(() => { const old=window.recognizers[1]; old.result(['串稿']); old.onend(); });
  assert.equal(await field.inputValue(), '');
  assert.equal(await page.evaluate(() => window.recognizers[1].aborted),true);
  await mic.click();
  await page.evaluate(() => { const r=window.recognizers[2]; r.onstart(); r.result(['插话']); });
  assert.equal(await field.inputValue(),'插话');
  assert.equal(sends.length,0);
  const delivered = page.waitForResponse(response => response.url() === origin + '/api/send');
  await page.locator('#send').click();
  await delivered;
  await page.waitForFunction(() => document.getElementById('prompt').value === '');
  await page.evaluate(() => window.recognizers[2].result(['迟到']));
  assert.equal(await field.inputValue(),'');
  assert.equal(sends.length,1); assert.equal(sends[0].text,'插话');
  await page.getByRole('button',{name:'新聊天',exact:true}).first().click();
  assert.equal(await field.inputValue(),'甲新乙x末');
});

test('标准接口可取消权限等待，拒绝麦克风和网络故障后可重试', { skip:!chromium }, async t => {
  const { page, field, mic, status } = await fixture(t,'standard');
  await mic.click(); await page.locator('#dictation-start').click();
  await mic.click();
  assert.match(await status.textContent(), /取消/);
  await page.evaluate(() => window.recognizers[0].result(['过期']));
  for (const [error, message] of [['not-allowed',/权限/], ['network',/网络/], ['audio-capture',/输入设备/]]) {
    await mic.click();
    await page.evaluate(error => { const r=window.recognizers.at(-1); r.onerror({error}); r.onend(); },error);
    assert.match(await status.textContent(),message);
    assert.equal(await mic.getAttribute('aria-pressed'),'false');
  }
  assert.equal(await field.inputValue(),'');
});

test('浏览器缺少识别接口时保留键盘输入', { skip:!chromium }, async t => {
  const { field, mic, status } = await fixture(t,'unsupported');
  await mic.click(); assert.match(await status.textContent(),/不支持/);
  await field.fill('手动输入'); assert.equal(await field.inputValue(),'手动输入');
});

test('真实 Chrome 语音接口与合成中文 WAV', { skip:!chromium || !process.env.WORKBENCH_SYNTHETIC_WAV }, async t => {
  const { page, field, mic, status, sends } = await fixture(t, 'native');
  const api = await page.evaluate(() => window.SpeechRecognition ? 'SpeechRecognition' :
    window.webkitSpeechRecognition ? 'webkitSpeechRecognition' : '');
  assert.ok(api);
  await page.evaluate(async () => {
    window.speechEvents = [];
    const proto = (window.SpeechRecognition || window.webkitSpeechRecognition).prototype, start = proto.start;
    // Feed the native recognizer a synthetic track, even if Chrome ignores its fake-microphone WAV flag.
    const audio = new AudioContext(), output = audio.createMediaStreamDestination(), source = audio.createBufferSource();
    source.buffer = await audio.decodeAudioData(await (await fetch('/fixture.wav')).arrayBuffer());
    source.connect(output);
    proto.start = function () {
      for (const name of ['start','audiostart','soundstart','speechstart','result','error','end']) {
        this.addEventListener(name, e => window.speechEvents.push(name === 'result' ?
          'result:' + Array.from(e.results, r => r.isFinal ? 'final' : 'interim').join('/') : e.error || name));
      }
      audio.resume();
      source.start(audio.currentTime + 0.8);
      return start.call(this, output.stream.getAudioTracks()[0]);
    };
  });
  await mic.click(); await page.locator('#dictation-start').click();
  await page.waitForFunction(() => document.getElementById('prompt').value ||
    document.getElementById('dictation').getAttribute('aria-pressed') === 'false', null, {timeout:15000}).catch(() => {});
  if (await mic.getAttribute('aria-pressed') === 'true') {
    await mic.click();
    await page.waitForFunction(() => document.getElementById('dictation').getAttribute('aria-pressed') === 'false', null, {timeout:8000});
  }
  const text = await field.inputValue();
  t.diagnostic(api + ' · ' + (await page.evaluate(() => window.speechEvents.join(', '))) + ' · ' + (text || await status.textContent()));
  assert.equal(sends.length,0);
  if (!text) { t.skip('语音服务本次未返回转写，已记录原生事件'); return; }
  assert.match(text, /[\u3400-\u9fff]/);
});
