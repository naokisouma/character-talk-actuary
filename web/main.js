import { createEngine, startMic, toBase64, createSink, MIC_AUDIO } from './audio.js';
import { createAvatar } from './avatar.js';

const MEETING_SEC = 5 * 60;
const BRIEF_SEC = 60;
const LONG_TALK_MS = 40000;
const FILLERS = /\b(um+|uh+|uhm|erm|er|ah+|hmm+)\b/gi;

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (sec) => `${Math.floor(Math.max(0, sec) / 60)}:${String(Math.max(0, Math.round(sec)) % 60).padStart(2, '0')}`;

const state = {
  phase: 'idle',
  status: { gemini: false, elevenlabs: false },
  voiceMode: localStorage.getItem('voiceMode') || 'gemini',
  sessionId: null,
  scenario: null,
  engine: null,
  sink: null,
  live: null,
  stopMic: null,
  transcript: [],
  decision: null,
  closing: false,
  timers: [],
  metrics: null,
};

const avatar = createAvatar($('#avatar'), () => state.engine || { level: () => 0 });

// ---------- 画面の部品 ----------

function toast(msg, ms = 5000) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), ms);
}

function setPhase(phase, label) {
  state.phase = phase;
  $('#phase').textContent = label;
  $('#prepare').hidden = !['idle', 'review'].includes(phase);
  $('#start').hidden = phase !== 'brief';
  $('#end').hidden = phase !== 'meeting';
  $('#type').disabled = ['meeting', 'connecting'].includes(phase);
  document.querySelectorAll('#voice button').forEach((b) => (b.disabled = ['meeting', 'connecting'].includes(phase) || (b.dataset.mode === 'elevenlabs' && !state.status.elevenlabs)));
  document.body.dataset.phase = phase;
}

function renderVoice() {
  document.querySelectorAll('#voice button').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.voiceMode));
}

const isYear = (v) => Number.isInteger(v) && v >= 1900 && v <= 2100;
const cell = (v) => (typeof v === 'number' && !isYear(v) ? v.toFixed(1) : v);

function tableHtml(t) {
  return `<div class="tbl"><div class="tbl-title">${esc(t.title)}</div><table><thead><tr>${t.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${t.rows
    .map((r) => `<tr>${r.map((v) => `<td>${esc(cell(v))}</td>`).join('')}</tr>`)
    .join('')}</tbody></table></div>`;
}

function renderBrief(s) {
  $('#briefBody').innerHTML = `
    <div class="pack-meta">${esc(s.company)} · ${esc(s.line)} · ${esc(s.valuation)}</div>
    <h2>${esc(s.title)}</h2>
    <p class="headline">${esc(s.public.headline)}</p>
    ${s.public.tables.map(tableHtml).join('')}
    <p class="ask"><span>Today's question</span>${esc(s.public.ask)}</p>
    <div id="exhibits"></div>`;
  $('#brief').open = true;
}

// ---------- 会話の記録 ----------

let curUser = null;
let curJames = null;

function pushTurn(role) {
  const turn = { role, text: '', at: Date.now() };
  state.transcript.push(turn);
  const el = document.createElement('div');
  el.className = `bubble ${role}`;
  el.dataset.index = String(state.transcript.length - 1);
  el.innerHTML = `<div class="who">${role === 'user' ? 'You' : 'James'}</div><div class="text"></div>`;
  $('#chat').appendChild(el);
  turn.el = el;
  return turn;
}

function appendText(turn, text) {
  turn.text += text;
  turn.el.querySelector('.text').textContent = turn.text.trim();
  turn.el.scrollIntoView({ block: 'end', behavior: 'smooth' });
}

function addUserText(text) {
  if (!curUser) {
    curJames = null;
    curUser = pushTurn('user');
  }
  appendText(curUser, text);
}

function addJamesText(text) {
  if (!curJames) {
    curUser = null;
    curJames = pushTurn('james');
  }
  appendText(curJames, text);
}

function addExhibit(title, lines) {
  state.transcript.push({ role: 'exhibit', text: `${title}: ${lines.join(' / ')}`, at: Date.now() });
  const html = `<div class="exhibit"><div class="ex-label">New data</div><strong>${esc(title)}</strong><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>`;
  $('#chat').insertAdjacentHTML('beforeend', html);
  $('#exhibits')?.insertAdjacentHTML('beforeend', html);
  $('#chat').lastElementChild.scrollIntoView({ block: 'end', behavior: 'smooth' });
}

// ---------- 計測 ----------

function freshMetrics() {
  return { segments: [], latencies: [], jamesIdleAt: null, interrupts: 0, longTalkCuts: 0 };
}

