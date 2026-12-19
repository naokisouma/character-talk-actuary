const MOUTHS = ['', '-half', '-open'];

// 口の開閉コマは顔全体が別生成なので、画像ごと差し替えると髪・服・背景がちらつく。
// 閉じた口の絵を土台にして、口のあたりで絵が変わった画素だけを差し替える。
// 楕円で重ねると、閉じた唇が残ったまま開いた口が下に出る。
const MOUTH_ROI = { x0: 0.32, y0: 0.38, x1: 0.68, y1: 0.62 };
const MOUTH_DIFF = 28;
const MOUTH_DILATE = 3;
const FRAMES = ['normal', 'listening', 'think', 'confused', 'skeptical', 'impatient', 'satisfied', 'surprised'].flatMap((pose) =>
  MOUTHS.map((mouth) => `${pose}${mouth}`),
);

async function loadImage(url) {
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  await img.decode();
  return img;
}

function dilateMask(src, w, h, x0, y0, x1, y1, radius) {
  const out = new Uint8ClampedArray(src.length);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      let m = 0;
      const ya = Math.max(y0, y - radius);
      const yb = Math.min(y1 - 1, y + radius);
      const xa = Math.max(x0, x - radius);
      const xb = Math.min(x1 - 1, x + radius);
      for (let yy = ya; yy <= yb && m < 255; yy++) {
        for (let xx = xa; xx <= xb; xx++) {
          const v = src[yy * w + xx];
          if (v > m) m = v;
        }
      }
      out[y * w + x] = m;
    }
  }
  return out;
}

export function createAvatar(canvas, engine) {
  const images = new Map();
  let pose = 'normal';
  let mouth = 0;
  let smooth = 0;
  let holdUntil = 0;
  let hasImages = false;
  let ctx = null;
  let layer = null;
  let lctx = null;
  let mask = null;
  let mctx = null;
  let ticking = false;

  const frame = (p, m) => images.get(`${p}${MOUTHS[m]}`) || images.get(p) || images.get(`normal${MOUTHS[m]}`) || images.get('normal');

  const paintMouth = (base, talk) => {
    const w = layer.width;
    const h = layer.height;
    const x0 = (w * MOUTH_ROI.x0) | 0;
    const y0 = (h * MOUTH_ROI.y0) | 0;
    const x1 = (w * MOUTH_ROI.x1) | 0;
    const y1 = (h * MOUTH_ROI.y1) | 0;
    lctx.clearRect(0, 0, w, h);
    lctx.drawImage(base, 0, 0);
    const closed = lctx.getImageData(0, 0, w, h).data;
    lctx.clearRect(0, 0, w, h);
    lctx.drawImage(talk, 0, 0);
    const open = lctx.getImageData(0, 0, w, h);
    const raw = new Uint8ClampedArray(w * h);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4;
        const d = Math.abs(closed[i] - open.data[i]) + Math.abs(closed[i + 1] - open.data[i + 1]) + Math.abs(closed[i + 2] - open.data[i + 2]);
        raw[y * w + x] = d >= MOUTH_DIFF ? 255 : 0;
      }
    }
    const grown = dilateMask(raw, w, h, x0, y0, x1, y1, MOUTH_DILATE);
    const maskImage = mctx.createImageData(w, h);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const p = y * w + x;
        const i = p * 4;
        maskImage.data[i] = 255;
        maskImage.data[i + 1] = 255;
        maskImage.data[i + 2] = 255;
        maskImage.data[i + 3] = grown[p];
      }
    }
    mctx.putImageData(maskImage, 0, 0);
    lctx.globalCompositeOperation = 'destination-in';
    lctx.filter = 'blur(2px)';
    lctx.drawImage(mask, 0, 0);
    lctx.filter = 'none';
    lctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(layer, 0, 0);
  };

  const paint = () => {
    if (!ctx) return;
    const base = frame(pose, 0);
    if (!base) return;
    ctx.drawImage(base, 0, 0);
    if (mouth > 0) {
      const talk = frame(pose, mouth);
      if (talk && talk !== base) paintMouth(base, talk);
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

  const setup = (sample) => {
    canvas.width = sample.naturalWidth;
    canvas.height = sample.naturalHeight;
    ctx = canvas.getContext('2d', { willReadFrequently: true });
    layer = document.createElement('canvas');
    layer.width = canvas.width;
    layer.height = canvas.height;
    lctx = layer.getContext('2d', { willReadFrequently: true });
    mask = document.createElement('canvas');
    mask.width = canvas.width;
    mask.height = canvas.height;
    mctx = mask.getContext('2d', { willReadFrequently: true });
  };

  const loadOne = async (base) => {
    try {
      images.set(base, await loadImage(`/images/${base}.webp`));
    } catch (e) {
      console.warn('avatar image failed', base, e);
    }
  };

  const api = {
    get hasImages() {
      return hasImages;
    },
    setPose(p) {
      const name = p || 'normal';
      pose = !hasImages || images.has(name) ? name : 'normal';
      paint();
    },
    get pose() {
      return pose;
    },
    ready: null,
  };

  api.ready = (async () => {
    await loadOne('normal');
    if (!images.get('normal')) await Promise.all(FRAMES.filter((base) => base !== 'normal').map(loadOne));
    const sample = images.get('normal') || images.values().next().value;
    if (!sample) return api;
    setup(sample);
    hasImages = true;
    canvas.closest('.avatar')?.classList.add('has-img');
    paint();
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(tick);
    }
    await Promise.all(FRAMES.filter((base) => !images.has(base)).map(loadOne));
    paint();
    return api;
  })();

  return api;
}
