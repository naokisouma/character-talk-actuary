import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// Vercel ではファイルが関数の作業ディレクトリに置かれる。
export const ROOT = process.env.VERCEL ? process.cwd() : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

dotenv.config({ path: path.join(ROOT, '.env.local'), quiet: true });

const env = (name, fallback = '') => (process.env[name] || '').trim() || fallback;

const vendoredPython = path.join(ROOT, 'vendor', 'python', 'bin', 'python3');
const dataRoot = process.env.VERCEL ? '/tmp/actuarial-gym' : path.join(ROOT, 'data');

export const config = {
  port: Number(env('PORT', '8787')),
  geminiKey: env('GEMINI_API_KEY'),
  liveModel: env('GEMINI_LIVE_MODEL', 'gemini-4-live'),
  liveApiVersion: env('GEMINI_API_VERSION', 'v1beta'),
  geminiVoice: env('GEMINI_VOICE', 'Charon'),
  // gemini-2.5-flash は 2026-12-01 から gemini-3.5-flash-lite に回される。採点はその後継を直接呼ぶ。
  reviewModel: env('GEMINI_REVIEW_MODEL', 'gemini-3.5-flash-lite'),
  elevenKey: env('ELEVENLABS_API_KEY'),
  elevenVoice: env('ELEVENLABS_VOICE_ID'),
  elevenModel: 'eleven_flash_v2_5',
  python: env('PYTHON', existsSync(vendoredPython) ? vendoredPython : process.platform === 'win32' ? 'python' : 'python3'),
};

export const paths = {
  images: path.join(ROOT, 'images'),
  imageList: path.join(ROOT, 'server', 'image-list.json'),
  scenarios: path.join(ROOT, 'scenarios'),
  data: dataRoot,
  sessions: path.join(dataRoot, 'sessions'),
  weaknesses: path.join(dataRoot, 'weaknesses.json'),
  metrics: path.join(dataRoot, 'metrics.jsonl'),
  dist: path.join(ROOT, 'dist'),
};
