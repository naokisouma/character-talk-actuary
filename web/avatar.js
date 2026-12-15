const MOUTHS = ['', '-half', '-open'];

// images/ にある画像から「ポーズ × 口」の表を作る。足りない組み合わせは閉じた口、次に normal で埋める。
export async function createAvatar(img, engine) {
  const files = await fetch('/api/images').then((r) => r.json()).catch(() => []);
  const byBase = new Map();
  for (const f of files) {
    const base = f.replace(/\.(png|jpe?g|webp|svg)$/i, '');
    if (!byBase.has(base) || /\.png$/i.test(f)) byBase.set(base, `/images/${f}`);
  }
  const url = (pose, mouth) =>
    byBase.get(`${pose}${MOUTHS[mouth]}`) ||
    byBase.get(pose) ||
    byBase.get(`normal${MOUTHS[mouth]}`) ||
    byBase.get('normal') ||
    null;

  for (const u of byBase.values()) {
    const pre = new Image();
    pre.src = u;
  }

  let pose = 'normal';
  let mouth = 0;
  let shown = '';
  let holdUntil = 0;

  const render = () => {
    const u = url(pose, mouth);
    if (u && u !== shown) {
      img.src = u;
      shown = u;
    }
    img.closest('.avatar')?.setAttribute('data-pose', pose);
  };

  const tick = () => {
    const level = engine ? engine().level() : 0;
    const next = level < 0.015 ? 0 : level < 0.06 ? 1 : 2;
    const now = performance.now();
    if (next !== mouth && now >= holdUntil) {
      mouth = next;
      holdUntil = now + 70;
      render();
    }
    requestAnimationFrame(tick);
  };

  render();
  requestAnimationFrame(tick);

  return {
    hasImages: byBase.size > 0,
    setPose(p) {
      pose = p || 'normal';
      render();
    },
    get pose() {
      return pose;
    },
  };
}
