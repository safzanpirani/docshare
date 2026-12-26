// Pictures become WebP (or PNG) before upload: smaller, without the photo's
// location, and they do not count against the daily file limit.
const MAX_IMAGE_BYTES = 15 * 1024 * 1024
// By area, so a long screenshot keeps its width. 4096 × 4096 is the largest
// canvas iPhones draw, 16383 the longest side WebP can hold.
const MAX_PIXELS = 4096 * 4096
const MAX_SIDE = 16383

const isWebp = async (blob) => {
  const h = new Uint8Array(await blob.slice(0, 12).arrayBuffer())
  return h.length === 12 && String.fromCharCode(...h.subarray(0, 4), ...h.subarray(8, 12)) === 'RIFFWEBP'
}

// Safari cannot write WebP. The encoder is loaded only there.
let encoder
async function encodeInScript(imageData, quality) {
  encoder ??= (async () => {
    const [{ default: encode, init }, { default: wasm }] = await Promise.all([
      import('@jsquash/webp/encode.js'), import('url:@jsquash/webp/codec/enc/webp_enc_simd.wasm'),
    ])
    await init(await WebAssembly.compileStreaming(fetch(wasm)))
    return encode
  })()
  const buffer = await (await encoder)(imageData, { quality: Math.round(quality * 100) })
  return new Blob([buffer], { type: 'image/webp' })
}

export async function encodeImage(file, format) {
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('cannot decode image') })
  const from = { width: bitmap.width, height: bitmap.height }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height), Math.sqrt(MAX_PIXELS / (bitmap.width * bitmap.height)))
  const width = Math.max(1, Math.floor(bitmap.width * scale)), height = Math.max(1, Math.floor(bitmap.height * scale))
  const canvas = Object.assign(document.createElement('canvas'), { width, height })
  const ctx = canvas.getContext('2d')
  ctx.drawImage(bitmap, 0, 0, width, height)
  bitmap.close?.()
  const out = format === 'png' ? await toPngBlob(canvas, width, height) : { blob: await toWebpBlob(canvas, ctx, width, height), width, height }
  return { blob: out.blob, reduced: out.width < from.width || out.height < from.height ? `${out.width} × ${out.height}` : undefined }
}

// PNG has no lossy quality control. Reduce dimensions only when necessary,
// always drawing from the original canvas rather than repeatedly resampling.
export async function toPngBlob(canvas, width, height) {
  let output = canvas
  while (true) {
    const blob = await new Promise((res) => output.toBlob(res, 'image/png'))
    if (!blob) throw new Error('could not encode PNG')
    if (blob.size <= MAX_IMAGE_BYTES) return { blob, width, height }
    if (width === 1 && height === 1) throw new Error('PNG too large at minimum dimensions')
    const scale = Math.min(0.8, Math.sqrt(MAX_IMAGE_BYTES / blob.size) * 0.9)
    width = Math.max(1, Math.floor(width * scale))
    height = Math.max(1, Math.floor(height * scale))
    output = Object.assign(document.createElement('canvas'), { width, height })
    output.getContext('2d').drawImage(canvas, 0, 0, width, height)
  }
}

async function toWebpBlob(canvas, ctx, width, height) {
  for (let q = 0.92; ; q -= 0.1) {
    let blob = encoder ? null : await new Promise((res) => canvas.toBlob(res, 'image/webp', q))
    if (!blob || !(await isWebp(blob))) blob = await encodeInScript(ctx.getImageData(0, 0, width, height), q)
    if (blob.size <= MAX_IMAGE_BYTES) return blob
    if (q < 0.45) throw new Error('This picture is too large to convert.')
  }
}

// A still from a video, and what the page needs to know before the file loads.
export async function videoFacts(file) {
  const url = URL.createObjectURL(file)
  const v = Object.assign(document.createElement('video'), { muted: true, playsInline: true, preload: 'auto', src: url })
  const once = (event) => new Promise((done, fail) => {
    v.addEventListener(event, done, { once: true })
    v.addEventListener('error', () => fail(new Error('video')), { once: true })
    setTimeout(() => fail(new Error('slow')), 5000)
  })
  try {
    if (!v.readyState) await once('loadedmetadata')
    if (!v.videoWidth) return {}
    const media = { width: v.videoWidth, height: v.videoHeight, duration: Number.isFinite(v.duration) ? v.duration : undefined }
    v.currentTime = Math.min(1, (media.duration || 0) / 3)
    await once('seeked')
    const scale = Math.min(1, 1280 / Math.max(media.width, media.height))
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(media.width * scale), height: Math.round(media.height * scale) })
    canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height)
    return { media, poster: await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.8)) }
  } catch { return {} } finally { v.src = ''; URL.revokeObjectURL(url) }
}
