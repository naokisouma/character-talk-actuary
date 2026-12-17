import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const pub = path.join(root, 'public');
const images = path.join(root, 'images');

const names = (await readdir(images)).filter((f) => /\.(png|jpe?g|webp|svg)$/i.test(f));
await mkdir(path.join(dist, 'images'), { recursive: true });
await Promise.all(names.map((name) => cp(path.join(images, name), path.join(dist, 'images', name))));
await rm(pub, { recursive: true, force: true });
await cp(dist, pub, { recursive: true });
await writeFile(path.join(root, 'server', 'image-list.json'), JSON.stringify(names));
console.log(`public: ${names.length} images`);
