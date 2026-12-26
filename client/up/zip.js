import { fmtBytes } from '../../src/kind.ts'

// A dropped or picked folder uploads as one <folder>.zip, built here in the
// browser. Each file is deflated when that makes it smaller and stored as-is
// otherwise. Sizes stay under the per-file cap (< 4 GB), so no ZIP64.
const ZIP_JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini)$/i
// Already-compressed formats: deflating them burns time for no gain.
const ZIP_STORE = /\.(zip|gz|tgz|bz2|xz|zst|7z|rar|jpe?g|png|gif|webp|avif|heic|mp4|m4v|mov|mkv|webm|mp3|m4a|aac|ogg|opus|flac|pdf|apk|docx|xlsx|pptx|woff2?)$/i
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

// Read one file once: CRC it and, when worthwhile, deflate it on the way.
async function zipData(file, onBytes) {
  let crc = 0xFFFFFFFF
  const tapped = file.stream().pipeThrough(new TransformStream({
    transform(chunk, ctl) {
      for (let i = 0; i < chunk.length; i++) crc = CRC_TABLE[(crc ^ chunk[i]) & 0xFF] ^ (crc >>> 8)
      onBytes(chunk.length)
      ctl.enqueue(chunk)
    },
  }))
  let data = file, method = 0
  if (typeof CompressionStream === 'function' && file.size > 0 && !ZIP_STORE.test(file.name)) {
    const deflated = await new Response(tapped.pipeThrough(new CompressionStream('deflate-raw'))).blob()
    if (deflated.size < file.size) { data = deflated; method = 8 }
  } else {
    await tapped.pipeTo(new WritableStream())
  }
  return { crc: (crc ^ 0xFFFFFFFF) >>> 0, data, method }
}

function dosDateTime(ms) {
  const d = new Date(ms)
  const year = Math.max(1980, d.getFullYear())
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

// folder: { name, files: [{ path, file }], dirs: ['empty/dir/'] }, paths
// relative to the folder's parent so the zip unpacks into <name>/.
export async function zipFolder(folder, limit, onProgress) {
  const total = folder.files.reduce((n, f) => n + f.file.size, 0)
  const maxZip = Math.min(limit, 0xffffffff - 1024 * 1024)
  if (total > maxZip) throw new Error(`This folder is too large (${fmtBytes(total)}, ${fmtBytes(maxZip)} at most).`)
  if (folder.files.length + folder.dirs.length > 65535) throw new Error('This folder has more than 65,535 files.')
  if (!folder.files.length) throw new Error('This folder is empty.')
  const enc = new TextEncoder()
  // The same folder must give the same zip every time, to the byte and with the
  // same date: that is how an upload that broke off is found again.
  const newest = folder.files.reduce((ms, f) => Math.max(ms, f.file.lastModified), 0)
  const parts = [], central = []
  let offset = 0, done = 0
  const entries = [
    ...folder.dirs.map((path) => ({ path, file: null })),
    ...folder.files,
  ]
  for (const { path, file } of entries) {
    const name = enc.encode(path)
    const { crc, data, method } = file
      ? await zipData(file, (n) => { done += n; onProgress(total ? done / total : 1) })
      : { crc: 0, data: new Blob([]), method: 0 }
    const { time, date } = dosDateTime(file ? file.lastModified : newest)
    const size = file ? file.size : 0
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, 0x0800, true) // UTF-8 names
    local.setUint16(8, method, true)
    local.setUint16(10, time, true)
    local.setUint16(12, date, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, data.size, true)
    local.setUint32(22, size, true)
    local.setUint16(26, name.length, true)
    parts.push(local, name, data)
    const cd = new DataView(new ArrayBuffer(46))
    cd.setUint32(0, 0x02014b50, true)
    cd.setUint16(4, 20, true)
    cd.setUint16(6, 20, true)
    cd.setUint16(8, 0x0800, true)
    cd.setUint16(10, method, true)
    cd.setUint16(12, time, true)
    cd.setUint16(14, date, true)
    cd.setUint32(16, crc, true)
    cd.setUint32(20, data.size, true)
    cd.setUint32(24, size, true)
    cd.setUint16(28, name.length, true)
    cd.setUint32(38, file ? 0 : 0x10, true) // MS-DOS directory attribute
    cd.setUint32(42, offset, true)
    central.push(cd, name)
    offset += 30 + name.length + data.size
  }
  const cdSize = central.reduce((n, p) => n + p.byteLength, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, cdSize, true)
  end.setUint32(16, offset, true)
  return new File([...parts, ...central, end], `${folder.name}.zip`, { type: 'application/zip', lastModified: newest })
}

// Walk a dropped directory entry into zipFolder's shape.
export async function readDirEntry(root) {
  const folder = { name: root.name, files: [], dirs: [] }
  const walk = async (entry, path) => {
    if (entry.isFile) {
      if (ZIP_JUNK.test(entry.name)) return
      folder.files.push({ path, file: await new Promise((res, rej) => entry.file(res, rej)) })
      return
    }
    // readEntries hands back at most ~100 entries per call.
    const reader = entry.createReader()
    const kids = []
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej))
      if (!batch.length) break
      kids.push(...batch)
    }
    if (!kids.length) folder.dirs.push(path + '/')
    for (const k of kids) await walk(k, `${path}/${k.name}`)
  }
  await walk(root, root.name)
  return folder
}

// Files from <input webkitdirectory> carry webkitRelativePath = "<folder>/…".
export function folderFromPicked(files) {
  const list = Array.from(files).filter((f) => !ZIP_JUNK.test(f.name))
  const name = (files[0].webkitRelativePath || '').split('/')[0] || 'folder'
  return { name, files: list.map((f) => ({ path: f.webkitRelativePath || `${name}/${f.name}`, file: f })), dirs: [] }
}

