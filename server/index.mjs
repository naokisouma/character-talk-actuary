import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import express from 'express';
import { GoogleGenAI, Modality } from '@google/genai';
import { ROOT, config, paths } from './config.mjs';
import { scenarioFile, store } from './store.mjs';
import { buildSystemPrompt, tools } from './prompt.mjs';
import { reviewMeeting } from './review.mjs';
import { getIdentity } from '../cursor/identity.js';

const app = express();
app.use(express.json({ limit: '32kb' }));
app.use('/images', express.static(paths.images));

const fail = (res, status, message) => res.status(status).json({ error: message });

function allowedWrite(req, res) {
  const site = req.get('sec-fetch-site');
  if (site === 'same-origin' || site === 'none') return true;
  if (!site) {
    const origin = req.get('origin');
    if (origin && origin !== 'null') return true;
  }
  fail(res, 403, 'このページからは実行できません');
  return false;
}

app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (!allowedWrite(req, res)) return;
  next();
});
const geminiMissing = process.env.CURSOR_APP_ID
  ? 'GEMINI_API_KEY が未設定です'
  : process.env.VERCEL
    ? 'GEMINI_API_KEY が未設定です。Vercel の環境変数に入れて再デプロイしてください'
    : '.env.local の GEMINI_API_KEY が空です';

const hosted = () =>
  process.env.NODE_ENV === 'production' || Boolean(process.env.CURSOR_APP_ID) || Boolean(process.env.VERCEL);

async function caller(req, res) {
  const identity = await getIdentity(req);
  if (!identity.verified || !identity.sub || (hosted() && identity.simulated)) {
    fail(res, 401, 'サインインが必要です');
    return null;
  }
  return identity.sub;
}

const hits = new Map();
function overLimit(owner, action, max, windowMs) {
  const key = `${owner}:${action}`;
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return true;
  }
  recent.push(now);
  hits.set(key, recent);
  return false;
}

async function paidCaller(req, res, action, max, chars = 0, charMax = 0) {
  const owner = await caller(req, res);
  if (!owner) return null;
  if (overLimit(owner, action, max, 60 * 60 * 1000) || (chars > 0 && overChars(owner, chars, charMax))) {
    fail(res, 429, 'しばらく待ってからもう一度試してください');
    return null;
  }
  try {
    const allowed = await store.charge(owner, action, max, chars, charMax);
    if (!allowed) {
      fail(res, 429, 'しばらく待ってからもう一度試してください');
      return null;
    }
  } catch {
    console.error('limit failed');
    fail(res, 503, 'しばらく待ってからもう一度試してください');
    return null;
  }
  return owner;
}

function runPython(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.python, args, { cwd: ROOT });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('timeout'));
    }, 20000);
    child.stdout.on('data', (d) => {
      if (out.length < 200000) out += d;
    });
    child.stderr.on('data', () => {});
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error('python failed'));
    });
  });
}

app.get('/api/status', async (req, res) => {
  if (!(await caller(req, res))) return;
  res.json({
    gemini: Boolean(config.geminiKey),
    elevenlabs: Boolean(config.elevenKey && config.elevenVoice),
    liveModel: config.liveModel,
  });
});

const imageName = (f) => /\.(png|jpe?g|webp|svg)$/i.test(f);

app.get('/api/images', async (req, res) => {
  if (!(await caller(req, res))) return;
  const fromDisk = (await fs.readdir(paths.images).catch(() => [])).filter(imageName);
  if (fromDisk.length) return res.json(fromDisk);
  const listed = JSON.parse(await fs.readFile(paths.imageList, 'utf8').catch(() => '[]'));
  res.json(listed.filter(imageName));
});

// サーバーレスでは資料を書いたインスタンスと次のリクエストが別になる。
// 答えはブラウザから読めないよう、データベースの鍵で暗号化した Cookie にも載せる。
const secureCookie =
  process.env.VERCEL || process.env.CURSOR_APP_ID || process.env.NODE_ENV === 'production' ? '; Secure' : '';
const sessionIdOk = (id) => /^[a-f0-9]{32}$/.test(id);

