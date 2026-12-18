import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import express from 'express';
import { GoogleGenAI, Modality } from '@google/genai';
import { ROOT, config, paths } from './config.mjs';
import { scenarioFile, store } from './store.mjs';
import { buildSystemPrompt, tools } from './prompt.mjs';
import { reviewMeeting } from './review.mjs';
import { getIdentity } from '../cursor/identity.js';

const app = express();
app.use(express.json({ limit: '128kb' }));
app.use('/images', express.static(paths.images));

const fail = (res, status, message) => res.status(status).json({ error: message });
const geminiMissing = process.env.CURSOR_APP_ID
  ? 'GEMINI_API_KEY が未設定です'
  : process.env.VERCEL
    ? 'GEMINI_API_KEY が未設定です。Vercel の環境変数に入れて再デプロイしてください'
    : '.env.local の GEMINI_API_KEY が空です';

async function caller(req, res) {
  const identity = await getIdentity(req);
  if (identity.verified && identity.sub) return identity.sub;
  fail(res, 401, 'サインインが必要です');
  return null;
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

async function paidCaller(req, res, action, max) {
  const owner = await caller(req, res);
  if (!owner) return null;
  if (overLimit(owner, action, max, 60 * 60 * 1000)) {
    fail(res, 429, 'しばらく待ってからもう一度試してください');
    return null;
  }
  return owner;
}

function runPython(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.python, args, { cwd: ROOT });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `python exited ${code}`))));
  });
}

app.get('/api/status', (_req, res) => {
  res.json({
    gemini: Boolean(config.geminiKey),
    elevenlabs: Boolean(config.elevenKey && config.elevenVoice),
    liveModel: config.liveModel,
  });
});

const imageName = (f) => /\.(png|jpe?g|webp|svg)$/i.test(f);

app.get('/api/images', async (_req, res) => {
  const fromDisk = (await fs.readdir(paths.images).catch(() => [])).filter(imageName);
  if (fromDisk.length) return res.json(fromDisk);
  const listed = JSON.parse(await fs.readFile(paths.imageList, 'utf8').catch(() => '[]'));
  res.json(listed.filter(imageName));
});

// サーバーレスでは資料を書いたインスタンスと次のリクエストが別になる。資料は Cookie にも載せる。
function rememberScenario(res, id, type, scenario) {
  const payload = gzipSync(JSON.stringify({ id, type, scenario })).toString('base64url');
  const secure = process.env.VERCEL || process.env.CURSOR_APP_ID ? '; Secure' : '';
  res.append('Set-Cookie', `gym_scenario=${payload}; HttpOnly; Path=/; Max-Age=7200; SameSite=Lax${secure}`);
}

function scenarioPack(req) {
  const header = req.headers.cookie || '';
  const match = header.match(/(?:^|;\s*)gym_scenario=([^;]+)/);
  if (!match) return null;
  try {
    return JSON.parse(gunzipSync(Buffer.from(decodeURIComponent(match[1]), 'base64url')).toString('utf8'));
  } catch {
    return null;
  }
}

async function loadScenario(req, owner, id) {
  const saved = await store.loadScenario(owner, id);
  if (saved) return saved;
  const packed = scenarioPack(req);
  if (packed?.id === id) return packed.scenario;
  return null;
}

app.get('/api/history', async (req, res) => {
  const owner = await caller(req, res);
  if (!owner) return;
  res.json(await store.history(owner));
});

app.post('/api/session/prepare', async (req, res) => {
  const owner = await paidCaller(req, res, 'prepare', 30);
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
    }
    await store.saveScenario(owner, id, scenario);
    await store.saveSession(owner, id, { id, type, scenarioId: scenario.id, preparedAt: new Date().toISOString() });
    rememberScenario(res, id, type, scenario);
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
  } catch (e) {
    console.error(e);
    fail(res, 500, `会議資料を作れませんでした: ${e.message}`);
  }
});

app.post('/api/session/:id/token', async (req, res) => {
  const owner = await paidCaller(req, res, 'token', 20);
  if (!owner) return;
  if (!config.geminiKey) return fail(res, 400, geminiMissing);
  const voiceMode = req.body?.voiceMode === 'elevenlabs' ? 'elevenlabs' : 'gemini';
  if (voiceMode === 'elevenlabs' && !(config.elevenKey && config.elevenVoice)) {
    return fail(res, 400, 'ELEVENLABS_API_KEY と ELEVENLABS_VOICE_ID が未設定です');
  }
  const scenario = await loadScenario(req, owner, req.params.id);
  if (!scenario) return fail(res, 404, 'session not found');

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
    console.error(e);
    fail(res, 502, `Gemini の一時トークンを取得できませんでした: ${e.message}`);
  }
});

app.post('/api/speak', async (req, res) => {
  if (!(await paidCaller(req, res, 'speak', 180))) return;
  const text = String(req.body?.text || '').trim().slice(0, 600);
  if (!text) return fail(res, 400, 'empty text');
  if (!(config.elevenKey && config.elevenVoice)) return fail(res, 400, 'ElevenLabs is not configured');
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
      const detail = await r.text();
      return fail(res, r.status, `ElevenLabs: ${detail.slice(0, 300)}`);
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    for await (const chunk of r.body) res.write(chunk);
    res.end();
  } catch (e) {
    if (e.name !== 'AbortError') {
      console.error(e);
      if (!res.headersSent) fail(res, 502, e.message);
    }
  }
});

app.post('/api/session/:id/review', async (req, res) => {
  const owner = await paidCaller(req, res, 'review', 20);
  if (!owner) return;
  if (!config.geminiKey) return fail(res, 400, geminiMissing);
  const id = req.params.id;
  const scenario = await loadScenario(req, owner, id);
  if (!scenario) return fail(res, 404, 'session not found');
  const { transcript = [], excluded = [], metrics = {}, decision = null } = req.body || {};
  if (!transcript.some((t, i) => t.role === 'user' && !excluded.includes(i))) {
    return fail(res, 400, '採点できるあなたの発言がありません');
  }
  try {
    const review = await reviewMeeting({ scenario, transcript, excluded, metrics, decision });
    const packed = scenarioPack(req);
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
    console.error(e);
    fail(res, 502, `採点に失敗しました: ${e.message}`);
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
