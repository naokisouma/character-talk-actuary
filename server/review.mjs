import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { ROOT, config } from './config.mjs';
import { publicText } from './prompt.mjs';

const schema = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          kind: { type: 'STRING', enum: ['grammar', 'word_choice', 'collocation', 'technical', 'suggestion'] },
          said: { type: 'STRING' },
          corrected: { type: 'STRING' },
          better: { type: 'STRING' },
          note_ja: { type: 'STRING' },
        },
        required: ['kind', 'said', 'corrected', 'better', 'note_ja'],
      },
    },
    error_count: { type: 'INTEGER' },
    scores: {
      type: 'OBJECT',
      properties: {
        conciseness: { type: 'INTEGER' },
        logic: { type: 'INTEGER' },
        technical_accuracy: { type: 'INTEGER' },
        adaptability: { type: 'INTEGER' },
      },
      required: ['conciseness', 'logic', 'technical_accuracy', 'adaptability'],
    },
    decision_reached: { type: 'BOOLEAN' },
    first_two_sentences_have_number_and_driver: { type: 'BOOLEAN' },
    model_answer: { type: 'STRING' },
    steal_sentence: { type: 'STRING' },
    weaknesses: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          pattern: { type: 'STRING' },
          said: { type: 'STRING' },
          target: { type: 'STRING' },
        },
        required: ['pattern', 'said', 'target'],
      },
    },
    summary_ja: { type: 'STRING' },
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
    ...scenario.hidden.strong_answer.map((s) => `- ${s}`),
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
      responseSchema: schema,
      temperature: 0.2,
    },
  });
  return JSON.parse(res.text);
}
