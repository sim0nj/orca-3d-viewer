/**
 * Builds the plugin exactly the way Orca loads it: a local, CSP-safe, offline `editor/` folder.
 *
 *   1. icon (generated from code, only when missing or stale)
 *   2. TypeScript typecheck (build sources, plugin sources and the Node tests)
 *   3. esbuild bundle with code splitting into a staging folder
 *   4. CSP scan of the staged bundle: no string evaluation (template `${...}` code included),
 *      no external URLs
 *   5. every staged file, plus the icon and notices file, under 10 MiB; the whole plugin under 50 MiB
 *   6. staged `index.html` with relative links only
 *   7. staged `THIRD_PARTY_NOTICES.txt` from the bundled packages
 *   8. `node --test` with `STRICT_THREE_TESTS=1` (the Three.js parser tests must not skip)
 *   9. only then atomically replace `editor/` and `THIRD_PARTY_NOTICES.txt`
 *
 * The previous `editor/` is deleted only after every gate passed, so a failed build never leaves
 * the plugin half-written. `build/.stage-editor` is removed in `finally`.
 *
 * `build/node_modules` must be deleted before `orca plugin validate/check/test`; see the README.
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { generateIcon } from './generate-icon.mjs'

const buildDir = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(buildDir, '..')
const editorDir = join(rootDir, 'editor')
const iconPath = join(rootDir, 'images', 'icon.png')
const NOTICES_PATH = join(rootDir, 'THIRD_PARTY_NOTICES.txt')
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_PLUGIN_BYTES = 50 * 1024 * 1024

// Everything is assembled in a per-process staging folder under an exclusive build lock and
// moved into place once every gate has passed.
const buildLockPath = join(buildDir, '.build.lock')
const stageRoot = join(buildDir, `.stage-editor-${process.pid}`)
const stageEditorDir = join(stageRoot, 'editor')
const stageAssetsDir = join(stageEditorDir, 'assets')
const stageNoticesPath = join(stageRoot, 'THIRD_PARTY_NOTICES.txt')

const started = Date.now()

function log(message) {
  process.stdout.write(`${message}\n`)
}

function run(label, command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status ?? 'unknown'}`)
  }
}

// ---------------------------------------------------------------- 1. icon

async function ensureIcon() {
  const source = join(buildDir, 'generate-icon.mjs')
  const fresh =
    existsSync(iconPath) && (await stat(iconPath)).mtimeMs >= (await stat(source)).mtimeMs
  if (fresh) {
    log('icon: up to date')
    return
  }
  const result = generateIcon(iconPath)
  log(`icon: generated ${relative(rootDir, result.path)} (${result.bytes} bytes)`)
}

// ---------------------------------------------------------------- 2. typecheck

async function typecheck() {
  const tsc = join(buildDir, 'node_modules', 'typescript', 'lib', 'tsc.js')
  if (!existsSync(tsc)) {
    throw new Error('typescript is missing: run `npm install` in build/ first')
  }
  log('typescript: checking build/src and src')
  run('tsc (build)', process.execPath, [tsc, '-p', join(buildDir, 'tsconfig.json'), '--noEmit'])
  log('typescript: checking src and tests')
  run('tsc (root)', process.execPath, [tsc, '-p', join(rootDir, 'tsconfig.json'), '--noEmit'])
}

// ---------------------------------------------------------------- 3. bundle

async function bundle() {
  await rm(stageRoot, { recursive: true, force: true })
  await mkdir(stageAssetsDir, { recursive: true })
  const result = await build({
    absWorkingDir: buildDir,
    entryPoints: [join(buildDir, 'src', 'main.ts')],
    outdir: stageAssetsDir,
    bundle: true,
    format: 'esm',
    splitting: true,
    minify: true,
    target: 'chrome120',
    platform: 'browser',
    legalComments: 'none',
    metafile: true,
    entryNames: '[name]-[hash]',
    chunkNames: 'chunk-[name]-[hash]',
    assetNames: 'asset-[name]-[hash]',
    logLevel: 'warning',
    loader: { '.png': 'dataurl', '.woff2': 'dataurl' }
  })
  log(`esbuild: ${Object.keys(result.metafile.outputs).length} output file(s) in ${relative(rootDir, stageAssetsDir)}`)
  return result.metafile
}

// ---------------------------------------------------------------- 4. CSP scan

const EVAL_PATTERNS = [
  { name: 'eval(', regex: /(?<![\w$.])eval\s*\(/ },
  { name: 'new Function', regex: /\bnew\s+Function\b/ },
  { name: 'Function(', regex: /(?<![\w$.])Function\s*\(/ }
]

function blank(text) {
  return text.replace(/[^\n]/g, ' ')
}

/** Returns the index just past the closing quote, or `source.length` when unterminated. */
function skipQuoted(source, index) {
  const quote = source[index]
  let cursor = index + 1
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === '\\') {
      cursor += 2
      continue
    }
    if (char === quote) {
      return cursor + 1
    }
    cursor += 1
  }
  return source.length
}

