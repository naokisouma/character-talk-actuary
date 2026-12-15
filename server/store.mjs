import fs from 'node:fs/promises';
import path from 'node:path';
import { paths } from './config.mjs';

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

const sessionDir = (id) => path.join(paths.sessions, id);

export const store = {
  async saveSession(id, patch) {
    const file = path.join(sessionDir(id), 'session.json');
    const current = await readJson(file, {});
    const next = { ...current, ...patch };
    await writeJson(file, next);
    return next;
  },

  loadSession(id) {
    return readJson(path.join(sessionDir(id), 'session.json'), null);
  },

  loadScenario(id) {
    return readJson(path.join(sessionDir(id), 'scenario.json'), null);
  },

  scenarioPath(id) {
    return path.join(sessionDir(id), 'scenario.json');
  },

  async saveScenario(id, scenario) {
    await writeJson(path.join(sessionDir(id), 'scenario.json'), scenario);
  },

  async saveReview(id, review) {
    await writeJson(path.join(sessionDir(id), 'review.json'), review);
  },

  async appendMetrics(row) {
    await fs.mkdir(paths.data, { recursive: true });
    await fs.appendFile(paths.metrics, JSON.stringify(row) + '\n', 'utf8');
  },

  async history(limit = 30) {
    try {
      const text = await fs.readFile(paths.metrics, 'utf8');
      return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).slice(-limit);
    } catch {
      return [];
    }
  },

  async weaknesses() {
    return readJson(paths.weaknesses, []);
  },

  async addWeaknesses(items, sessionId) {
    const all = await readJson(paths.weaknesses, []);
    const now = new Date().toISOString();
    for (const w of items || []) {
      if (!w?.pattern || !w?.target) continue;
      const same = all.find((x) => x.pattern.toLowerCase() === w.pattern.toLowerCase());
      if (same) {
        same.said = w.said || same.said;
        same.target = w.target;
        same.seen = (same.seen || 1) + 1;
        same.lastSeenAt = now;
      } else {
        all.push({
          id: `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          pattern: w.pattern,
          said: w.said || '',
          target: w.target,
          seen: 1,
          createdAt: now,
          lastSeenAt: now,
          usedIn: [],
          sessionId,
        });
      }
    }
    await writeJson(paths.weaknesses, all);
  },

  // 一度も持ち越していないものを先に、次に最後に使ってから時間が経ったものを選ぶ。
  async pickCarryOver(sessionId, count = 2) {
    const all = await readJson(paths.weaknesses, []);
    if (!all.length) return [];
    const lastUsed = (w) => (w.usedIn?.length ? w.usedIn[w.usedIn.length - 1].at : '');
    const sorted = [...all].sort((a, b) => {
      const ua = a.usedIn?.length || 0;
      const ub = b.usedIn?.length || 0;
      if ((ua === 0) !== (ub === 0)) return ua === 0 ? -1 : 1;
      if (lastUsed(a) !== lastUsed(b)) return lastUsed(a) < lastUsed(b) ? -1 : 1;
      return (b.seen || 1) - (a.seen || 1);
    });
    const picked = sorted.slice(0, count);
    const now = new Date().toISOString();
    for (const w of picked) {
      w.usedIn = [...(w.usedIn || []), { sessionId, at: now }];
    }
    await writeJson(paths.weaknesses, all);
    return picked;
  },
};