const vad = { speaking: false, loud: 0, strong: 0, lastLoud: 0, segStart: 0, nudged: false };

function onMicChunk(pcm, rms) {
  if (state.live && state.phase === 'meeting') {
    state.live.sendRealtimeInput({ audio: { data: toBase64(pcm), mimeType: 'audio/pcm;rate=16000' } });
  }
  if (state.phase !== 'meeting') return;
  const now = performance.now();
  const m = state.metrics;

  if (rms > 0.025) {
    vad.lastLoud = now;
    vad.loud++;
    if (!vad.speaking && vad.loud >= 2) {
      vad.speaking = true;
      vad.segStart = now - 200;
      vad.nudged = false;
      if (m.jamesIdleAt != null) {
        const sec = (vad.segStart - m.jamesIdleAt) / 1000;
        if (sec >= 0 && sec < 30) m.latencies.push(+sec.toFixed(2));
        m.jamesIdleAt = null;
      }
    }
  } else {
    vad.loud = 0;
  }

  // ElevenLabs の読み上げ中に話し始めたら、読み上げを止める。Gemini の声は Live 側が止める。
  vad.strong = rms > 0.05 ? vad.strong + 1 : 0;
  if (state.voiceMode === 'elevenlabs' && vad.strong >= 3 && state.sink?.busy()) {
    state.sink.cancel();
    m.interrupts++;
  }

  if (vad.speaking && now - vad.lastLoud > 700) {
    vad.speaking = false;
    m.segments.push([vad.segStart, vad.lastLoud]);
  }
  if (vad.speaking && !vad.nudged && now - vad.segStart > LONG_TALK_MS) {
    vad.nudged = true;
    m.longTalkCuts++;
    cue('[Facilitator: the user has been talking for over 40 seconds without a clear conclusion. Cut in now with the impatient pose and ask for the recommendation in one sentence.]');
  }
}

