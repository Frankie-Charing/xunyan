import { existsSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const output = process.argv[2]
if (!output) throw new Error('Provide the destination for THIRD_PARTY_LICENSES.txt.')
const root = fileURLToPath(new URL('../', import.meta.url))
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
const projectLicense = await readFile(join(root, 'LICENSE'), 'utf8')
const isNotice = /^(?:licen[cs]e|copying|notice|copyright)(?:[._-]|$)/i
const notices = [
  'Xunyan third-party software notices',
  'Electron and Chromium notices are distributed in LICENSE.electron.txt and LICENSES.chromium.html next to the application executable.',
]
for (const [location, locked] of Object.entries(lock.packages)) {
  if (!location.startsWith('node_modules/') || (locked.dev && location !== 'node_modules/vite')) continue
  const directory = join(root, location)
  const metadata = join(directory, 'package.json')
  if (!existsSync(metadata) && locked.optional) continue
  const manifest = JSON.parse(await readFile(metadata, 'utf8'))
  if (manifest.version !== locked.version) throw new Error(`Version mismatch for ${location}. Run npm ci before packaging.`)
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter(file => file.isFile() && isNotice.test(file.name)).map(file => file.name)
  if (manifest.name === 'unpdf') {
    files.push(...(await readdir(join(directory, 'dist', 'licenses'))).filter(name => isNotice.test(name))
      .map(name => 'dist/licenses/' + name))
  }
  const section = [`${manifest.name}@${manifest.version} · ${location}`]
  for (const file of files.sort()) section.push(file, (await readFile(join(directory, file), 'utf8')).trim())
  if (!files.length && manifest.name === 'format' && manifest.version === '0.2.2') {
    const readme = await readFile(join(directory, 'Readme.md'), 'utf8')
    const copyright = readme.match(/^Copyright[^\r\n]+/m)?.[0]
    if (!copyright || !readme.includes('[MIT license]')) throw new Error('Missing upstream MIT notice for format@0.2.2.')
    section.push(projectLicense.replace(/^Copyright[^\r\n]+/m, copyright).trim())
  } else if (!files.length) throw new Error(`Missing upstream license file for ${location}.`)
  notices.push(section.join('\n\n'))
}
await writeFile(output, notices.join('\n\n' + '='.repeat(72) + '\n\n') + '\n', 'utf8')