/** The index of the `}` closing a `${ ... }` expression that started at `index`. */
function findTemplateExpressionEnd(source, index) {
  let cursor = index
  let depth = 1
  while (cursor < source.length) {
    const two = source.slice(cursor, cursor + 2)
    const char = source[cursor]
    if (two === '//') {
      const end = source.indexOf('\n', cursor)
      cursor = end < 0 ? source.length : end + 1
    } else if (two === '/*') {
      const end = source.indexOf('*/', cursor + 2)
      cursor = end < 0 ? source.length : end + 2
    } else if (char === '"' || char === "'") {
      cursor = skipQuoted(source, cursor)
    } else if (char === '`') {
      cursor = skipTemplateLiteral(source, cursor)
    } else if (char === '{') {
      depth += 1
      cursor += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        return cursor
      }
      cursor += 1
    } else {
      cursor += 1
    }
  }
  return -1
}

/** The index just past the template literal that starts at `index`. */
function skipTemplateLiteral(source, index) {
  let cursor = index + 1
  while (cursor < source.length) {
    const char = source[cursor]
    if (char === '\\') {
      cursor += 2
      continue
    }
    if (char === '`') {
      return cursor + 1
    }
    if (char === '$' && source[cursor + 1] === '{') {
      const end = findTemplateExpressionEnd(source, cursor + 2)
      if (end < 0) {
        return source.length
      }
      cursor = end + 1
      continue
    }
    cursor += 1
  }
  return source.length
}

/**
 * Blanks comments and string/template literal *chunks*, while keeping `${...}` expressions as
 * code. Prose and URLs inside strings cannot trip the eval scan, but a `eval()` hidden in a
 * template interpolation is still found.
 */
function stripNoise(source) {
  let out = ''
  let index = 0
  while (index < source.length) {
    const two = source.slice(index, index + 2)
    const char = source[index]
    if (two === '//' || two === '/*') {
      const end = two === '//' ? source.indexOf('\n', index) : source.indexOf('*/', index + 2) + 2
      const stop = end <= 1 ? source.length : end
      out += blank(source.slice(index, stop))
      index = stop
    } else if (char === '"' || char === "'") {
      const end = skipQuoted(source, index)
      const closed = end <= source.length && source[end - 1] === char
      if (closed) {
        out += char + blank(source.slice(index + 1, end - 1)) + char
      } else {
        out += char + blank(source.slice(index + 1, end))
      }
      index = end
    } else if (char === '`') {
      // Keep the delimiters; blank only the literal chunks between `${...}` expressions.
      out += '`'
      let cursor = index + 1
      let literalStart = cursor
      let closed = false
      while (cursor < source.length) {
        const current = source[cursor]
        if (current === '\\') {
          cursor += 2
          continue
        }
        if (current === '`') {
          out += blank(source.slice(literalStart, cursor))
          out += '`'
          cursor += 1
          closed = true
          break
        }
        if (current === '$' && source[cursor + 1] === '{') {
          out += blank(source.slice(literalStart, cursor))
          const end = findTemplateExpressionEnd(source, cursor + 2)
          if (end < 0) {
            out += '${'
            cursor = source.length
            literalStart = cursor
            closed = true
            break
          }
          out += '${' + stripNoise(source.slice(cursor + 2, end)) + '}'
          cursor = end + 1
          literalStart = cursor
          continue
        }
        cursor += 1
      }
      if (!closed) {
        out += blank(source.slice(literalStart))
      }
      index = cursor
    } else {
      out += char
      index += 1
    }
  }
  return out
}