function summarize(excluded = new Set()) {
  const m = state.metrics;
  const userTurns = state.transcript.map((t, i) => [t, i]).filter(([t, i]) => t.role === 'user' && !excluded.has(i));
  const text = userTurns.map(([t]) => t.text).join(' ');
  const words = (text.match(/[A-Za-z0-9][A-Za-z0-9'.%-]*/g) || []).length;
  const speakSec = m.segments.reduce((s, [a, b]) => s + (b - a) / 1000, 0);
  const fillers = (text.match(FILLERS) || []).length;
  const lat = [...m.latencies].sort((a, b) => a - b);
  const median = lat.length ? lat[Math.floor((lat.length - 1) / 2)] : null;
  return {
    userWords: words,
    speakingSec: +speakSec.toFixed(1),
    wpm: speakSec > 5 ? Math.round((words / speakSec) * 60) : null,
    fillerPer100: words ? +((fillers / words) * 100).toFixed(1) : null,
    latencyMedianSec: median,
    latencies: m.latencies,
    interrupts: m.interrupts,
    longTalkCuts: m.longTalkCuts,
  };
}

// ---------- Live ----------

function cue(text) {
  try {
    state.live?.sendRealtimeInput({ text });
  } catch (e) {
    console.warn(e);
  }
}

function handleToolCall(toolCall) {
  const functionResponses = [];
  for (const fc of toolCall.functionCalls || []) {
    const args = fc.args || {};
    if (fc.name === 'set_pose') {
      avatar.setPose(args.pose);
    } else if (fc.name === 'show_exhibit') {
      addExhibit(args.title || 'New data', Array.isArray(args.lines) ? args.lines : []);
    } else if (fc.name === 'record_decision') {
      state.decision = { decision: args.decision || '', reached: Boolean(args.reached) };
      const el = $('#decision');
      el.hidden = false;
      el.className = `decision ${state.decision.reached ? 'ok' : 'no'}`;
      el.innerHTML = `<span>${state.decision.reached ? 'Decision' : 'No decision'}</span>${esc(state.decision.decision)}`;
      state.closing = true;
      state.timers.push(setTimeout(() => state.phase === 'meeting' && endMeeting(), 25000));
    }
    functionResponses.push({ id: fc.id, name: fc.name, response: { result: 'ok' } });
  }
  if (functionResponses.length) state.live?.sendToolResponse({ functionResponses });
}

function onLiveMessage(msg) {
  if (msg.toolCall) handleToolCall(msg.toolCall);
  const sc = msg.serverContent;
  if (!sc) return;
  if (sc.interrupted) {
    state.sink.cancel();
    curJames = null;
  }
  if (sc.inputTranscription?.text) addUserText(sc.inputTranscription.text);
  for (const part of sc.modelTurn?.parts || []) {
    if (part.inlineData?.data && /audio/.test(part.inlineData.mimeType || 'audio')) state.sink.onAudio(part.inlineData.data);
  }
  if (sc.outputTranscription?.text) {
    addJamesText(sc.outputTranscription.text);
    state.sink.onText(sc.outputTranscription.text);
  }
  if (sc.turnComplete) {
    state.sink.onTurnComplete();
    curJames = null;
  }
}

function onJamesIdle() {
  if (state.phase !== 'meeting') return;
  state.metrics.jamesIdleAt = performance.now();
  if (state.closing) state.timers.push(setTimeout(() => state.phase === 'meeting' && endMeeting(), 1200));
}

async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `${r.status}`);
  return data;
}

// ---------- 流れ ----------

async function prepare() {
  setPhase('preparing', '資料を作成中');
  $('#review').hidden = true;
  $('#review').innerHTML = '';
  $('#chat').innerHTML = '';
  $('#decision').hidden = true;
  avatar.setPose('normal');
  try {
    const r = await api('/api/session/prepare', { type: $('#type').value });
    state.sessionId = r.sessionId;
    state.scenario = r.scenario;
    renderBrief(r.scenario);
    setPhase('brief', '資料を読む時間');
    let left = BRIEF_SEC;
    $('#timer').textContent = fmt(left);
    clearInterval(state.briefTimer);
    state.briefTimer = setInterval(() => {
      left -= 1;
      $('#timer').textContent = fmt(left);
      if (left <= 0) {
        clearInterval(state.briefTimer);
        $('#phase').textContent = '準備ができたら会議を始める';
      }
    }, 1000);
  } catch (e) {
    toast(e.message);
    setPhase('idle', '待機中');
  }
}

function meetingError(error) {
  const name = error?.name || '';
  const message = error?.message || String(error || '');
  if (name === 'NotAllowedError' || name === 'SecurityError' || message === 'Permission denied') {
    return 'マイクの使用が許可されていません。ブラウザでマイクを許可してから、もう一度会議を始めてください。';
  }
  if (name === 'NotFoundError' || name === 'NotSupportedError') {
    return 'マイクを使えません。マイクがつながっているか確認してから、もう一度会議を始めてください。';
  }
  return message;
}

async function startMeeting() {
  clearInterval(state.briefTimer);
  setPhase('connecting', '接続中');
  let micStream = null;
  try {
    state.engine ||= createEngine();
    // クリックの直後にマイクを頼む。接続を待ってからだと、ブラウザが許可を拒むことがある。
    const resume = state.engine.ctx.resume();
    const micRequest = navigator.mediaDevices.getUserMedia({ audio: MIC_AUDIO });
    await resume;
    micStream = await micRequest;
    const r = await api(`/api/session/${state.sessionId}/token`, { voiceMode: state.voiceMode });

    state.transcript = [];
    state.decision = null;
    state.closing = false;
    state.metrics = freshMetrics();
    curUser = curJames = null;
    $('#chat').innerHTML = '';
    state.sink = createSink(state.voiceMode, state.engine, {
      onIdle: onJamesIdle,
      onError: (e) => toast(`読み上げに失敗しました: ${e.message}`),
    });

    const { GoogleGenAI, Modality } = await import('@google/genai');
    const ai = new GoogleGenAI({ apiKey: r.token, httpOptions: { apiVersion: r.apiVersion } });
    state.live = await ai.live.connect({
      model: r.model,
      config: { responseModalities: [Modality.AUDIO] },
      callbacks: {
        onmessage: onLiveMessage,
        onerror: (e) => toast(`Live のエラー: ${e.message || e.type}`),
        onclose: (e) => {
          if (state.phase === 'meeting') {
            toast(`接続が切れました${e?.reason ? `: ${e.reason}` : ''}`);
            endMeeting();
          }
        },
      },
    });
    state.stopMic = await startMic(state.engine, onMicChunk, micStream);
    micStream = null;
    setPhase('meeting', '会議中');
    cue('[Facilitator: The user has read the meeting pack. The meeting starts now. Open the meeting.]');

    const startedAt = performance.now();
    let warned = false;
    let timeUp = false;
    state.meetingTimer = setInterval(() => {
      const left = MEETING_SEC - (performance.now() - startedAt) / 1000;
      $('#timer').textContent = fmt(left);
      $('#timer').classList.toggle('low', left <= 60);
      if (!warned && left <= 60) {
        warned = true;
        cue('[Facilitator: one minute left. Push for a decision.]');
      }
      if (!timeUp && left <= 0) {
        timeUp = true;
        state.closing = true;
        cue('[Facilitator: time is up. Call record_decision now and close the meeting in one sentence.]');
        state.timers.push(setTimeout(() => state.phase === 'meeting' && endMeeting(), 30000));
      }
    }, 250);
  } catch (e) {
    console.error(e);
    micStream?.getTracks().forEach((track) => track.stop());
    toast(meetingError(e), 8000);
    teardown();
    setPhase('brief', '資料を読む時間');
  }
}

function teardown() {
  clearInterval(state.meetingTimer);
  state.timers.forEach(clearTimeout);
  state.timers = [];
  state.stopMic?.();
  state.stopMic = null;
  try {
    state.live?.close();
  } catch {}
  state.live = null;
}

function endMeeting() {
  if (state.phase !== 'meeting') return;
  if (vad.speaking) {
    vad.speaking = false;
    state.metrics.segments.push([vad.segStart, vad.lastLoud]);
  }
  setPhase('review', '会議終了');
  teardown();
  state.sink?.cancel();
  avatar.setPose('normal');
  showReviewPrep();
}

function showReviewPrep() {
  document.querySelectorAll('.bubble.user').forEach((el) => {
    el.insertAdjacentHTML('beforeend', `<label class="misheard"><input type="checkbox" data-index="${el.dataset.index}" /> 聞き取り違い</label>`);
  });
  const m = summarize();
  const box = $('#review');
  box.hidden = false;
  box.innerHTML = `
    <h2>Feedback</h2>
    <p class="note">あなたの発言で、音声認識が言ったことと違う行に「聞き取り違い」を付けてから採点してください。付けた行は英語の誤りとして数えません。</p>
    ${metricTiles(m)}
    <button id="score" class="primary">採点する</button>`;
  $('#score').onclick = score;
  box.scrollIntoView({ behavior: 'smooth' });
}

function metricTiles(m, errorsPer100) {
  const tile = (label, value, unit = '') => `<div class="tile"><div class="tile-v">${value ?? '–'}<small>${value == null ? '' : unit}</small></div><div class="tile-l">${label}</div></div>`;
  return `<div class="tiles">
    ${tile('Response latency (median)', m.latencyMedianSec, 's')}
    ${tile('Words per minute', m.wpm)}
    ${tile('Fillers / 100 words', m.fillerPer100)}
    ${errorsPer100 !== undefined ? tile('Errors / 100 words', errorsPer100) : tile('Words spoken', m.userWords)}
  </div>`;
}

async function score() {
  const excluded = new Set([...document.querySelectorAll('.misheard input:checked')].map((i) => Number(i.dataset.index)));
  const metrics = summarize(excluded);
  const btn = $('#score');
  btn.disabled = true;
  btn.textContent = '採点中…';
  try {
    const transcript = state.transcript.map(({ role, text, at }) => ({ role, text: text.trim(), at }));
    const { review, history } = await api(`/api/session/${state.sessionId}/review`, {
      transcript,
      excluded: [...excluded],
      metrics,
      decision: state.decision,
    });
    renderReview(review, metrics, history);
  } catch (e) {
    toast(e.message, 8000);
    btn.disabled = false;
    btn.textContent = '採点する';
  }
}

function renderReview(r, m, history) {
  const errorsPer100 = m.userWords ? +((r.error_count / m.userWords) * 100).toFixed(1) : null;
  const label = { grammar: '文法', word_choice: '語の選択', collocation: 'コロケーション', technical: '専門', suggestion: '言い換え' };
  const kinds = new Set(['grammar', 'word_choice', 'collocation', 'technical', 'suggestion']);
  const item = (it) => {
    const kind = kinds.has(it.kind) ? it.kind : 'suggestion';
    return `<li class="item ${kind}">
      <div class="kind">${label[kind]}</div>
      <div class="said">${esc(it.said)}</div>
      ${kind !== 'suggestion' ? `<div class="fix">${esc(it.corrected)}</div>` : ''}
      <div class="better">${esc(it.better)}</div>
      <div class="why">${esc(it.note_ja)}</div>
    </li>`;
  };
  const errors = r.items.filter((i) => i.kind !== 'suggestion');
  const suggestions = r.items.filter((i) => i.kind === 'suggestion');
  const scoreOf = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(5, Math.round(n))) : 0;
  };
  const bar = (name, v) => {
    const n = scoreOf(v);
    return `<div class="score"><span>${name}</span><div class="bar"><i style="width:${(n / 5) * 100}%"></i></div><b>${n}</b></div>`;
  };
  const cell = (v) => esc(v ?? '–');
  const hist = (history || []).slice(-10).reverse();

  $('#review').innerHTML = `
    <h2>Feedback</h2>
    <p class="summary">${esc(r.summary_ja)}</p>
    ${metricTiles(m, errorsPer100)}
    <div class="flags">
      <span class="${r.decision_reached ? 'ok' : 'no'}">${r.decision_reached ? '結論を出せた' : '結論が出なかった'}</span>
      <span class="${r.first_two_sentences_have_number_and_driver ? 'ok' : 'no'}">${r.first_two_sentences_have_number_and_driver ? '最初の2文に数字とドライバー' : '最初の2文に数字かドライバーがない'}</span>
    </div>
    <div class="scores">
      ${bar('Conciseness', r.scores.conciseness)}
      ${bar('Logic', r.scores.logic)}
      ${bar('Technical accuracy', r.scores.technical_accuracy)}
      ${bar('Adaptability', r.scores.adaptability)}
    </div>
    <div class="steal"><span>次回言えるようにする1文</span>${esc(r.steal_sentence)}</div>
    <h3>誤り（${errors.length}）</h3>
    <ul class="items">${errors.map(item).join('') || '<li class="none">なし</li>'}</ul>
    <h3>よりよい言い方</h3>
    <ul class="items">${suggestions.map(item).join('') || '<li class="none">なし</li>'}</ul>
    <h3>模範回答</h3>
    <p class="model">${esc(r.model_answer)}</p>
    <h3>次の会議に持ち越す弱点</h3>
    <ul class="weak">${r.weaknesses.map((w) => `<li><b>${esc(w.pattern)}</b><div>${esc(w.said)}</div><div class="better">${esc(w.target)}</div></li>`).join('') || '<li class="none">なし</li>'}</ul>
    <h3>最近の記録</h3>
    <table class="history"><thead><tr><th>日付</th><th>種類</th><th>反応(秒)</th><th>WPM</th><th>誤り/100語</th><th>簡潔</th><th>論理</th><th>専門</th><th>対応</th></tr></thead>
    <tbody>${hist
      .map(
        (h) => `<tr class="${h.calibration ? 'cal' : ''}"><td>${esc(String(h.date || '').slice(5, 16).replace('T', ' '))}</td><td>${h.calibration ? '定点' : esc(h.type)}</td><td>${cell(h.latencyMedianSec)}</td><td>${cell(h.wpm)}</td><td>${cell(h.errorsPer100)}</td><td>${cell(h.conciseness)}</td><td>${cell(h.logic)}</td><td>${cell(h.technical_accuracy)}</td><td>${cell(h.adaptability)}</td></tr>`,
      )
      .join('')}</tbody></table>`;
}