function seal(secret, payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, iv);
  const body = Buffer.concat([cipher.update(gzipSync(JSON.stringify(payload))), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function openSeal(secret, token) {
  const buf = Buffer.from(token, 'base64url');
  if (buf.length < 29) return null;
  const decipher = createDecipheriv('aes-256-gcm', secret, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(gunzipSync(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()])).toString('utf8'));
}

async function rememberScenario(res, owner, id, type, scenario) {
  const token = seal(await store.cookieSecret(), { owner, id, type, scenario });
  res.append('Set-Cookie', `gym_scenario=${token}; HttpOnly; Path=/; Max-Age=7200; SameSite=Lax${secureCookie}`);
}

async function scenarioPack(req, owner) {
  const header = req.headers.cookie || '';
  const match = header.match(/(?:^|;\s*)gym_scenario=([^;]+)/);
  if (!match) return null;
  try {
    const packed = openSeal(await store.cookieSecret(), decodeURIComponent(match[1]));
    if (!packed || packed.owner !== owner || !sessionIdOk(packed.id)) return null;
    return packed;
  } catch {
    return null;
  }
}

async function loadScenario(req, owner, id) {
  if (!sessionIdOk(id)) return null;
  const saved = await store.loadScenario(owner, id);
  if (saved) return saved;
  const packed = await scenarioPack(req, owner);
  if (packed?.id === id) return packed.scenario;
  return null;
}

const spoken = new Map();
function overChars(owner, chars, max) {
  const key = `${owner}:chars`;
  const now = Date.now();
  const recent = (spoken.get(key) || []).filter((row) => now - row.t < 60 * 60 * 1000);
  const used = recent.reduce((n, row) => n + row.n, 0);
  if (used + chars > max) {
    spoken.set(key, recent);
    return true;
  }
  recent.push({ t: now, n: chars });
  spoken.set(key, recent);
  return false;
}

app.get('/api/history', async (req, res) => {
  const owner = await caller(req, res);
  if (!owner) return;
  res.json(await store.history(owner));
});

app.post('/api/session/prepare', async (req, res) => {
  const owner = await paidCaller(req, res, 'prepare', 12);
  if (!owner) return;
  const type = req.body?.type || 'random';
  const id = randomBytes(16).toString('hex');
  try {
    let scenario;
    if (type === 'calibration') {
      scenario = JSON.parse(await fs.readFile(path.join(paths.scenarios, 'fixed', 'calibration.json'), 'utf8'));
    } else {
      const allowed = ['random', 'ultimate_movement', 'cl_bf_divergence', 'ifrs17'];
      if (!allowed.includes(type)) return fail(res, 400, 'unknown type');
      const out = scenarioFile(id);
      await fs.mkdir(path.dirname(out), { recursive: true });
      await runPython(['scripts/generate_scenario.py', '--type', type, '--out', out]);
      scenario = JSON.parse(await fs.readFile(out, 'utf8'));
      await fs.unlink(out).catch(() => {});
    }
    await store.saveScenario(owner, id, scenario);
    await store.saveSession(owner, id, { id, type, scenarioId: scenario.id, preparedAt: new Date().toISOString() });
    await rememberScenario(res, owner, id, type, scenario);
    res.json({
      sessionId: id,
      calibration: type === 'calibration',
      scenario: {
        id: scenario.id,
        title: scenario.title,
        company: scenario.company,
        line: scenario.line,
        valuation: scenario.valuation,
        public: scenario.public,
      },
    });
  } catch {
    console.error('prepare failed');
    fail(res, 500, '会議資料を作れませんでした');
  }
});

app.post('/api/session/:id/token', async (req, res) => {
  const owner = await paidCaller(req, res, 'token', 8);
  if (!owner) return;
  const scenario = await loadScenario(req, owner, req.params.id);
  if (!scenario) return fail(res, 404, 'session not found');
  if (!config.geminiKey) return fail(res, 400, geminiMissing);
  const voiceMode = req.body?.voiceMode === 'elevenlabs' ? 'elevenlabs' : 'gemini';
  if (voiceMode === 'elevenlabs' && !(config.elevenKey && config.elevenVoice)) {
    return fail(res, 400, 'ELEVENLABS_API_KEY と ELEVENLABS_VOICE_ID が未設定です');
  }

  try {
    const carryOver = await store.pickCarryOver(owner, req.params.id);
    const systemInstruction = await buildSystemPrompt(scenario, carryOver);
    // 両モードとも音声で返させる。ElevenLabs モードではブラウザがこの音声を捨て、文字起こしだけを読み上げる。
    const liveConfig = {
      responseModalities: [Modality.AUDIO],
      systemInstruction,
      tools,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.geminiVoice } } },
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 900 } },
    };
    const ai = new GoogleGenAI({ apiKey: config.geminiKey, httpOptions: { apiVersion: config.liveApiVersion } });
    const now = Date.now();
    const token = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime: new Date(now + 20 * 60 * 1000).toISOString(),
        newSessionExpireTime: new Date(now + 2 * 60 * 1000).toISOString(),
        liveConnectConstraints: { model: config.liveModel, config: liveConfig },
      },
    });
    await store.saveSession(owner, req.params.id, {
      voiceMode,
      liveModel: config.liveModel,
      carryOver: carryOver.map((w) => ({ id: w.id, pattern: w.pattern, target: w.target })),
      startedAt: new Date().toISOString(),
    });
    res.json({ token: token.name, model: config.liveModel, apiVersion: config.liveApiVersion, carryOver: carryOver.length });
  } catch (e) {
    console.error('token failed');
    fail(res, 502, 'Gemini の一時トークンを取得できませんでした');
  }
});

