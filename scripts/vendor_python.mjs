import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Vercel の関数に Python は入っていない。会議資料の生成だけ、同梱した CPython で動かす。
if (!process.env.VERCEL) {
  console.log('skip vendored python');
  process.exit(0);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dest = path.join(root, 'vendor', 'python');
const bin = path.join(dest, 'bin', 'python3');
if (existsSync(bin)) {
  console.log('vendored python already present');
  process.exit(0);
}

const url =
  'https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.11.18%2B20261215-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz';
const tarPath = path.join(root, 'vendor', 'python.tar.gz');
await mkdir(path.join(root, 'vendor'), { recursive: true });
const response = await fetch(url);
if (!response.ok) throw new Error(`python download ${response.status}`);
await pipeline(response.body, createWriteStream(tarPath));
await rm(dest, { recursive: true, force: true });
await new Promise((resolve, reject) => {
  const child = spawn('tar', ['-xzf', tarPath, '-C', path.join(root, 'vendor')], { stdio: 'inherit' });
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}`))));
});
await rm(tarPath, { force: true });
console.log('vendored python ready');
