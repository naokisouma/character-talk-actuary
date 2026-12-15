import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from './config.mjs';

const read = (name) => fs.readFile(path.join(ROOT, name), 'utf8');

function tableText(t) {
  const lines = [`### ${t.title}`, `| ${t.columns.join(' | ')} |`, `|${t.columns.map(() => '---').join('|')}|`];
  for (const row of t.rows) lines.push(`| ${row.map((v) => (v === '' ? ' ' : v)).join(' | ')} |`);
  return lines.join('\n');
}

export function publicText(scenario) {
  const p = scenario.public;
  return [
    `${scenario.company}, ${scenario.line}. Valuation date ${scenario.valuation}. Topic: ${scenario.title}.`,
    p.headline,
    ...p.tables.map(tableText),
    `Today's question: ${p.ask}`,
  ].join('\n\n');
}

// md は接続のたびに読み直すので、ファイルを直したら再接続だけで反映される。
export async function buildSystemPrompt(scenario, carryOver) {
  const [character, profile, rules, scenarioRules] = await Promise.all([
    read('character.md'),
    read('user_profile.md'),
    read('meeting_rules.md'),
    read('scenario_rules.md'),
  ]);
  const h = scenario.hidden;

  const pack = [
    "# Today's meeting pack",
    '## What the user can see',
    publicText(scenario),
    '## Only you know (reveal one fact at a time, only when earned)',
    ...h.facts.map((f) => `- [${f.id}] ${f.text}`),
    '## New data to present around minute two (call show_exhibit with exactly this)',
    `Title: ${h.new_data.title}`,
    ...h.new_data.lines.map((l) => `- ${l}`),
    '## Premise change around minute three or four',
    h.premise_change,
    '## The decision you need today',
    h.decision,
    '## What a strong answer contains (never say this)',
    ...h.strong_answer.map((s) => `- ${s}`),
    '## How to open',
    h.opening_hint,
  ];

  if (carryOver.length) {
    pack.push('## Carry-over from previous meetings');
    for (const w of carryOver) {
      pack.push(`- Pattern: ${w.pattern}. Create a moment where the user naturally needs a sentence like: "${w.target}"`);
    }
  }

  return [character, profile, rules, scenarioRules, pack.join('\n\n')].join('\n\n---\n\n');
}

export const POSES = ['normal', 'listening', 'think', 'confused', 'skeptical', 'impatient', 'satisfied', 'surprised'];

export const tools = [
  {
    functionDeclarations: [
      {
        name: 'set_pose',
        description: 'Change your facial expression and posture. Call at the start of every turn, before speaking.',
        parameters: {
          type: 'OBJECT',
          properties: { pose: { type: 'STRING', enum: POSES } },
          required: ['pose'],
        },
      },
      {
        name: 'show_exhibit',
        description: "Put the new data from today's meeting pack on the user's screen. Call once, when you present it.",
        parameters: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            lines: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['title', 'lines'],
        },
      },
      {
        name: 'record_decision',
        description: 'Record the recommendation you will take forward, or that no clear recommendation was reached.',
        parameters: {
          type: 'OBJECT',
          properties: {
            decision: { type: 'STRING', description: 'One sentence.' },
            reached: { type: 'BOOLEAN' },
          },
          required: ['decision', 'reached'],
        },
      },
    ],
  },
];
