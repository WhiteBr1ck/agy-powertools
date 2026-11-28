import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const version = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')).version
const outDir = resolve(process.argv[2] || join(root, 'dist'))
const name = `agy-supplier-models-${version}.zip`

function files(dir, result = []) {
  for (const entry of readdirSync(dir).sort()) {
    if (entry === 'dist' || entry === 'node_modules' || entry === '.git') continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) files(path, result)
    else result.push(path)
  }
  return result
}

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

const locals = []
const central = []
let offset = 0
for (const path of files(root)) {
  const data = readFileSync(path)
  const filename = Buffer.from(`agy-supplier-models/${relative(root, path).replaceAll('\\', '/')}`)
  const crc = crc32(data)
  const header = Buffer.alloc(30)
  const entry = Buffer.alloc(46)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(0x800, 6)
  header.writeUInt16LE(0, 8)
  header.writeUInt16LE(33, 12)
  header.writeUInt32LE(crc, 14)
  header.writeUInt32LE(data.length, 18)
  header.writeUInt32LE(data.length, 22)
  header.writeUInt16LE(filename.length, 26)
  entry.writeUInt32LE(0x02014b50, 0)
  entry.writeUInt16LE(20, 4)
  entry.writeUInt16LE(20, 6)
  entry.writeUInt16LE(0x800, 8)
  entry.writeUInt16LE(0, 10)
  entry.writeUInt16LE(33, 14)
  entry.writeUInt32LE(crc, 16)
  entry.writeUInt32LE(data.length, 20)
  entry.writeUInt32LE(data.length, 24)
  entry.writeUInt16LE(filename.length, 28)
  entry.writeUInt32LE(offset, 42)
  locals.push(header, filename, data)
  central.push(entry, filename)
  offset += header.length + filename.length + data.length
}
const directory = Buffer.concat(central)
const end = Buffer.alloc(22)
end.writeUInt32LE(0x06054b50, 0)
end.writeUInt16LE(central.length / 2, 8)
end.writeUInt16LE(central.length / 2, 10)
end.writeUInt32LE(directory.length, 12)
end.writeUInt32LE(offset, 16)
const zip = Buffer.concat([...locals, directory, end])
mkdirSync(outDir, { recursive: true })
const destination = join(outDir, name)
writeFileSync(destination, zip)
const sha256 = createHash('sha256').update(zip).digest('hex')
writeFileSync(`${destination}.sha256`, `${sha256}  ${name}\n`)
console.log(JSON.stringify({ version, files: central.length / 2, bytes: zip.length, sha256, zip: destination }, null, 2))