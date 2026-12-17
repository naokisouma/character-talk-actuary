import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import express from 'express';
import { GoogleGenAI, Modality } from '@google/genai';
import { ROOT, config, paths } from './config.mjs';
import { store } from './store.mjs';
import { buildSystemPrompt, tools } from './prompt.mjs';
import { reviewMeeting } from './review.mjs';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/images', express.static(paths.images));

const fail = (res, status, message) => res.status(status).json({ error: message });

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

app.get('/api/images', async (_req, res) => {
  const files = await fs.readdir(paths.images).catch(() => []);
  res.json(files.filter((f) => /\.(png|jpe?g|webp|svg)$/i.test(f)));
});

app.get('/api/history', async (_req, res) => {
  res.json(await store.history());
});

app.post('/api/session/prepare', async (req, res) => {
  const type = req.body?.type || 'random';
  const id = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  try {
    if (type === 'calibration') {
      const fixed = JSON.parse(await fs.readFile(path.join(paths.scenarios, 'fixed', 'calibration.json'), 'utf8'));
      await store.saveScenario(id, fixed);
    } else {
      const allowed = ['random', 'ultimate_movement', 'cl_bf_divergence', 'ifrs17'];
      if (!allowed.includes(type)) return fail(res, 400, 'unknown type');
      await runPython(['scripts/generate_scenario.py', '--type', type, '--out', store.scenarioPath(id)]);
    }
    const scenario = await store.loadScenario(id);
    await store.saveSession(id, { id, type, scenarioId: scenario.id, preparedAt: new Date().toISOString() });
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
  if (!config.geminiKey) return fail(res, 400, '.env.local の GEMINI_API_KEY が空です');
  const voiceMode = req.body?.voiceMode === 'elevenlabs' ? 'elevenlabs' : 'gemini';
  if (voiceMode === 'elevenlabs' && !(config.elevenKey && config.elevenVoice)) {
    return fail(res, 400, '.env.local の ELEVENLABS_API_KEY と ELEVENLABS_VOICE_ID を入れてください');
  }
  const scenario = await store.loadScenario(req.params.id);
  if (!scenario) return fail(res, 404, 'session not found');

  try {
    const carryOver = await store.pickCarryOver(req.params.id);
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
    await store.saveSession(req.params.id, {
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
  if (!config.geminiKey) return fail(res, 400, '.env.local の GEMINI_API_KEY が空です');
  const id = req.params.id;
  const scenario = await store.loadScenario(id);
  if (!scenario) return fail(res, 404, 'session not found');
  const { transcript = [], excluded = [], metrics = {}, decision = null } = req.body || {};
  if (!transcript.some((t, i) => t.role === 'user' && !excluded.includes(i))) {
    return fail(res, 400, '採点できるあなたの発言がありません');
  }
  try {
    const review = await reviewMeeting({ scenario, transcript, excluded, metrics, decision });
    const session = await store.saveSession(id, { endedAt: new Date().toISOString(), transcript, excluded, metrics, decision });
    await store.saveReview(id, review);
    await store.addWeaknesses(review.weaknesses, id);
    const userWords = metrics.userWords || 0;
    await store.appendMetrics({
      sessionId: id,
      date: new Date().toISOString(),
      type: scenario.type,
      calibration: session.type === 'calibration',
      voiceMode: session.voiceMode,
      latencyMedianSec: metrics.latencyMedianSec ?? null,
      wpm: metrics.wpm ?? null,
      fillerPer100: metrics.fillerPer100 ?? null,
      errorsPer100: userWords ? +((review.error_count / userWords) * 100).toFixed(2) : null,
      ...review.scores,
      decisionReached: review.decision_reached,
      numberAndDriverFirst: review.first_two_sentences_have_number_and_driver,
    });
    res.json({ review, history: await store.history() });
  } catch (e) {
    console.error(e);
    fail(res, 502, `採点に失敗しました: ${e.message}`);
  }
});

if (existsSync(paths.dist)) {
  app.use(express.static(paths.dist));
}

app.listen(config.port, () => {
  console.log(`Actuarial English Gym server: http://localhost:${config.port}`);
  if (!config.geminiKey) console.log('GEMINI_API_KEY が .env.local にまだありません');
  if (!(config.elevenKey && config.elevenVoice)) {
    console.log('ElevenLabs は未設定です。.env.local に ELEVENLABS_API_KEY と ELEVENLABS_VOICE_ID を入れてください');
  }
});
