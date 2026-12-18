import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { sql } from './db.mjs';

const json = (value) => JSON.parse(JSON.stringify(value ?? null));

export function scenarioFile(id) {
  return path.join(tmpdir(), 'actuarial-gym', id, 'scenario.json');
}

export const store = {
  async saveSession(owner, id, patch) {
    const current = (await this.loadSession(owner, id)) || {};
    const next = { ...current, ...patch };
    await sql(
      `insert into sessions (owner, id, data) values ($1, $2, $3::jsonb)
       on conflict (owner, id) do update set data = excluded.data`,
      [owner, id, JSON.stringify(next)],
    );
    return next;
  },

  async loadSession(owner, id) {
    const rows = await sql('select data from sessions where owner = $1 and id = $2', [owner, id]);
    return rows[0]?.data ?? null;
  },

  async loadScenario(owner, id) {
    const rows = await sql('select scenario from scenarios where owner = $1 and session_id = $2', [owner, id]);
    return rows[0]?.scenario ?? null;
  },

  async saveScenario(owner, id, scenario) {
    await sql(
      `insert into scenarios (owner, session_id, scenario) values ($1, $2, $3::jsonb)
       on conflict (owner, session_id) do update set scenario = excluded.scenario`,
      [owner, id, JSON.stringify(scenario)],
    );
  },

  async saveReview(owner, id, review) {
    await sql(
      `insert into reviews (owner, session_id, review) values ($1, $2, $3::jsonb)
       on conflict (owner, session_id) do update set review = excluded.review`,
      [owner, id, JSON.stringify(review)],
    );
  },

  async appendMetrics(owner, row) {
    await sql('insert into metrics (owner, row) values ($1, $2::jsonb)', [owner, JSON.stringify(row)]);
  },

  async history(owner, limit = 30) {
    const rows = await sql('select row from metrics where owner = $1 order by id desc limit $2', [owner, limit]);
    return rows.map((r) => r.row).reverse();
  },

  async weaknesses(owner) {
    const rows = await sql(
      `select id, pattern, said, target, seen, created_at, last_seen_at, used_in, session_id
       from weaknesses where owner = $1`,
      [owner],
    );
    return rows.map(weakness);
  },

  async addWeaknesses(owner, items, sessionId) {
    const all = await this.weaknesses(owner);
    const now = new Date().toISOString();
    for (const w of items || []) {
      if (!w?.pattern || !w?.target) continue;
      const same = all.find((x) => x.pattern.toLowerCase() === w.pattern.toLowerCase());
      if (same) {
        same.said = w.said || same.said;
        same.target = w.target;
        same.seen = (same.seen || 1) + 1;
        same.lastSeenAt = now;
        await sql(
          `update weaknesses set said = $3, target = $4, seen = $5, last_seen_at = $6
           where owner = $1 and id = $2`,
          [owner, same.id, same.said, same.target, same.seen, now],
        );
      } else {
        const created = {
          id: `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          pattern: w.pattern,
          said: w.said || '',
          target: w.target,
          seen: 1,
          createdAt: now,
          lastSeenAt: now,
          usedIn: [],
          sessionId,
        };
        all.push(created);
        await sql(
          `insert into weaknesses
             (owner, id, pattern, said, target, seen, created_at, last_seen_at, used_in, session_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
          [owner, created.id, created.pattern, created.said, created.target, 1, now, now, '[]', sessionId],
        );
      }
    }
  },

  async cookieSecret() {
    const rows = await sql(`select value from app_kv where id = 'cookie'`);
    if (rows[0]?.value) return Buffer.from(rows[0].value, 'base64url');
    const value = randomBytes(32).toString('base64url');
    await sql(`insert into app_kv (id, value) values ('cookie', $1) on conflict (id) do nothing`, [value]);
    const again = await sql(`select value from app_kv where id = 'cookie'`);
    return Buffer.from(again[0].value, 'base64url');
  },

  async charge(owner, action, max, chars = 0, charMax = 0) {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const rows = await sql(
      `select count(*)::int as n, coalesce(sum(chars), 0)::int as chars
       from usage_hits
       where owner = $1 and action = $2 and at > $3`,
      [owner, action, since],
    );
    const n = Number(rows[0]?.n ?? 0);
    const used = Number(rows[0]?.chars ?? 0);
    if (n >= max || (charMax > 0 && used + chars > charMax)) return false;
    await sql('insert into usage_hits (owner, action, chars) values ($1, $2, $3)', [owner, action, chars]);
    await sql('delete from usage_hits where at < $1', [new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()]);
    return true;
  },

  async pickCarryOver(owner, sessionId, count = 2) {
    const all = await this.weaknesses(owner);
    if (!all.length) return [];
    const lastUsed = (w) => (w.usedIn?.length ? w.usedIn[w.usedIn.length - 1].at : '');
    const sorted = [...all].sort((a, b) => {
      const ua = a.usedIn?.length || 0;
      const ub = b.usedIn?.length || 0;
      if (ua === 0 !== (ub === 0)) return ua === 0 ? -1 : 1;
      if (lastUsed(a) !== lastUsed(b)) return lastUsed(a) < lastUsed(b) ? -1 : 1;
      return (b.seen || 1) - (a.seen || 1);
    });
    const picked = sorted.slice(0, count);
    const now = new Date().toISOString();
    for (const w of picked) {
      w.usedIn = [...(w.usedIn || []), { sessionId, at: now }];
      await sql('update weaknesses set used_in = $3::jsonb where owner = $1 and id = $2', [
        owner,
        w.id,
        JSON.stringify(w.usedIn),
      ]);
    }
    return picked;
  },
};

function weakness(row) {
  return {
    id: row.id,
    pattern: row.pattern,
    said: row.said,
    target: row.target,
    seen: row.seen,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    usedIn: json(row.used_in) || [],
    sessionId: row.session_id,
  };
}
