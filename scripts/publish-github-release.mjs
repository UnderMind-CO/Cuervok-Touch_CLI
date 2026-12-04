// Publica el build de release/ como GitHub Release en Cuervok/Download-releases
// usando GitHub CLI (`gh`) — sin GH_TOKEN: gh usa su propia sesión
// (`gh auth login` una sola vez, vía browser).
//
// Sube los 3 assets que electron-updater necesita como release assets:
//   Cuervok Setup X.Y.Z.exe
//   Cuervok Setup X.Y.Z.exe.blockmap
//   latest.yml
// El repo en sí no guarda archivos: todo vive en la pestaña Releases.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO = 'Cuervok/Download-releases'
// RELEASE_DIR permite publicar un build hecho con --config.directories.output
// (p.ej. release-014) cuando release/win-unpacked está bloqueado por un proceso.
const releaseDir = process.env.RELEASE_DIR
  ? path.resolve(root, process.env.RELEASE_DIR)
  : path.join(root, 'release')

const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
if (!/^\d+\.\d+\.\d+$/.test(version))
  throw new Error(`Versión de package.json inválida: ${version}`)

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: root, stdio: 'inherit', shell: false })
}

function gh(args) {
  try {
    run('gh', args)
  } catch {
    throw new Error(`gh ${args[0]} falló — revisa la salida de arriba.`)
  }
}

// ── Preflight ──────────────────────────────────────────────────────────
try {
  run('gh', ['--version'])
} catch {
  console.error('GitHub CLI (gh) no está instalado.')
  console.error('Instálalo con:  winget install --id GitHub.cli')
  console.error('Luego autentícate una vez:  gh auth login')
  process.exit(1)
}
try {
  execFileSync('gh', ['auth', 'status'], { cwd: root, stdio: 'pipe' })
} catch {
  console.error('gh no está autenticado. Ejecuta:  gh auth login')
  console.error('(elige GitHub.com → HTTPS → Login with browser)')
  process.exit(1)
}

// ── Assets ─────────────────────────────────────────────────────────────
const exeName = `Cuervok Setup ${version}.exe`
const assets = [
  path.join(releaseDir, exeName),
  path.join(releaseDir, `${exeName}.blockmap`),
  path.join(releaseDir, 'latest.yml'),
]
for (const file of assets) {
  if (!fs.existsSync(file))
    throw new Error(`Falta ${path.relative(root, file)} — ejecuta primero el build (electron-builder).`)
}

// ── Pin de integridad del cliente ──────────────────────────────────────
// El gate de arranque (client-integrity.ts) descarga client-integrity.json
// desde <CUV_SERVER_URL>/releases/cuervok/ — NO desde GitHub Releases. Por eso
// el pin se genera aquí (del app.asar recién empaquetado), se conserva la
// historia de versiones previas y se deja una copia en release/ lista para
// subir al feed web. Sin este paso, TODOS los clientes de la versión nueva
// quedan bloqueados en el arranque (phase=unknown → STARTUP_ABORTED).
//
// El asar REAL del instalador es release/win-unpacked/resources/app.asar.
// NO buscar recursivamente: release/tamper-test-sandbox/ también contiene un
// app.asar (build de pruebas, bytes distintos) y findAsar lo encontraba
// primero → pin inválido → INTEGRITY_FILES_MISMATCH en todos los clientes.
const asarPath = path.join(releaseDir, 'win-unpacked', 'resources', 'app.asar')
if (!fs.existsSync(asarPath)) {
  throw new Error(
    'No se encontró app.asar en release/ — el pin de integridad no puede ' +
    'generarse y los clientes quedarían bloqueados. Ejecuta electron-builder primero.'
  )
}
console.log(`Generando pin de integridad desde ${path.relative(root, asarPath)}...`)
run('node', [
  'scripts/pin-client-integrity.mjs',
  asarPath,
  '--prev', path.join(root, 'client-integrity.json'),
])
const pinPath = path.join(root, 'client-integrity.json')
const releasePinPath = path.join(releaseDir, 'client-integrity.json')
fs.copyFileSync(pinPath, releasePinPath)
assets.push(releasePinPath)

// electron-builder escribe el instalador como "Cuervok Setup X.Y.Z.exe"
// (espacios) pero latest.yml apunta a "Cuervok-Setup-X.Y.Z.exe" (guiones).
// gh además sanea espacios a puntos → el asset nunca coincide con latest.yml
// y el updater descarga un 404. Subir SIEMPRE con el nombre que latest.yml
// declara (path/url), que es lo que electron-updater pide.
function latestYmlAssetNames() {
  try {
    const yml = fs.readFileSync(path.join(releaseDir, 'latest.yml'), 'utf8')
    const m = yml.match(/^path:\s*(\S+)/m)
    const url = yml.match(/url:\s*(\S+\.exe)/m)
    const name = m?.[1] || url?.[1]
    return name ? { exe: name, blockmap: `${name}.blockmap` } : null
  } catch { return null }
}
const declared = latestYmlAssetNames()
const uploadFiles = [...assets]
if (declared && declared.exe !== path.basename(assets[0])) {
  const tmpExe = path.join(releaseDir, declared.exe)
  const tmpBlockmap = path.join(releaseDir, declared.blockmap)
  fs.copyFileSync(assets[0], tmpExe)
  fs.copyFileSync(assets[1], tmpBlockmap)
  uploadFiles[0] = tmpExe
  uploadFiles[1] = tmpBlockmap
  console.log(`Asset renombrado al nombre de latest.yml: ${declared.exe}`)
}

// ── Release ────────────────────────────────────────────────────────────
const tag = `v${version}`
const notes = `Cuervok ${version}`

// ¿Ya existe el release? gh release view falla si no.
let exists = true
try {
  execFileSync('gh', ['release', 'view', tag, '--repo', REPO], { cwd: root, stdio: 'pipe' })
} catch {
  exists = false
}

if (exists) {
  console.log(`Release ${tag} ya existe — subiendo assets (clobber)...`)
  gh(['release', 'upload', tag, '--repo', REPO, '--clobber', ...uploadFiles])
} else {
  console.log(`Creando release ${tag} en ${REPO}...`)
  gh(['release', 'create', tag, '--repo', REPO,
    '--title', `Cuervok ${version}`, '--notes', notes, '--latest', ...uploadFiles])
}

console.log(`\nPublicado: https://github.com/${REPO}/releases/tag/${tag}`)
console.log('electron-updater lo detectará en el próximo chequeo de updates.')
console.log('')
console.log('⚠️  PASO MANUAL OBLIGATORIO — pin de integridad en el feed web:')
console.log('    Sube release/client-integrity.json a')
console.log('    <CUV_SERVER_URL>/releases/cuervok/client-integrity.json')
console.log('    (web-retro: next-app/public/releases/cuervok/client-integrity.json).')
console.log('    Sin este archivo los clientes de la versión nueva NO arrancarán.')
