const MOUTHS = ['', '-half', '-open'];

// 口の開閉コマは顔全体が別生成なので、画像ごと差し替えると髪・服・背景がちらつく。
// 閉じた口の絵を土台にして、口のあたりだけを楕円で重ねる。
// 唇は画面のおよそ 0.46 の高さにある。楕円が低いと閉じた唇が残り、開いた口と重なる。
const MOUTH = { cy: 0.46, rx: 0.15, ry: 0.085, solid: 0.8 };

async function loadImage(url) {
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  await img.decode();
  return img;
}

function mouthCenterX(closed, open) {
  const w = closed.naturalWidth;
  const h = closed.naturalHeight;
  const scratch = document.createElement('canvas');
  scratch.width = w;
  scratch.height = h;
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(closed, 0, 0);
  const a = ctx.getImageData(0, 0, w, h).data;
  ctx.drawImage(open, 0, 0);
  const b = ctx.getImageData(0, 0, w, h).data;
  const y0 = (h * 0.46) | 0;
  const y1 = (h * 0.62) | 0;
  const x0 = (w * 0.36) | 0;
  const x1 = (w * 0.64) | 0;
  let sx = 0;
  let n = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const i = (y * w + x) * 4;
      const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      if (d >= 160) {
        sx += x;
        n++;
      }
    }
  }
  if (n < 30) return 0.51;
  return Math.min(0.56, Math.max(0.46, sx / n / w));
}

export async function createAvatar(canvas, engine) {
  const files = await fetch('/api/images').then((r) => r.json()).catch(() => []);
  const byBase = new Map();
  for (const f of files) {
    const base = f.replace(/\.(png|jpe?g|webp|svg)$/i, '');
    if (!byBase.has(base) || /\.png$/i.test(f)) byBase.set(base, `/images/${f}`);
  }

  const images = new Map();
  await Promise.all(
    [...byBase.entries()].map(async ([base, url]) => {
      try {
        images.set(base, await loadImage(url));
      } catch (e) {
        console.warn('avatar image failed', url, e);
      }
    }),
  );

  const sample = images.get('normal') || images.values().next().value;
  if (!sample) {
    return { hasImages: false, setPose() {}, get pose() { return 'normal'; } };
  }

  canvas.width = sample.naturalWidth;
  canvas.height = sample.naturalHeight;
  const ctx = canvas.getContext('2d');
  const layer = document.createElement('canvas');
  layer.width = canvas.width;
  layer.height = canvas.height;
  const lctx = layer.getContext('2d');

  const centers = new Map();
  for (const base of images.keys()) {
    if (/-half$|-open$/.test(base)) continue;
    const open = images.get(`${base}-open`);
    if (images.get(base) && open) centers.set(base, mouthCenterX(images.get(base), open));
  }

  let pose = 'normal';
  let mouth = 0;
  let smooth = 0;
  let holdUntil = 0;

  const frame = (p, m) => images.get(`${p}${MOUTHS[m]}`) || images.get(p) || images.get(`normal${MOUTHS[m]}`) || images.get('normal');

  const paintMouth = (talk, cx) => {
    const w = layer.width;
    const h = layer.height;
    lctx.clearRect(0, 0, w, h);
    lctx.globalCompositeOperation = 'source-over';
    lctx.drawImage(talk, 0, 0);
    lctx.globalCompositeOperation = 'destination-in';
    lctx.save();
    lctx.translate(cx * w, MOUTH.cy * h);
    lctx.scale(MOUTH.rx * w, MOUTH.ry * h);
    const g = lctx.createRadialGradient(0, 0, MOUTH.solid, 0, 0, 1);
    g.addColorStop(0, '#000');
    g.addColorStop(1, '#0000');
    lctx.fillStyle = g;
    lctx.fillRect(-1.6, -1.6, 3.2, 3.2);
    lctx.restore();
    lctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(layer, 0, 0);
  };

  const paint = () => {
    const base = frame(pose, 0);
    if (!base) return;
    ctx.drawImage(base, 0, 0);
    if (mouth > 0) {
      const talk = frame(pose, mouth);
      if (talk && talk !== base) paintMouth(talk, centers.get(pose) ?? centers.get('normal') ?? 0.51);
    }
    canvas.closest('.avatar')?.setAttribute('data-pose', pose);
  };

  const tick = () => {
    const level = engine ? engine().level() : 0;
    smooth += (level - smooth) * 0.4;
    const openAt = mouth === 2 ? 0.045 : 0.07;
    const halfAt = mouth > 0 ? 0.012 : 0.02;
    const next = smooth >= openAt ? 2 : smooth >= halfAt ? 1 : 0;
    const now = performance.now();
    if (next !== mouth && now >= holdUntil) {
      mouth = next;
      holdUntil = now + 90;
      paint();
    }
    requestAnimationFrame(tick);
  };

  paint();
  requestAnimationFrame(tick);

  return {
    hasImages: true,
    setPose(p) {
      const name = p || 'normal';
      pose = images.has(name) ? name : 'normal';
      paint();
    },
    get pose() {
      return pose;
    },
  };
}
