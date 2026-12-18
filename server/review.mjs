import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { ROOT, config } from './config.mjs';
import { publicText } from './prompt.mjs';

const schema = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['grammar', 'word_choice', 'collocation', 'technical', 'suggestion'] },
          said: { type: 'string' },
          corrected: { type: 'string' },
          better: { type: 'string' },
          note_ja: { type: 'string' },
        },
        required: ['kind', 'said', 'corrected', 'better', 'note_ja'],
      },
    },
    error_count: { type: 'integer' },
    scores: {
      type: 'object',
      properties: {
        conciseness: { type: 'integer' },
        logic: { type: 'integer' },
        technical_accuracy: { type: 'integer' },
        adaptability: { type: 'integer' },
      },
      required: ['conciseness', 'logic', 'technical_accuracy', 'adaptability'],
    },
    decision_reached: { type: 'boolean' },
    first_two_sentences_have_number_and_driver: { type: 'boolean' },
    model_answer: { type: 'string' },
    steal_sentence: { type: 'string' },
    weaknesses: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          said: { type: 'string' },
          target: { type: 'string' },
        },
        required: ['pattern', 'said', 'target'],
      },
    },
    summary_ja: { type: 'string' },
  },
  required: [
    'items', 'error_count', 'scores', 'decision_reached',
    'first_two_sentences_have_number_and_driver', 'model_answer', 'steal_sentence', 'weaknesses', 'summary_ja',
  ],
};

function transcriptText(transcript, excluded) {
  const skip = new Set(excluded || []);
  return transcript
    .map((t, i) => {
      if (t.role === 'exhibit') return `[EXHIBIT] ${t.text}`;
      const who = t.role === 'user' ? 'USER' : 'JAMES';
      const mark = t.role === 'user' && skip.has(i) ? ' (EXCLUDED: misheard)' : '';
      return `${who}${mark}: ${t.text}`;
    })
    .join('\n');
}

export async function reviewMeeting({ scenario, transcript, excluded, metrics, decision }) {
  const rules = await fs.readFile(path.join(ROOT, 'evaluation_rules.md'), 'utf8');
  const ai = new GoogleGenAI({ apiKey: config.geminiKey });
  const contents = [
    '# Meeting pack the user saw',
    publicText(scenario),
    '# What a strong answer contains',
    ...(Array.isArray(scenario?.hidden?.strong_answer) ? scenario.hidden.strong_answer : []).map((s) => `- ${s}`),
    '# Decision recorded by James',
    decision ? `${decision.decision} (reached: ${decision.reached})` : 'none',
    '# Measured by the app',
    JSON.stringify(metrics),
    '# Transcript',
    transcriptText(transcript, excluded),
  ].join('\n\n');

  const res = await ai.models.generateContent({
    model: config.reviewModel,
    contents,
    config: {
      systemInstruction: rules,
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
    },
  });
  const text = String(res.text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  const review = JSON.parse(text);
  if (!review || typeof review !== 'object') throw new Error('bad review');
  review.items = Array.isArray(review.items) ? review.items : [];
  review.weaknesses = Array.isArray(review.weaknesses) ? review.weaknesses : [];
  review.scores = review.scores && typeof review.scores === 'object' ? review.scores : {};
  if (!Number.isFinite(Number(review.error_count))) {
    review.error_count = review.items.filter((item) => item?.kind !== 'suggestion').length;
  }
  return review;
}