app.post('/api/speak', async (req, res) => {
  if (!(await caller(req, res))) return;
  const text = String(req.body?.text || '').trim().slice(0, 400);
  if (!text) return fail(res, 400, 'empty text');
  if (!(config.elevenKey && config.elevenVoice)) return fail(res, 400, 'ElevenLabs is not configured');
  const owner = await paidCaller(req, res, 'speak', 40, text.length, 8000);
  if (!owner) return;
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  try {
    const r = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(config.elevenVoice)}/stream?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: { 'xi-api-key': config.elevenKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({ text, model_id: config.elevenModel }),
        signal: ctrl.signal,
      },
    );
    if (!r.ok) {
      await r.body?.cancel();
      return fail(res, 502, '読み上げに失敗しました');
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    for await (const chunk of r.body) res.write(chunk);
    res.end();
  } catch (e) {
    if (e.name !== 'AbortError') {
      console.error('speak failed');
      if (!res.headersSent) fail(res, 502, '読み上げに失敗しました');
    }
  }
});

app.post('/api/session/:id/review', async (req, res) => {
  const owner = await paidCaller(req, res, 'review', 8);
  if (!owner) return;
  const id = req.params.id;
  const scenario = await loadScenario(req, owner, id);
  if (!scenario) return fail(res, 404, 'session not found');
  if (!config.geminiKey) return fail(res, 400, geminiMissing);
  const transcript = (Array.isArray(req.body?.transcript) ? req.body.transcript : [])
    .slice(0, 60)
    .map((t) => ({
      role: t?.role === 'user' || t?.role === 'exhibit' ? t.role : 'model',
      text: String(t?.text || '').slice(0, 500),
    }));
  const excluded = (Array.isArray(req.body?.excluded) ? req.body.excluded : [])
    .filter((n) => Number.isInteger(n) && n >= 0 && n < transcript.length)
    .slice(0, 60);
  const metrics = req.body?.metrics && typeof req.body.metrics === 'object' ? req.body.metrics : {};
  const decision = req.body?.decision && typeof req.body.decision === 'object' ? req.body.decision : null;
  if (!transcript.some((t, i) => t.role === 'user' && !excluded.includes(i))) {
    return fail(res, 400, '採点できるあなたの発言がありません');
  }
  try {
    const review = await reviewMeeting({ scenario, transcript, excluded, metrics, decision });
    const packed = await scenarioPack(req, owner);
    const session = await store.saveSession(owner, id, { endedAt: new Date().toISOString(), transcript, excluded, metrics, decision });
    const sessionType = session.type || (packed?.id === id ? packed.type : '');
    await store.saveReview(owner, id, review);
    await store.addWeaknesses(owner, review.weaknesses, id);
    const userWords = metrics.userWords || 0;
    await store.appendMetrics(owner, {
      sessionId: id,
      date: new Date().toISOString(),
      type: scenario.type,
      calibration: sessionType === 'calibration',
      voiceMode: session.voiceMode,
      latencyMedianSec: metrics.latencyMedianSec ?? null,
      wpm: metrics.wpm ?? null,
      fillerPer100: metrics.fillerPer100 ?? null,
      errorsPer100: userWords ? +((review.error_count / userWords) * 100).toFixed(2) : null,
      ...review.scores,
      decisionReached: review.decision_reached,
      numberAndDriverFirst: review.first_two_sentences_have_number_and_driver,
    });
    res.json({ review, history: await store.history(owner) });
  } catch (e) {
    console.error('review failed');
    fail(res, 502, '採点に失敗しました');
  }
});

if (existsSync(paths.dist)) {
  app.use(express.static(paths.dist));
}

export default app;

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  app.listen(config.port, () => {
    console.log(`Actuarial English Gym server: http://localhost:${config.port}`);
    if (!config.geminiKey) console.log(geminiMissing);
    if (!(config.elevenKey && config.elevenVoice)) {
      console.log('ElevenLabs は未設定です。.env.local に ELEVENLABS_API_KEY と ELEVENLABS_VOICE_ID を入れてください');
    }
  });
}