const EXTERNAL_URL_PATTERNS = [
  /from\s*["']https?:\/\//i,
  /import\s*\(\s*["']https?:\/\//i,
  /url\(\s*["']?https?:\/\//i,
  /fetch\(\s*["']https?:\/\//i,
  /new\s+Worker\(\s*["']https?:\/\//i
]

async function scanOutputs(metafile) {
  const files = Object.keys(metafile.outputs).map((file) => resolve(buildDir, file))
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    if (file.endsWith('.js') || file.endsWith('.mjs')) {
      const stripped = stripNoise(source)
      for (const { name, regex } of EVAL_PATTERNS) {
        const match = regex.exec(stripped)
        if (match) {
          throw new Error(
            `CSP scan: ${relative(rootDir, file)} contains string evaluation (${name}) at offset ${match.index}`
          )
        }
      }
    }
    for (const pattern of EXTERNAL_URL_PATTERNS) {
      if (pattern.test(source)) {
        throw new Error(
          `CSP scan: ${relative(rootDir, file)} references an external URL (${pattern}); everything must stay local`
        )
      }
    }
    if (/\bhttps?:\/\/[^\s"'`)]+/i.test(source) && file.endsWith('.html')) {
      throw new Error(`CSP scan: ${relative(rootDir, file)} references an external URL`)
    }
  }
  log(`csp: ${files.length} staged file(s) clean (no eval, no external URLs)`)
}

// ---------------------------------------------------------------- 5. size checks

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listFiles(full)))
    } else if (entry.isFile()) {
      files.push(full)
    }
  }
  return files
}

async function checkSizes() {
  const files = await listFiles(stageRoot)
  if (!existsSync(stageNoticesPath)) {
    throw new Error('size check: THIRD_PARTY_NOTICES.txt was not staged')
  }
  files.push(iconPath)
  let total = 0
  for (const file of files) {
    const { size } = await stat(file)
    total += size
    if (size > MAX_FILE_BYTES) {
      throw new Error(
        `size check: ${relative(rootDir, file)} is ${(size / 1024 / 1024).toFixed(2)} MiB, over the 10 MiB limit`
      )
    }
  }
  if (total > MAX_PLUGIN_BYTES) {
    throw new Error(
      `size check: the plugin is ${(total / 1024 / 1024).toFixed(2)} MiB, over the 50 MiB limit`
    )
  }
  log(
    `size: ${files.length} file(s), ${(total / 1024 / 1024).toFixed(2)} MiB total, every file under 10 MiB`
  )
}

// ---------------------------------------------------------------- 6. index.html

const HTML_HEAD = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>3D Viewer</title>
`

async function writeIndexHtml(metafile) {
  const outputs = Object.entries(metafile.outputs)
  const entry = outputs.find(([, output]) =>
    (output.entryPoint ?? '').replace(/\\/g, '/').endsWith('src/main.ts')
  )
  if (!entry) {
    throw new Error('index.html: esbuild produced no entry for src/main.ts')
  }
  const [entryFile, entryOutput] = entry
  const jsName = entryFile.split('/').pop()
  const lines = [HTML_HEAD.trimEnd()]
  if (entryOutput.cssBundle) {
    const cssName = entryOutput.cssBundle.split('/').pop()
    lines.push(`<link rel="stylesheet" href="./assets/${cssName}">`)
  }
  const preloads = (entryOutput.imports ?? [])
    .filter((item) => item.kind === 'import-statement' && !item.external)
    .map((item) => item.path.split('/').pop())
  for (const preload of preloads) {
    lines.push(`<link rel="modulepreload" href="./assets/${preload}">`)
  }
  lines.push('</head>', '<body>', '<div id="root"></div>')
  lines.push(`<script type="module" src="./assets/${jsName}"></script>`)
  lines.push('</body>', '</html>', '')
  const html = lines.join('\n')
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) {
    throw new Error('index.html: inline <script> tags are not allowed')
  }
  if (/https?:\/\//i.test(html)) {
    throw new Error('index.html: external URLs are not allowed')
  }
  await writeFile(join(stageEditorDir, 'index.html'), html, 'utf8')
  log(`html: staged editor/index.html (${jsName})`)
}

// ---------------------------------------------------------------- 7. third-party notices

function packageNameFromInput(input) {
  const normalized = input.replace(/\\/g, '/')
  const marker = normalized.lastIndexOf('node_modules/')
  if (marker < 0) {
    return null
  }
  const rest = normalized.slice(marker + 'node_modules/'.length)
  const segments = rest.split('/')
  if (segments[0].startsWith('@')) {
    return segments.length > 1 ? `${segments[0]}/${segments[1]}` : null
  }
  return segments[0]
}

const LICENSE_FILE = /^(?:licen[cs]e|copying|notice)(?:\..*)?$/i

async function thirdPartyNotices(metafile) {
  const names = new Set()
  for (const input of Object.keys(metafile.inputs)) {
    const name = packageNameFromInput(input)
    if (name) {
      names.add(name)
    }
  }
  const sections = []
  for (const name of [...names].sort()) {
    const packageDir = join(buildDir, 'node_modules', ...name.split('/'))
    let pkg = {}
    try {
      pkg = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))
    } catch {
      continue
    }
    const license = typeof pkg.license === 'string' ? pkg.license : 'see the license file'
    let text = ''
    try {
      const entries = await readdir(packageDir)
      const licenseFile = entries.find((entry) => LICENSE_FILE.test(entry))
      if (licenseFile) {
        text = await readFile(join(packageDir, licenseFile), 'utf8')
      }
    } catch {
      text = ''
    }
    sections.push(
      `${name} ${pkg.version ?? ''} — ${license}\n${'='.repeat(60)}\n${text.trim() || `See ${name} for its license text.`}\n`
    )
  }
  const header = [
    '3D Model Viewer bundles the following third-party packages.',
    'They are copied into editor/assets by build/build.mjs; none of them is loaded from the network.',
    ''
  ].join('\n')
  await writeFile(stageNoticesPath, `${header}\n${sections.join('\n')}`, 'utf8')
  log(`notices: staged THIRD_PARTY_NOTICES.txt (${sections.length} package(s))`)
}

// ---------------------------------------------------------------- 8. tests

async function runTests() {
  const testDir = join(buildDir, 'test')
  const files = (await readdir(testDir)).filter((file) => file.endsWith('.test.mjs'))
  if (files.length === 0) {
    throw new Error(
      `tests: no *.test.mjs files were found in ${relative(rootDir, testDir)}; the build gate cannot pass empty`
    )
  }
  // The Three.js parser suite is the only real check that our loaders still read files, so it is
  // required by name rather than merely being picked up when someone happens to leave it around.
  const required = 'loaders.test.mjs'
  if (!existsSync(join(testDir, required))) {
    throw new Error(`tests: ${required} is missing; it must run in the build gate`)
  }
  if (!files.includes(required)) {
    throw new Error(`tests: ${required} was not selected by the test file glob`)
  }
  log(`tests: node --test (${files.length} file(s), STRICT_THREE_TESTS=1)`)
  run('node --test', process.execPath, ['--test', ...files.map((file) => join(testDir, file))], {
    cwd: buildDir,
    env: { ...process.env, STRICT_THREE_TESTS: '1' }
  })
}

// ---------------------------------------------------------------- 9. publish

const previousEditorDir = join(buildDir, '.previous-editor')

/**
 * Puts a half-published plugin back together: if a previous run died between moving `editor/`
 * aside and moving the staged copy in, `editor/` is missing and `.previous-editor/` holds the
 * only good copy. Recovering it *before* any cleanup is what makes an interrupted build safe.
 */
async function recoverInterruptedPublish() {
  if (!existsSync(editorDir) && existsSync(previousEditorDir)) {
    await rename(previousEditorDir, editorDir)
    log(
      `publish: recovered ${relative(rootDir, editorDir)}/ from an interrupted build (${relative(rootDir, previousEditorDir)}/)`
    )
  }
}

async function publish() {
  // Startup recovery ran already, but check again in case a sibling process is mid-publish.
  await recoverInterruptedPublish()
  const hadEditor = existsSync(editorDir)
  // Never delete a backup while `editor/` is absent: that backup may be the plugin.
  if (hadEditor && existsSync(previousEditorDir)) {
    await rm(previousEditorDir, { recursive: true, force: true })
  }
  if (hadEditor) {
    await rename(editorDir, previousEditorDir)
  }
  try {
    await rename(stageEditorDir, editorDir)
    await rename(stageNoticesPath, NOTICES_PATH)
  } catch (error) {
    // Roll back immediately: `editor/` must never stay missing after a failed swap.
    if (hadEditor && existsSync(previousEditorDir)) {
      if (existsSync(editorDir)) {
        await rm(editorDir, { recursive: true, force: true })
      }
      await rename(previousEditorDir, editorDir)
      log('publish: rolled back to the previous editor/ after a failed swap')
    }
    throw error
  }
  // Only now, with the new `editor/` confirmed in place, is the backup expendable.
  if (existsSync(editorDir)) {
    await rm(previousEditorDir, { recursive: true, force: true })
  }
  log(`publish: ${relative(rootDir, editorDir)}/ and ${relative(rootDir, NOTICES_PATH)} replaced`)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && typeof error === 'object' && error.code === 'EPERM')
  }
}

async function acquireBuildLock() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(buildLockPath, 'wx')
      try {
        await handle.writeFile(`${process.pid}\n`, 'utf8')
      } finally {
        await handle.close()
      }
      return async () => {
        await rm(buildLockPath, { force: true })
      }
    } catch (error) {
      if (!error || typeof error !== 'object' || error.code !== 'EEXIST') {
        throw error
      }
      const raw = await readFile(buildLockPath, 'utf8').catch(() => '')
      const ownerPid = Number.parseInt(raw.trim(), 10)
      if (isPidAlive(ownerPid)) {
        throw new Error(`another build is already running (pid ${ownerPid}, lock ${relative(rootDir, buildLockPath)})`)
      }
      await rm(buildLockPath, { force: true })
    }
  }
  throw new Error(`could not acquire build lock (${relative(rootDir, buildLockPath)})`)
}

async function main() {
  const releaseLock = await acquireBuildLock()
  try {
    // A previous run may have died mid-swap; restore `editor/` before touching any backup.
    await recoverInterruptedPublish()
    await ensureIcon()
    await typecheck()
    try {
      const metafile = await bundle()
      await writeIndexHtml(metafile)
      await thirdPartyNotices(metafile)
      await scanOutputs(metafile)
      await checkSizes()
      await runTests()
      await publish()
    } finally {
      await rm(stageRoot, { recursive: true, force: true })
    }
    log(`done in ${((Date.now() - started) / 1000).toFixed(1)}s`)
  } finally {
    await releaseLock()
  }
}

main().catch((error) => {
  process.stderr.write(`build failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