// ---------- 起動 ----------

async function loadStatus() {
  try {
    const response = await fetch('/api/status');
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `${response.status}`);
    state.status = data;
  } catch (error) {
    state.status = { gemini: false, elevenlabs: false };
    toast(error.message || '状態を確認できませんでした', 10000);
    renderVoice();
    setPhase(state.phase, $('#phase').textContent);
    return;
  }
  if (state.voiceMode === 'elevenlabs' && !state.status.elevenlabs) state.voiceMode = 'gemini';
  const pill = (ok, label) => `<span class="pill ${ok ? 'ok' : 'no'}">${label}</span>`;
  $('#status').innerHTML = pill(state.status.gemini, 'Gemini') + pill(state.status.elevenlabs, 'ElevenLabs');
  if (!state.status.gemini) {
    const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    toast(
      local
        ? '.env.local の GEMINI_API_KEY を入れて、サーバーを起動し直してください。'
        : 'GEMINI_API_KEY が未設定です。',
      10000,
    );
  }
  renderVoice();
  setPhase(state.phase, $('#phase').textContent);
}

document.querySelectorAll('#voice button').forEach((b) => {
  b.onclick = () => {
    state.voiceMode = b.dataset.mode;
    localStorage.setItem('voiceMode', state.voiceMode);
    renderVoice();
  };
});

const subs = $('#subs');
subs.checked = localStorage.getItem('subtitles') !== 'off';
document.body.classList.toggle('no-subs', !subs.checked);
subs.onchange = () => {
  localStorage.setItem('subtitles', subs.checked ? 'on' : 'off');
  document.body.classList.toggle('no-subs', !subs.checked);
};

$('#prepare').onclick = prepare;
$('#start').onclick = startMeeting;
$('#end').onclick = endMeeting;

setPhase('idle', '待機中');
loadStatus();
