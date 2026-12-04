import { app, BrowserWindow, shell, BeforeSendResponse } from 'electron'
import path, { join } from 'path'
import fs from 'fs'
import { EventEmitter } from 'events'
import * as Sentry from '@sentry/electron/main'
import { MOBILE_UA_BASE } from '@cuervok/shared'
import { get } from '../constants'
import { logger } from '../logger'
import { getHelperSnippet, getRuntimeHelperSnippet } from '../scripts'
import { verifyPatchedScriptOnLaunch, writeScriptPin } from '../updater/script-integrity'
import { getAppIconPath } from '../icon-path'
import { NetworkCapture } from './network-capture'

interface GameWindowOptions {
  url: string
  index: number
}

const INITIAL_WIDTH = 1280
const INITIAL_HEIGHT = 720

// primus.js is the Primus client library the game bootstraps `window.Primus`
// from. The game loads it at runtime as r() + "/build/primus.js", so after
// the base-URL rewrite in processGame() the request lands on
// http://localhost:3000/build/primus.js. The emulator auth server USED to
// serve it from its data/build/primus.js folder, but its root WebApi
// (RootConfigController, added for config.json language handling) now 404s
// every root path it doesn't own — including /build/primus.js — which makes
// the game die with "[DofEmu-Crash] error loading script" + reload loop.
//
// The emulator's bundled primus.js speaks engine.io (the transport its own
// server implements); the version Ankama serves does NOT (it is a plain
// websocket build) and the auth WebSocket handshake fails with ERR_FAILED.
// So the client bundles that engine.io primus.js (game-base/primus.js,
// copied to GAME_PATH/build/primus.js) and the interceptor redirects the
// emulator URL to the client's own server. The WebSocket connection itself
// still targets localhost:3000.
const LOCAL_SERVER_ORIGIN = 'http://127.0.0.1:8765' // must match LOCAL_SERVER_PORT in application.ts
const PRIMUS_JS_URL = `${LOCAL_SERVER_ORIGIN}/game/build/primus.js`
// Web-retro platform origin for login page (security layer)
// Set CUV_SERVER_URL env var to point to VPS (e.g. https://yourdomain.com)
const WEBRETRO_ORIGIN = process.env.CUV_SERVER_URL || 'http://localhost:3001'

// Emulator (Auth) base URL — remote/beta installs set DOFEMU_BASE (or
// CUV_SERVER_URL) to the public WSS endpoint (e.g. https://play-cuervok.fun)
// so config.json, HAAPI, /api/data and both WebSockets go through Cloudflare
// instead of localhost. Default keeps the local dev layout untouched.
const EMU_BASE = (process.env.DOFEMU_BASE || process.env.CUV_SERVER_URL || 'http://localhost:3000').replace(/\/+$/, '')

// Native-login mode (server-driven): the emulator's config.json flag
// webAuth.requireWebPlatformAuth === false means the deploy has NO web
// platform (beta/self-hosted) — /login/ankama must open the LOCAL native
// form (application.ts /login/ankama route) which authenticates straight
// against the emu HAAPI instead of redirecting to web-retro.  The flag is
// refetched on every login hit (deduped while in flight); any fetch
// failure keeps the last known value and the DEFAULT is web (safe).
let _nativeLoginMode: { enabled: boolean } | null = null
let _nativeLoginInflight: Promise<void> | null = null

function refreshNativeLoginMode(authBase: string): Promise<void> {
  if (_nativeLoginInflight) return _nativeLoginInflight
  _nativeLoginInflight = (async () => {
    try {
      const res = await fetch(`${authBase}/config.json`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(2500)
      })
      if (res.ok) {
        const cfg = await res.json() as { webAuth?: { requireWebPlatformAuth?: boolean } }
        _nativeLoginMode = { enabled: cfg?.webAuth?.requireWebPlatformAuth === false }
      }
    } catch { /* emulador inalcanzable → se conserva el último valor conocido */ }
    finally { _nativeLoginInflight = null }
  })()
  return _nativeLoginInflight
}

// Fallback HTML shown when the web-retro platform is unreachable
// Uses the Electron preload API (window.cuervok) for smart retry.
const SERVICE_UNAVAILABLE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Service Temporarily Unavailable</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:'Segoe UI',system-ui,-apple-system,sans-serif;
    background:#0a0a0f;color:#c8c0d0;display:flex;align-items:center;
    justify-content:center;min-height:100vh;overflow:hidden;position:relative}

  /* Back button — top-left corner */
  .back{position:fixed;top:20px;left:20px;z-index:100;padding:8px 16px;
    background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);
    border-radius:6px;color:#706880;font-size:12px;font-weight:500;
    cursor:pointer;transition:all 0.3s;letter-spacing:0.5px;
    font-family:'Segoe UI',system-ui,-apple-system,sans-serif}
  .back:hover{color:#e8e0f0;border-color:rgba(180,60,60,0.4);
    background:rgba(180,60,60,0.1)}
  .back svg{width:14px;height:14px;vertical-align:middle;margin-right:4px;
    stroke:currentColor;fill:none;stroke-width:2}

  /* Card with animated wave border */
  .card-wrap{position:relative;width:480px;padding:40px 32px;text-align:center;
    border-radius:16px;background:rgba(12,8,18,0.8);
    box-shadow:0 0 80px rgba(180,40,40,0.06)}

  /* Animated border layer */
  .card-wrap::before{content:'';position:absolute;inset:-2px;border-radius:18px;
    background:conic-gradient(from var(--angle,0deg),
      rgba(180,60,60,0.0) 0%,
      rgba(180,60,60,0.4) 10%,
      rgba(220,80,60,0.6) 20%,
      rgba(180,60,60,0.3) 35%,
      rgba(100,30,30,0.0) 50%,
      rgba(180,60,60,0.0) 65%,
      rgba(201,168,76,0.3) 80%,
      rgba(180,60,60,0.4) 90%,
      rgba(180,60,60,0.0) 100%);
    z-index:-1;animation:spinBorder 4s linear infinite;
    filter:blur(1px)}

  /* Inner cutout so only the border glows */
  .card-wrap::after{content:'';position:absolute;inset:0;border-radius:16px;
    background:rgba(12,8,18,0.92);z-index:-1}

  @keyframes spinBorder{to{--angle:360deg}}
  @property --angle{syntax:'<angle>';initial-value:0deg;inherits:false}

  /* Glow pulse behind the card */
  .glow{position:absolute;width:300px;height:300px;border-radius:50%;
    background:radial-gradient(circle,rgba(180,40,40,0.08) 0%,transparent 70%);
    top:50%;left:50%;transform:translate(-50%,-50%);
    animation:glowPulse 3s ease-in-out infinite;z-index:-2}
  @keyframes glowPulse{0%,100%{opacity:0.4;transform:translate(-50%,-50%) scale(1)}
    50%{opacity:0.8;transform:translate(-50%,-50%) scale(1.15)}}

  /* Floating particles canvas */
  #particles{position:fixed;inset:0;z-index:-3;pointer-events:none}

  /* Icon */
  .ico{width:64px;height:64px;margin:0 auto 24px;border-radius:50%;
    background:rgba(180,60,60,0.12);display:flex;align-items:center;
    justify-content:center;border:1.5px solid rgba(180,60,60,0.25);
    animation:iconPulse 2s ease-in-out infinite}
  @keyframes iconPulse{0%,100%{box-shadow:0 0 0 0 rgba(180,60,60,0.1)}
    50%{box-shadow:0 0 20px 4px rgba(180,60,60,0.15)}}
  .ico svg{width:32px;height:32px;stroke:#b34040;fill:none;stroke-width:2}

  h1{font-size:22px;font-weight:700;color:#e8e0f0;margin-bottom:12px}
  p{font-size:14px;line-height:1.6;color:#807890;margin-bottom:8px}

  .st{margin-top:20px;padding:12px 20px;border-radius:8px;
    background:rgba(180,60,60,0.08);border:1px solid rgba(180,60,60,0.15);
    font-size:13px;color:#b34040}
  .spin{display:inline-block;width:14px;height:14px;vertical-align:middle;
    margin-right:8px;border:2px solid rgba(180,60,60,0.15);
    border-top-color:#b34040;border-radius:50%;animation:r 1s linear infinite}
  @keyframes r{to{transform:rotate(360deg)}}
  .ok{color:#4caf50}
</style>
</head>
<body>
<canvas id="particles"></canvas>
<button class="back" onclick="goBackToGame()">
  <svg viewBox="0 0 24 24"><polyline points="15 18 9 12 15 6"/></svg>Back
</button>
<div class="card-wrap">
  <div class="glow"></div>
  <div class="ico">
    <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
  </div>
  <h1>Service Temporarily Unavailable</h1>
  <p>The login service could not be reached. Please make sure the web platform is running.</p>
  <div class="st" id="st"><span class="spin"></span>Checking service in <span id="cd">10</span>s&hellip;</div>
</div>
<script>
var tries=0,max=30,interval=10,wait=interval;
var cd=document.getElementById('cd'),st=document.getElementById('st');
function checkHealth(){
  if(window.cuervok&&window.cuervok.checkServiceHealth){
    window.cuervok.checkServiceHealth('http://localhost:3001').then(function(ok){
      if(ok){
        st.innerHTML='<span class="ok">&#10003; Service is back! Loading&hellip;</span>';
        clearInterval(iv);
        setTimeout(function(){
          if(window.cuervok&&window.cuervok.retryLogin){
            window.cuervok.retryLogin(decodeURIComponent(location.hash.slice(1)));
          } else {
            location.reload();
          }
        },500);
      }
    }).catch(function(){});
  } else {
    fetch('http://localhost:3001',{mode:'no-cors',cache:'no-store'}).then(function(){
      st.innerHTML='<span class="ok">&#10003; Service is back! Loading&hellip;</span>';
      clearInterval(iv); setTimeout(function(){location.reload();},500);
    }).catch(function(){});
  }
}
var iv=setInterval(function(){
  wait--;
  if(wait<=0){
    wait=interval; tries++;
    if(tries>=max){
      clearInterval(iv);
      st.innerHTML='Could not reconnect after '+max+' attempts.<br><button onclick="retryNow()" style="margin-top:10px;padding:8px 20px;background:rgba(180,60,60,0.15);border:1px solid rgba(180,60,60,0.3);border-radius:6px;color:#e8e0f0;cursor:pointer;font-size:13px">Try Again</button>';
      return;
    }
    checkHealth();
  }
  cd.textContent=wait;
},1000);
function retryNow(){
  st.innerHTML='<span class="spin"></span> Checking service&hellip;';
  checkHealth();
}
function goBackToGame(){
  if(window.cuervok&&window.cuervok.retryLogin){
    window.cuervok.retryLogin('back-to-game');
  } else {
    history.back();
  }
}

/* ── Floating particles ────────────────────── */
(function(){
  var c=document.getElementById('particles'),ctx=c.getContext('2d');
  var W,H,particles=[],COUNT=60;
  function resize(){W=c.width=window.innerWidth;H=c.height=window.innerHeight}
  window.addEventListener('resize',resize);resize();
  function Particle(){this.reset(true)}
  Particle.prototype.reset=function(init){
    this.x=Math.random()*W;
    this.y=init?Math.random()*H:H+10;
    this.r=Math.random()*2+0.5;
    this.vx=(Math.random()-0.5)*0.3;
    this.vy=-(Math.random()*0.4+0.1);
    this.alpha=Math.random()*0.4+0.1;
    this.pulse=Math.random()*Math.PI*2;
    this.pulseSpeed=Math.random()*0.02+0.005;
    this.color=Math.random()>0.7?'rgba(201,168,76,':'rgba(180,60,60,';
  };
  Particle.prototype.update=function(){
    this.x+=this.vx+Math.sin(this.pulse)*0.15;
    this.y+=this.vy;
    this.pulse+=this.pulseSpeed;
    if(this.y<-10||this.x<-10||this.x>W+10)this.reset(false);
  };
  Particle.prototype.draw=function(){
    var a=this.alpha*(0.5+0.5*Math.sin(this.pulse));
    ctx.beginPath();ctx.arc(this.x,this.y,this.r,0,Math.PI*2);
    ctx.fillStyle=this.color+a+')';ctx.fill();
  };
  for(var i=0;i<COUNT;i++)particles.push(new Particle());
  function frame(){
    ctx.clearRect(0,0,W,H);
    for(var i=0;i<particles.length;i++){particles[i].update();particles[i].draw();}
    /* draw connections between nearby particles */
    for(var i=0;i<particles.length;i++){
      for(var j=i+1;j<particles.length;j++){
        var dx=particles[i].x-particles[j].x,dy=particles[i].y-particles[j].y;
        var d=dx*dx+dy*dy;
        if(d<15000){
          var a=(1-d/15000)*0.08;
          ctx.beginPath();ctx.moveTo(particles[i].x,particles[i].y);
          ctx.lineTo(particles[j].x,particles[j].y);
          ctx.strokeStyle='rgba(180,60,60,'+a+')';ctx.lineWidth=0.5;ctx.stroke();
        }
      }
    }
    requestAnimationFrame(frame);
  }
  frame();
})();
</script>
</body>
</html>`

export class GameWindow extends EventEmitter {
  private readonly _win: BrowserWindow
  private _shown: Promise<void>
  private _globalMuted = false
  private _soundOnFocus = true
  private _capture: NetworkCapture

  constructor(opts: GameWindowOptions) {
    super()

    this._win = new BrowserWindow({
      // Se crea OCULTA: el updater overlay permanece visible hasta que el
      // contenido del juego está listoready (ready-to-show). Así la ventana
      // del juego nunca se ve "flashar" detrás del updater mientras carga.
      show: false,
      width: INITIAL_WIDTH,
      height: INITIAL_HEIGHT,
      frame: false,
      resizable: true,
      fullscreenable: true,
      title: 'Cuervok',
      icon: getAppIconPath(),
      webPreferences: {
        preload: join(__dirname, '../preload/index.cjs'),
        backgroundThrottling: false,
        partition: 'persist:' + opts.index,
        sandbox: false,
        // NOTE: webSecurity must remain false because the game client
        // (served from 127.0.0.1:8765) makes XHR requests to the DofEmu
        // server on localhost:3000.  The DofEmu server doesn't have CORS
        // headers, and doesn't handle OPTIONS preflight (returns 405).
        // To enable webSecurity, the DofEmu server would need full CORS
        // support (Access-Control-Allow-Origin + OPTIONS handler).
        webSecurity: false,
        allowRunningInsecureContent: true,
        webviewTag: true
      }
    })

    this._win.webContents.setUserAgent(
      `${MOBILE_UA_BASE} DofusTouch Client 3.10.1`
    )

    this._setupRequestInterceptors()
    this._setupEventHandlers()
    this.processGame()

    // Start network capture for protocol reverse-engineering
    this._capture = new NetworkCapture(this._win.webContents)
    this._capture.start()

    // La ventana solo aparece cuando su contenido pinta por primera vez,
    // y Application cierra el updater overlay justo después de `_shown`.
    this._shown = new Promise<void>((resolve) => {
      this._win.once('ready-to-show', () => {
        this._win.show()
        this._win.focus()
        resolve()
      })
    })

    logger.info(`Loading URL: ${opts.url}`)
    // v7 — one-shot purge of the game's IndexedDB data caches from the MAIN
    // process before the first navigation, then load. The in-page boot patch
    // (v6) proved unreliable: it can fail silently in the partition context
    // (no localStorage/IDB yet before navigation), which left poisoned dummy
    // records {MISSING_ID:true} in place forever — the game's data loader
    // treats any stored record as "present" and never re-requests the id,
    // so custom spells (e.g. !addspell of a studio spell) never appeared in
    // the spell book. clearStorageData(['indexdb']) is the same primitive
    // Electron exposes for exactly this and cannot be blocked by page state.
    // Cookies/localStorage are preserved. Sentinel file = runs once per
    // profile; delete it to force another purge.
    void this._purgeDataCachesThenLoad(opts.url, opts.index)
  }

  private async _purgeDataCachesThenLoad(url: string, index: string | number) {
    // Version-driven: the sentinel file stores the Auth's staticDataVersion
    // of the last purge. If the server's data version changed (new custom
    // spell/item saved in the Studio, content update), the cache is wiped so
    // the client re-downloads the fresh tables — never carrying dummies.
    // Auth down → skip (don't block boot; keep last state).
    const sentinel = join(get.GAME_PATH(), `.datacache-purged-${index}`)
    try {
      let serverVersion = ''
      try {
        const res = await fetch(`${EMU_BASE}/api/assetsVersions.json`, {
          signal: AbortSignal.timeout(5000)
        })
        if (res.ok) {
          const j = (await res.json()) as { staticDataVersion?: string }
          serverVersion = String(j?.staticDataVersion ?? '')
        }
      } catch {
        // Auth unreachable — keep previous sentinel state, just boot
      }
      const lastPurgeVersion = fs.existsSync(sentinel)
        ? fs.readFileSync(sentinel, 'utf8').trim()
        : ''
      if (serverVersion && serverVersion !== lastPurgeVersion) {
        await this._win.webContents.session.clearStorageData({ storages: ['indexdb'] })
        fs.writeFileSync(sentinel, serverVersion)
        logger.info(
          `Purged IndexedDB data caches (data version ${serverVersion}, previous ${lastPurgeVersion || '(none)'})`
        )
      }
    } catch (err) {
      logger.warn('IndexedDB data-cache purge failed — loading anyway', err as Error)
    }
    this._win.loadURL(url)
  }

  get id() {
    return this._win.webContents.id
  }

  /**+
   * Resuelve cuando la ventana ya está pintada y visible (ready-to-show).
   * Application lo usa para cerrar el updater overlay depués de este punto,
   * garantizando que el swap updater → juego es limpio (sin flashes).
   */
  get shown(): Promise<void> {
    return this._shown
  }

  focus() {
    this._win.focus()
  }

  isMinimized() {
    return this._win.isMinimized()
  }

  restore() {
    this._win.restore()
  }

  close() {
    this._win.close()
  }

  loadURL(url: string) {
    this._win.loadURL(url)
  }

  setAudioMute(value: boolean) {
    const prev = this._globalMuted
    this._globalMuted = value
    this._win.webContents.setAudioMuted(value)
    this._logToFile(`[win] setAudioMute ${value} (prev globalMuted=${prev}) muted=${this._win.webContents.isAudioMuted()}`)
  }

  setSoundOnFocus(value: boolean) {
    this._soundOnFocus = value
  }

  processAuthCallback(url: string) {
    const escaped = url.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    const js = `
      (function() {
        var iframes = document.querySelectorAll('iframe');
        for (var i = 0; i < iframes.length; i++) {
          try {
            var win = iframes[i].contentWindow;
            if (win && typeof win.$appSchemeLinkCalled === 'function') {
              win.$appSchemeLinkCalled('${escaped}');
              return 'dispatched to iframe ' + i;
            }
          } catch(e) {}
        }
        if (typeof window.$appSchemeLinkCalled === 'function') {
          window.$appSchemeLinkCalled('${escaped}');
          return 'dispatched to window';
        }
        return 'no handler found';
      })()
    `
    this._win.webContents
      .executeJavaScript(js)
      .then((result: string) => logger.info('Auth callback:', result))
      .catch((err: Error) => logger.error('Auth callback inject failed', err))
  }

  processGame() {
    const gamePath = get.GAME_PATH()
    const buildPath = path.join(gamePath, 'build', 'script.js')
    const indexPath = path.join(gamePath, 'index.html')

    // ─── Anti-tamper post-patch: verify script.js against its pin ─────
    // Runs live BEFORE the regenaration loop: if the file is altered
    // between updates (auto-follow, exploits), we restore the baseline
    // and the loop below re-applies the patches over the restored file.
    try {
      const integrity = verifyPatchedScriptOnLaunch()
      if (integrity.tampered && !integrity.restored) {
        logger.error('processGame: script.js tampered and no baseline available — the client starts anyway (degraded)')
      }
      // integrity.restored is logged by script-integrity itself
    } catch (err: any) {
      logger.error('processGame: script integrity verification failed', err)
    }

    // ─── Patch the game's index.html to boot once Config is ready ──
    // The game-base index.html (copied by the updater) only DEFINES
    // window.initDofus but never calls it — so the game never loads and
    // the iframe stays black.  We inject an auto-boot script that waits
    // for window.Config (fetched from the emulator, with a fallback
    // timeout) and then calls window.initDofus() to start the real game.
    if (fs.existsSync(indexPath)) {
      let indexHtml = fs.readFileSync(indexPath, 'utf-8')
      // Always remove any previous config guard (v1/v2/v3) so it can't
      // clobber the current boot script's initDofus wrapper.
      indexHtml = indexHtml.replace(/<script>\$_configGuarded[^]*?<\/script>\s*/g, '')
      indexHtml = indexHtml.replace(/<script>\$_configBoot_v\d[^]*?<\/script>\s*/g, '')
      indexHtml = indexHtml.replace(/<script>\$_dummyPurge_v\d[^]*?<\/script>\s*/g, '')
      // Cache-bust de fixes.js en cada arranque: el servidor local no envía
      // cabeceras de caché, así que Chromium no debería cachear, pero un
      // fixes.js pegado en heurística haría que hotfixes/sondas nunca lleguen
      // al juego. Timestamp fresco por índice.html patcheado.
      if (/fixesScript\.src\s*=\s*"fixes\.js(\?[^"]*)?"\s*;/.test(indexHtml)) {
        const bustTs = Date.now()
        indexHtml = indexHtml.replace(
          /fixesScript\.src\s*=\s*"fixes\.js(\?[^"]*)?"\s*;/,
          `fixesScript.src = "fixes.js?v=${bustTs}";`
        )
        logger.info(`Patched: fixes.js cached-busted (v=${bustTs})`)
      // Cache-bust par de script.js: los parches de paginación/repintado se
      // regeneran aún con hotfixes; sin timestamp la pestaña del juego puede
      // seguir cargando el script.js VIEJO de la caché de Chromium incluso
      // tras reiniciar la app y el fix del crash nunca llega al runtime.
      if (/scriptScript\.src\s*=\s*"build\/(?:script\.js|script\.js\?\d+)"\s*;/.test(indexHtml)) {
        const bustTsjs = Date.now()
        indexHtml = indexHtml.replace(
          /scriptScript\.src\s*=\s*"build\/(?:script\.js|script\.js\?\d+)"\s*;/,
          `scriptScript.src = "build/script.js?v=${bustTsjs}";`
        )
        logger.info(`Patched: script.js cache-busted (v=${bustTsjs})`)
      }
      try { fs.writeFileSync(indexPath, indexHtml) } catch (err) { /* best-effort */ }
      }

      if (!indexHtml.includes('$_configBoot_v8')) {
        // v7: requests config.json with the language SAVED by the game's login
        // language selector instead of the hardcoded "es", so the session
        // boots in the language the user picked. Content localization rides on
        // /data/map?lang=X and the client's per-language static-data caches
        // (esDataCache/frDataCache/...).
        //
        // _savedLang reads the game's REAL prefs store: the client keeps ALL
        // preferences inside ONE localStorage blob "dofus.1" (a JSON object
        // whose keys look like "all#lang" / "<account>#lang") — there are NO
        // per-key localStorage entries ending in #lang, so scanning
        // localStorage keys (v5) always fell back to 'es' and every session
        // booted in Spanish regardless of the selected language.
        // Keeps the v4 retry behavior (every 2s, up to 15 tries) so launching
        // the client slightly before the emulator auth server doesn't dead-end
        // the session on the fallback config. The fallback dataUrl points at the
        // emulator (/api) — NOT at 127.0.0.1:8765/data, which has no route and
        // makes staticContent fail with 404 ("No es/en dictionary").
        // Remote installs: the emu's config.json rewrites assetsUrl/uiUrl to
        // the WEB edition paths (play-cuervok.fun/<prefix>/assets) — the
        // desktop client must keep its LOCAL asset proxy (CDN + custom
        // mirror) instead, same values as data/config.json defaults.
        const desktopAssetOverride = EMU_BASE !== 'http://localhost:3000'
          ? `c.assetsUrl='${LOCAL_SERVER_ORIGIN}/assets';c.uiUrl='${LOCAL_SERVER_ORIGIN}/assets-ui';`
          : ''
        const boot = `
<script>$_configBoot_v8=true;
(function(){var _bootStarted=false;function _boot(){if(_bootStarted)return;_bootStarted=true;if(window.initDofus)window.initDofus()}
// v8: multi-tab storage isolation. Every game iframe carries ?id=<tabId>;
// all tabs share one origin (and thus one localStorage/sessionStorage), so
// the game's HAAPI credentials (HAAPI_KEY/HAAPI_ACCOUNTID), the data-loader
// manifest keys (loader._id+"_manifest"/"_last_update_files") and prefs
// ("dofus.1") collided between tabs — the 2nd tab auto-logged with the 1st
// tab's account and stalled in cache verification. Scope every Storage key
// per tab by prefixing it. Storage.prototype is per-realm, so this patch
// only affects THIS iframe.
try{var _sm=location.search.match(/[?&]id=([^&]+)/),_tid=_sm?decodeURIComponent(_sm[1]):'';
if(_tid){var _pre=_tid+'\u0001';
var _SP=window.Storage&&window.Storage.prototype;
if(_SP&&!_SP.__cuervokTabScoped){
Object.defineProperty(_SP,'__cuervokTabScoped',{value:1,configurable:true});
var _g=_SP.getItem,_s=_SP.setItem,_r=_SP.removeItem,_k=_SP.key;
var _own=function(i){var c=0;for(var j=0;;j++){var k=_k.call(this,j);if(k===null)return null;if(k.lastIndexOf(_pre,0)===0){if(c===i)return k.substring(_pre.length);c++}}};
_SP.getItem=function(k){return _g.call(this,_pre+String(k))};
_SP.setItem=function(k,v){return _s.call(this,_pre+String(k),String(v))};
_SP.removeItem=function(k){return _r.call(this,_pre+String(k))};
_SP.key=function(i){return _own.call(this,i)};
_SP.clear=function(){var ks=[];for(var j=0;;j++){var k=_k.call(this,j);if(k===null)break;if(k.lastIndexOf(_pre,0)===0)ks.push(k)}for(var m=0;m<ks.length;m++)_r.call(this,ks[m])};
var _ld=Object.getOwnPropertyDescriptor(_SP,'length');
if(_ld&&_ld.get)Object.defineProperty(_SP,'length',{configurable:true,get:function(){var n=0;for(var j=0;;j++){var k=_k.call(this,j);if(k===null)break;if(k.lastIndexOf(_pre,0)===0)n++}return n}})}}}catch(e){}
// v7: r() in script.js resolves the socket/config base as
// window.appInfo.server || "http://localhost:3000". Remote installs must
// point it at the emulator or the login socket dials localhost:3000.
try{window.appInfo=window.appInfo||{};window.appInfo.server='${EMU_BASE}'}catch(e){}
function _tryBoot(){if(window.Config)_boot()}
function _savedLang(){var def='es';try{var raw=window.localStorage&&window.localStorage.getItem('dofus.1');if(!raw)return def;var prefs=JSON.parse(raw);if(prefs&&prefs.prefs)prefs=prefs.prefs;var all=null,last=null;for(var k in prefs){if(/#lang$/.test(k)){var v=prefs[k];if(typeof v==='string'&&/^[a-z]{2}$/.test(v)){if(k==='all#lang'||k.indexOf('#all#lang')>=0)all=v;last=v}}}return all||last||def}catch(e){return def}}
function _useFallback(){if(!window.Config){window.Config={language:_savedLang(),assetsUrl:'http://127.0.0.1:8765/assets/',dataUrl:'${EMU_BASE}/api'}}clearInterval(_p);_boot()}
if(window.Config){_boot();return}
var _p=setInterval(_tryBoot,50),_tries=0
function _fetchConfig(){fetch('${EMU_BASE}/config.json?lang='+_savedLang(),{signal:AbortSignal.timeout(1e4)}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}).then(function(c){if(c){${desktopAssetOverride}window.Config=c;if(c.server){try{window.appInfo=window.appInfo||{};window.appInfo.server=c.server}catch(e){}}clearInterval(_p);_boot()}}).catch(function(e){_tries++;if(_tries<15)setTimeout(_fetchConfig,2e3);else{console.warn('Config fetch failed, using fallback config:',e&&e.message);_useFallback()}})}
_fetchConfig()})();
</script>`
        if (indexHtml.includes('</body>')) {
          indexHtml = indexHtml.replace('</body>', boot + '</body>')
        } else if (indexHtml.includes('</html>')) {
          indexHtml = indexHtml.replace('</html>', boot + '</html>')
        } else {
          indexHtml += boot
        }
        fs.writeFileSync(indexPath, indexHtml)
        logger.info('Patched game index.html: auto-boot initDofus with saved language + per-tab storage scope (v8)')
      }

    }

    // ─── Ensure the bundled primus.js is in the game build folder ──
    // The game loads it at runtime from r() + "/build/primus.js"; the request
    // interceptor redirects that URL to {LOCAL_SERVER_ORIGIN}/game/build/primus.js,
    // served from GAME_PATH/build/primus.js. Copy our bundled copy there on
    // every launch if missing (covers existing installs without a re-download
    // and survives game updates that wipe the build folder).
    const primusDest = path.join(gamePath, 'build', 'primus.js')
    if (!fs.existsSync(primusDest)) {
      const primusCandidates = [
        join(__dirname, '../game-base/primus.js'),
        join(__dirname, '../../packages/main/game-base/primus.js'),
        join(__dirname, 'game-base/primus.js')
      ]
      for (const cand of primusCandidates) {
        try {
          if (fs.existsSync(cand)) {
            fs.mkdirSync(path.dirname(primusDest), { recursive: true })
            fs.copyFileSync(cand, primusDest)
            logger.info('Primus.js restored to game build folder')
            break
          }
        } catch (err) {
          logger.warn('Failed to copy bundled primus.js', err)
        }
      }
    }

    // ─── Always copy fixes.js / fixes.css from game-base to game dir ──
    // The updater only copies these on a fresh download. When the game is
    // "frozen" the updater skips _copyBaseFiles(), so hotfixes in
    // packages/main/game-base/fixes.js would never reach the player.
    // Copy them every launch so edits to game-base/ take effect immediately.
    const fixFiles = ['fixes.js', 'fixes.css']
    for (const fixFile of fixFiles) {
      const fixCandidates = [
        join(__dirname, '../game-base/' + fixFile),
        join(__dirname, '../../packages/main/game-base/' + fixFile),
        join(__dirname, 'game-base/' + fixFile)
      ]
      for (const cand of fixCandidates) {
        try {
          if (fs.existsSync(cand)) {
            fs.copyFileSync(cand, path.join(gamePath, fixFile))
            logger.info('Copied ' + fixFile + ' to game dir (processGame)')
            break
          }
        } catch (err) { /* skip */ }
      }
    }

    if (!fs.existsSync(buildPath)) return

    let build = fs.readFileSync(buildPath, 'utf-8')
    let changed = false

    const patches: Array<{ name: string; re: RegExp; template: (m: RegExpExecArray) => string }> = [
      {
        name: '$_haapiModule',
        re: /(\w)\.getHaapiKeyManager\s*=\s*function\s*\(\)/,
        template: (m) => `window.$_haapiModule=${m[1]},${m[0]}`
      },
      {
        name: '$_authManager',
        re: /(\w)\.requestWebAuthToken\s*=\s*function/,
        template: (m) => `window.$_authManager=${m[1]},${m[0]}`
      },
      {
        name: '$_haapiAccount',
        re: /(\w)\.account\s*=\s*new\s+(\w)\((\w),\s*(\w)\)/,
        template: (m) => `${m[0]},window.$_haapiAccount=${m[1]}.account`
      },
      {
        // Expose the GuildWindow class (module 1275) so fixes.js can hook
        // _setupDom and inject the custom "Donation/Boosts" tab.
        // Anchor: the unique `_buildGuildGeneralInfoArea` method definition.
        name: '$_guildBoostWindowClass',
        re: /(e\.exports=(\w)),\2\.prototype\._buildGuildGeneralInfoArea=function/,
        template: (m) => `window.$_guildBoostWindowClass=${m[2]},${m[0]}`
      },
      {
        // Expose the client's i18n module (module 17: getText/hasText/processText)
        // so custom UI (guild boosts tab) can use the OFFICIAL dictionaries:
        // every label then follows the language the client downloaded
        // (es/en/fr/...), exactly like the native tabs.  Exposing the whole
        // exports object keeps getText AND hasText resolvable at call time.
        // Anchor: the unique `t.hasText=function` assignment of module 17
        // (getText is already assigned at that point).
        name: '$_i18nModule',
        re: /t\.hasText=function/,
        template: (m) => `window.$_i18nModule=t,${m[0]}`
      },
      {
        // Expose the BASE Window class (the official chrome every game window
        // extends: border, header, title, help/close buttons, drag, sounds).
        // fixes.js subclasses it to build the custom CuervoDex window under a
        // NEW window id — no official window is modified.
        // Anchor: unique `e.exports=n,n.prototype.defaultOpenAction` of the
        // base Window module (verified single occurrence in script.js).
        name: '$_baseWindowClass',
        re: /e\.exports=n,n\.prototype\.defaultOpenAction=function\(\)\{\}/,
        template: (m) => `window.$_baseWindowClass=n,${m[0]}`
      },
      {
        // Expose the quest step reward calculators module (calculateStepXpRatio
        // / calculateStepKamasRatio / calculateAchievementXp) so fixes.js can
        // honour xpFixed/kamasFixed absolute rewards written by the quest-editor
        // (official steps only carry ratios; fixed values are a Cuervo custom).
        // Anchor: unique `t.calculateStepKamasRatio=function` of the module —
        // `t` is the module exports object, fully populated a few statements
        // later, so exposing the reference early is enough.
        name: '$_questRewardsModule',
        re: /t\.calculateStepKamasRatio=function/,
        template: (m) => `window.$_questRewardsModule=t,${m[0]}`
      },
      {
        // Expose the EmblemLogo canvas class (module 450) so fixes.js can
        // render a guild emblem to a canvas — used to texture the tax
        // collector's GuildUp_1 symbol (official emblem-on-standard look).
        // Anchor: unique `e.exports=n,n.prototype._generateEmblem` of the
        // EmblemLogo module (verified single occurrence in script.js).
        name: '$_emblemLogoClass',
        re: /e\.exports=n,n\.prototype\._generateEmblem=function/,
        template: (m) => `window.$_emblemLogoClass=n,${m[0]}`
      },
      {
        // CRASH GUARD — StatBuff.remove: `Cannot read properties of null
        // (reading 'active')`.  The buff's EffectInstance.effect (template row
        // from the Effects table) is resolved ASYNC after the buff is built;
        // if the lookup fails (unknown effectId, cache miss, server hiccup)
        // it stays null and the next turn start calls remove() on it.  Guard
        // the dereference so one bad effect can never kill the fight: with a
        // null template the buff just doesn't adjust stats on removal.
        // Anchor: the exact minified StatBuff.remove body (unique:
        // `!this._removed&&!this.effect.effect.active`).
        name: '$_buffTemplateGuard',
        re: /n\.prototype\.remove=function\(\)\{if\(!this\._removed&&!this\.effect\.effect\.active\)\{var e=this\.getDelta\(\);this\.decrementStats\(e\)\}o\.prototype\.remove\.call\(this\)\}/,
        template: () =>
          'n.prototype.remove=function(){if(!this._removed&&!this.effect.effect||!this._removed&&this.effect.effect&&!this.effect.effect.active){var e=this.effect.effect?this.getDelta():0;' +
          'if(e)this.decrementStats(e)}o.prototype.remove.call(this)};$_buffTemplateGuard=true',
      },
      {
        // CUERVODEX DISPLAY-ONLY GUARD — StatBuff.incrementStats.  Los stats
        // de Prestigio/CuervoDex llegan al cliente YA INTEGRADOS en las
        // stats del fighter (FightManager los funde server-side en PvM);
        // el servidor además emite buffs visuales con el hechizo centinela
        // 200001 para pintar el icono + tooltip por stat.  Sin este guard,
        // StatBuff.apply incrementaría esas stats OTRA VEZ en el modelo del
        // cliente (doble conteo visible).  Se detecta por el effectCaller
        // del buff ("...spellId:200001...") — presente aunque la spell no
        // resuelva — y se salta TODA la mutación (apply/remove/unstack pasan
        // por incrementStats/decrementStats).  Los buffs oficiales no se
        // tocan: su effectCaller nunca lleva spellId:200001.
        name: '$_cuervoDexBuffGuard_v1',
        re: /n\.prototype\.incrementStats=function\(e\)\{if\(e\)\{var t=s\(\),i=t\.gui/,
        template: () =>
          'n.prototype.incrementStats=function(e){if(e){' +
          'if((this._effectCaller&&this._effectCaller.indexOf("spellId:200001")>-1)||' +
          '(this.castingSpell&&this.castingSpell.spell&&this.castingSpell.spell.id===200001))return;' +
          'var t=s(),i=t.gui'
      },
      {
        // Same guard for unstack() (the dispel path dereferences the same
        // template — without the guard, dispelling an unresolved buff would
        // crash the same way).
        name: '$_buffUnstackGuard',
        re: /n\.prototype\.unstack=function\(e\)\{if\(!this\._removed\)\{var t=this\.getDelta\(\);this\.decrementStats\(t\)\}o\.prototype\.unstack\.call\(this,e\)\}/,
        template: () =>
          'n.prototype.unstack=function(e){if(!this._removed){var t=this.effect.effect?this.getDelta():0;' +
          'if(t)this.decrementStats(t)}o.prototype.unstack.call(this,e)};$_buffUnstackGuard=true',
      },
      {
        // TIMELINE ORDER FIX — the official widget only INSERTS new pictos
        // (`if(!this.fighterList.getChild(e))`) relative to whatever was
        // already mounted, so during a fight the invocation pictos keep the
        // order they had at placement and end up scattered instead of
        // matching the server's turn order.  This patch adds a pre-pass:
        // when a fighter's timeline position (index in the turn list) differs
        // from its picto position, the picto is re-inserted at the exact slot
        // via insertChildBefore (public WUI API used by the widget itself).
        // Anchor: the unique start of the refresh loop in refreshTimeline.
        name: '$_timelineOrderFix',
        re: /this\.buffList\.hide\(\)\);var h=r\.length,f=0;for\(i=0;i<h;i\+\+\)/,
        template: () =>
          'window.$_timelineOrderFix=!0,this.buffList.hide());' +
          'if(!n){for(var _tl=0;_tl<r.length;_tl++){var _fid=r[_tl],_pc=this.fighterList.getChild(_fid);' +
          'if(_pc&&this.fighterList._childrenList[_tl]!==_pc){' +
          'this.fighterList.insertChildBefore(_pc,_tl+1<r.length?this.fighterList.getChild(r[_tl+1]):null)}}}' +
          'var h=r.length,f=0;for(i=0;i<h;i++)',
      },
      {
        // NOTCH GUARD — `Cannot read properties of null (reading
        // 'classList')` en displayNotch ← _resizeUi ← _initAutoResize.  `rt`
        // es un wrapper creado sobre document.dofusBody EN la carga del
        // módulo de interfaz; si el boot de la UI móvil aún no montó el
        // <div class="dofusBody">, `rt.rootElement` es null y el primer
        // _resizeUi (que corre antes del resto del init) reventa.  El
        // behaviour es 100% cosmético (clase removeNotch del notch iOS), así
        // que el guard simplemente salta el toggle si el DOM no existe.
        // Anchor: el cuerpo minificado único del displayNotch.
        name: '$_notchGuard',
        re: /\{(\w{1,2})\.toggleClassName\("removeNotch"/,
        template: (m) => `{${m[1]}&&${m[1]}.rootElement&&${m[1]}.toggleClassName("removeNotch"`,
      },
      {
        // TAX COLLECTOR LOOK — getCreatureBones() hardcodes bonesId 1813 for
        // GameRolePlayTaxCollectorInformations/GameFightTaxCollectorInformations.
        // En este asset pack el perceptor oficial se renderiza como criatura
        // look 714 (modo creaturas).  Un solo sitio devuelve 1813 para ese
        // par de tipos — verificado: 1 ocurrencia en el bundle.
        name: '$_taxCollectorLook714',
        re: /case"GameRolePlayTaxCollectorInformations":case"GameFightTaxCollectorInformations":return 1813/,
        template: (m) => m[0].replace('1813', '714'),
      },
      {
        // TAX COLLECTOR ROLEPLAY LOOK — setCreatureLook() fuerza la rama de
        // criatura (getCreatureBones → fallback, scales [90], sin colores)
        // para GameRolePlayTaxCollectorInformations porque la incluye en la
        // flag `a` del cálculo de `c`.  El oficial usa el look real del
        // servidor (bones 714 del NPC Perceptor + guildIdentity con emblema
        // y colores del gremio).  a=false lo saca de esa rama → en modo
        // rolplay usa realLook; el fight (GameFightTaxCollectorInformations)
        // no se toca.
        name: '$_taxCollectorRealLook',
        re: /(a)="GameRolePlayTaxCollectorInformations"===this\.data\.type(,c=this\.data\.humanoidInfo\|\|)(\w)\|\|(\w)/,
        template: (m) => `${m[1]}=!1${m[2]}${m[3]}||${m[4]}`,
      },
      {
        // QUIET GUARD — TemporaryAnimationManager.assignSymbol. El engine del
        // juego usa un TemporaryAnimationManager como fallback cuando el
        // template de bone/skin de un look llega vacio ("boneTemplate
        // isEmpty"); cualquier consulta de simbolo sobre ese manager emite
        // el console.warn "Attempt to call abstract method
        // TemporaryAnimationManager.assignSymbol" y devuelve el callback
        // (comportamiento BENIGNO del engine). Cuando el mismo look es
        // consultado repetidamente el warning satura el log del renderer sin
        // aportar informacion nueva. Este patch conserva el aviso SOLO en su
        // primera aparicion (throttle global por sesion) y deja intacto el
        // retorno del callback, asi ni el render ni la funcionalidad cambian.
        // Anchor: el cuerpo minificado exacto del assignSymbol abstracto.
        // IMPORTANTE: la variable SIEMPRE via window.$_animSymbolWarnGuard —
        // una referencia implicita sin prefijo lanza ReferenceError dentro del
        // módulo minificado (crash real: "$_animSymbolWarnGuard is not
        // defined" al setDisposition/addEmptyActor).
        name: '$_animSymbolWarnGuard',
        re: /(\w+)\.prototype\.assignSymbol=function\((\w),(\w),(\w)\)\{return console\.warn\("Attempt to call abstract method TemporaryAnimationManager\.assignSymbol",\2\),\4&&\4\(\)\}/,
        template: (m) =>
          m[1] + '.prototype.assignSymbol=function(' + m[2] + ',' + m[3] + ',' + m[4] + '){' +
          'window.$_animSymbolWarnGuard||(window.$_animSymbolWarnGuard=console.warn("Attempt to call abstract method TemporaryAnimationManager.assignSymbol",{symbol:' + m[2] + '})),' +
          m[4] + '&&' + m[4] + '()}',
      }
    ]

    // ─── PANEL DE OFICIOS ($_jobsPaging_v2) ──────────────────────
    // El Touch oficial tiene 3 casillas de oficio + 3 de especialidad y las
    // asigna POSICIONALMENTE; TouchEmu otorga TODOS los oficios, así que el
    // overflow crashea la ventana ("Cannot set properties of undefined
    // (setting 'jobId')") y las casillas salen vacías. Ver ver:
    // scripts/patch-jobs-panel.py (mismo parche, aplicable hoy sin build).
    //   1) $_jobsPaging_v2: _updateJobButtons no crashea, separa mains/specs
    //      y reparte por páginas (con FLEX-WRAP de $_jobsPanelWide_v1 los
    //      todos los oficios caben en una página; la paginación queda como
    //      red de seguridad). Además oculta las casillas sobrantes.
    //      v2 corrige el fill de v1: iteraba por el nº de OFICIOS y indexaba
    //      el array de BOTONES (b[k] undefined → "Cannot set '_pageGroup'"
    //      y la ventana muerta), ahora itera por el nº de BOTONES y
    //      guarda eliminadamente el acceso.
    //   2) $_jobsTapNav_v1: RUEDA sobre el bloque de casillas cambia de
    //      página; TAP en la casilla ya seleccionada o vacía también.
    //   3) $_jobsSlotsBump_v1: crea 28+9 casillas en _createDom (harán falta
    //      para los 26 oficios + 8 especialidades del otorgamiento).
    {
      const NEW_UPD =
        '_updateJobButtons=function(e){var t=this;t._jobsPatchMark="$_jobsPaging_v2";' +
        'for(var n=0;n<t.jobButtons.length;n++)r(t.jobButtons[n],null);' +
        'if(!e||!e.length)return;t._jobOrder=e;t._mainJobs=[];t._specJobs=[];' +
        'for(n=0;n<e.length;n++){var a=t.jobMap[e[n]];if(!a)continue;' +
        '(a.info&&a.info.specializationOfId?t._specJobs:t._mainJobs).push(e[n])}' +
        'var i=t.jobSelectButtons.length,o=t.jobSelectSpecialButtons.length;' +
        't._mainPages=Math.max(1,Math.ceil(t._mainJobs.length/i));' +
        't._specPages=Math.max(1,Math.ceil(t._specJobs.length/o));' +
        't._mainPage=((t._mainPage||0)%t._mainPages+t._mainPages)%t._mainPages;' +
        't._specPage=((t._specPage||0)%t._specPages+t._specPages)%t._specPages;' +
        'var c=function(b,l,p,g){var n=b.length,s=p*n;for(var k=0;k<n;k++){' +
        'var id=(s+k<l.length)?l[s+k]:null,ob=id!=null?t.jobMap[id]:null;' +
        'if(g&&b[k])b[k]._pageGroup=g;if(b[k])r(b[k],ob)}};' +
        'c(t.jobSelectButtons,t._mainJobs,t._mainPage,"m");' +
        'c(t.jobSelectSpecialButtons,t._specJobs,t._specPage,"s");' +
        'for(n=0;n<t.jobButtons.length;n++){var jb=t.jobButtons[n];jb.jobId?jb.show():jb.hide()}' +
        't._jobsAdvance=function(g){var pg=g==="s"?t._specPage:t._mainPage,' +
        'ps=g==="s"?t._specPages:t._mainPages;pg=(pg+1)%ps;' +
        'if(g==="s")t._specPage=pg;else t._mainPage=pg;' +
        't._updateJobButtons(t._jobOrder);t._getJobImages(function(){t._updateJobIcons()})};' +
        'if(!t._jobsWheelBound&&t.jobListElement){t._jobsWheelBound=true;' +
        't.jobListElement.addEventListener("wheel",function(ev){ev.preventDefault();' +
        'var el=ev.target,sp=el&&el.closest&&el.closest(".specialisation"),' +
        'g=sp?"s":"m",ps=g==="s"?t._specPages:t._mainPages,' +
        'pg=g==="s"?t._specPage:t._mainPage;' +
        'pg=(pg+(ev.deltaY>0?1:-1)+ps)%ps;' +
        'if(g==="s")t._specPage=pg;else t._mainPage=pg;' +
        't._updateJobButtons(t._jobOrder);' +
        't._getJobImages(function(){t._updateJobIcons()})},{passive:false})}}'
      patches.push({
        name: '$_jobsPaging_v1',
        re: /_updateJobButtons=function\(e\)\{for\(var t=0;t<this\.jobButtons\.length;t\+\+\)r\(this\.jobButtons\[t\],null\);var i=0,n=0;for\(t=0;t<e\.length;t\+\+\)\{var o=this\.jobMap\[e\[t\]\],a=o\.info\.specializationOfId\?this\.jobSelectSpecialButtons\[n\+\+\]:this\.jobSelectButtons\[i\+\+\];r\(a,o\)\}\}/,
        template: () => NEW_UPD
      })
      // UPGRADE ($_jobsPaging_v2Fill): instalaciones ya parcheadas con v1
      // llevan el fill roto (var s=p*l.length, bucle sobre l.length) — el
      // skip-guard de arriba detiene el parche por el marcador v1. Este
      // parche SOLO reemplaza el fill defectuoso; tras aplicado el fill
      // corregido el regex deja de matchear (idempotente por no-match).
      patches.push({
        name: '$_jobsPaging_v2Fill',
        re: /var c=function\(b,l,p,g\)\{var s=p\*l\.length;for\(var k=0;k<l\.length;k\+\+\)\{var id=\(s\+k<l\.length\)\?l\[s\+k\]:null,ob=id!=null\?t\.jobMap\[id\]:null;if\(g\)b\[k\]\._pageGroup=g;r\(b\[k\],ob\)\}\}/,
        template: () =>
          'var c=function(b,l,p,g){var n=b.length,s=p*n;for(var k=0;k<n;k++){' +
          'var id=(s+k<l.length)?l[s+k]:null,ob=id!=null?t.jobMap[id]:null;' +
          'if(g&&b[k])b[k]._pageGroup=g;if(b[k])r(b[k],ob)}};'
      })
      // BUMP del marcador v1→v2 (revea $_jobsPaging_v2 en el dump del
      // bundle tras el upgrade del fill).
      patches.push({
        name: '$_jobsPaging_v2Mark',
        re: /t\._jobsPatchMark="\$_jobsPaging_v1"/,
        template: () => 't._jobsPatchMark="$_jobsPaging_v2"'
      })
      patches.push({
        name: '$_jobsTapNav_v1',
        re: /o\.itemSlot\.on\("tap",function\(\)\{o\.jobId&&i\.selectJob\(o\.jobId\)\}\)/,
        template: () =>
          'o.itemSlot.on("tap",function(){' +
          'if(!o.jobId||i.currentJobBtn===o){' +
          'o._pageGroup&&i._jobsAdvance&&i._jobsAdvance(o._pageGroup);return}' +
          'i.selectJob(o.jobId)})'
      })
      patches.push({
        name: '$_jobsSlotsBump_v1',
        re: /y=i\(1126\),z=3,w=3,C=100,I=\{\};/,
        template: () => 'y=i(1126),z=28,w=9,C=100,I={};'
      })
      // ICONOS DE OFICIOS ($_jobsIconFallback_v1) — _getJobImages precarga
      // `gfx/jobs/{iconId}.png` por JOB id en la caché I (a(child) lee
      // I[jobId] para setImage) y SALTA el slot cuando info.iconId === -1:
      // los slots quedan sin icono porque (a) TouchEmu otorga especialidades
      // cuyo icono no existe en el CDN oficial (117/671/6622 → AccessDenied;
      // el CDN solo publica gfx/jobs/1..40) y (b) la tabla Jobs del cliente
      // quedó sin iconId para algunos oficios. Este parche resuelve el
      // icono ANTES de precargar:
      //   1. iconId válido (1..40, lo publicado por el CDN) → tal cual.
      //   2. iconId fuera de rango/undefined y oficio ESPECIALIZACIÓN →
      //      icono del oficio base (jobMap[specializationOfId].info.iconId).
      //   3. aún inválido → icono genérico 30 (jobMap[30].info.iconId si
      //      razonable, si no 1). Nunca empuja "gfx/jobs/undefined.png".
      // Requiere el re-ruteo kind=ui → kind=assets de gfx/jobs en el
      // asset-proxy (el panel resuelve estos PNG contra uiUrl).
      // OJO: el template reemplaza SOLO la cabeza del bucle — el ancla termina
      // en `i.push(o))}` y el `return t.length?void _.preloadImages(…):e()}`
      // original queda intacto detrás. Re-emitir el return aquí DUPLICA el
      // tail y provoca "Unexpected token 'return'" a top-level (visto u-sub.
      // 2026-10-27 06:17); el reparador de abajo restaura instalaciones con
      // ese tail doble.
      const ICON_FALLBACK =
        '_getJobImages=function(e){var t=[],i=[],n=this.jobMap;' +
        'for(var o in n){var a=n[o],ic=a.info?a.info.iconId:-1;' +
        'if((ic<1||ic>40)&&a.info&&a.info.specializationOfId){var b=n[a.info.specializationOfId];' +
        'if(b&&b.info&&b.info.iconId>0&&b.info.iconId<=40)ic=b.info.iconId}' +
        'if(ic<1||ic>40){if(n[30]&&n[30].info&&n[30].info.iconId>0&&n[30].info.iconId<=40)ic=n[30].info.iconId;else ic=1}' +
        'if(I[o])continue;a.info&&(a.info.iconId=ic);' +
        't.push("gfx/jobs/"+ic+".png");i.push(o)}'
      patches.push({
        name: '$_jobsIconFallback_v1',
        re: /_getJobImages=function\(e\)\{var t=\[\],i=\[\],n=this\.jobMap;for\(var o in n\)\{var a=n\[o\];a\.info\.iconId===-1\|\|I\[o\]\|\|\(t\.push\("gfx\/jobs\/"\+a\.info\.iconId\+"\.png"\),i\.push\(o\)\)\}/,
        template: () => ICON_FALLBACK
      })
      // REPARADOR ($_jobsIconTailDup_v1): instalaciones parcheadas entre la
      // 06:17 y este fix quedaron con el tail de _getJobImages duplicado
      // (`…:e()}return t.length?…:e()}`) — SyntaxError a top-level y la
      // pestaña del juego no arranca. Colapsa el par al return auténtico.
      // No debe romper instalaciones sanas: la secuencia DOBLE solo existe
      // tras el splice roto.
      patches.push({
        name: '$_jobsIconTailDup_v1',
        re: /return t\.length\?void _\.preloadImages\(t,function\(t\)\{for\(var n=0;n<t\.length;n\+\+\)I\[i\[n\]\]=t\[n\];return e\(\)\}\):e\(\)\}return t\.length\?void _\.preloadImages\(t,function\(t\)\{for\(var n=0;n<t\.length;n\+\+\)I\[i\[n\]\]=t\[n\];return e\(\)\}\):e\(\)\}/,
        template: () =>
          'return t.length?void _.preloadImages(t,function(t){for(var n=0;n<t.length;n++)I[i[n]]=t[n];return e()}):e()}'
      })
      // CRASH GUARD ($_jobsEffectsRaceGuard_v1) — «Cannot read properties of
      // undefined (reading 'length')» al abrir el panel de oficios: dos
      // agregaciones de la misma tabla (Effects/Skill — craftableItemIds y
      // efectos de recetas comparten pipeline) corren en paralelo y comparten
      // el registro `a` del módulo; cada una al terminar ejecuta a[e]=c (SU
      // mapa extractElementsFrom) y la segunda ya recolectó LAS CLAVES de su
      // registro: cuando llega su cb, a[e][d] ya no existe → u.length lanza
      // y la cadena del pendingScan muere (recetas "cargando" para siempre,
      // script.js 343:11889, visto 2026-10-27 en el cliente web).
      // Guard: un id sin registrantes vivos no debe reventar el loop — nada
      // propio queda por marcar roto (la otra llamada se ocupa de sus
      // instancias); se registra el miss c[d]=S y el flujo sigue.
      // JUNTO con GameServeModule.GetPatchedScript (mismo guard, cliente
      // web/CuervokMobile: el bundle servido también lo necesita).
      patches.push({
        name: '$_jobsEffectsRaceGuard_v1',
        re: /if\(!c\[d\]\)\{for\(var u=a\[e\]\[d\],p=0;p<u\.length;p\+=1\)\{var h=u\[p\];if\(h\.setBroken\(!0\),r\(e,d,h\.effectId\)\)\{var f="id "\+d\+" unavailable in table "\+e;f\+=" caller: "\+h\.getCaller\(\),f\+=" for effectId: "\+h\.effectId,y\.error\(new Error\(f\)\)\}\}c\[d\]=S\}/,
        template: () =>
          'if(!c[d]){var u=a[e][d];if(u){for(var p=0;p<u.length;p+=1){var h=u[p];if(h.setBroken(!0),r(e,d,h.effectId)){var f="id "+d+" unavailable in table "+e;f+=" caller: "+h.getCaller(),f+=" for effectId: "+h.effectId,y.error(new Error(f))}}}c[d]=S,window.$_jobsEffectsRaceGuard_v1=1}'
      })
    }

    for (const patch of patches) {
      if (build.includes(patch.name)) continue
      const match = patch.re.exec(build)
      if (!match) {
        // Ancla rota = parche NO aplicado en esta versión del bundle oficial.
        // Antes se saltaba en silencio y la feature desaparecía sin rastro
        // (caso real: tab Guild Boost tras un update). Warn visible en el
        // log para detectarlo en la primera sesión tras cada actualización.
        logger.warn(`Patch anchor NOT found (feature may be missing on this game version): ${patch.name}`)
        continue
      }
      build = build.replace(match[0], patch.template(match))
      changed = true
      logger.info(`Patched: ${patch.name} exposed`)
    }

    if (!build.includes('Ignoring blocked delete for ')) {
      const blockedDeleteMatch =
        /(\w+)\.onblocked\s*=\s*function\(\)\s*\{\s*return\s+(\w+)\((\w+)\("Delete database operation was blocked, name: "\s*\+\s*(\w+)\)\)\s*\}/.exec(build)

      if (blockedDeleteMatch) {
        build = build.replace(
          blockedDeleteMatch[0],
          `${blockedDeleteMatch[1]}.onblocked = function() { return console.warn("Ignoring blocked delete for " + ${blockedDeleteMatch[4]}), ${blockedDeleteMatch[2]}() }`
        )
        changed = true
        logger.info('Patched: blocked IndexedDB delete downgraded')
      }
    }

    // Remove any previous helper snippet by finding the latest occurrence of the marker.
    // Using the marker directly is more reliable than lastIndexOf(';(function () {')
    // which can match other game code.
    const helperMarker = '$_deExposeLoginAndCert_v2'
    const helperIdx = build.lastIndexOf('$_deExposeLoginAndCert_v2')
    if (helperIdx !== -1) {
      // Walk backwards to find the start of the IIFE that wraps the helper
      const beforeMarker = build.lastIndexOf(';(function () {', helperIdx)
      const beforeArrow = build.lastIndexOf(';(() => {', helperIdx)
      const iifeStart = Math.max(beforeMarker, beforeArrow)
      if (iifeStart !== -1) {
        build = build.slice(0, iifeStart).replace(/\s+$/, '')
        changed = true
        logger.info('Patched: old helper snippet removed')
      }
    }

    // --- Local emulator mode: rewrite server URLs in script.js ---
    // Script.js uses https:// URLs (not wss://); Primus handles protocol upgrade internally.
    const WS_REWRITES: Array<{ from: RegExp; to: string; label: string }> = [
      // Login server base URL → emulator auth server. This rewrites the base
      // URL literal so r() (and every other runtime-constructed URL) resolves
      // to localhost:3000. Note: that also makes r() + "/build/primus.js"
      // point at the emulator, which no longer serves primus.js — the request
      // interceptor redirects that single URL to the client's local copy.
      { from: /https:\/\/dt-proxy-production-login\.ankama-games\.com/g, to: EMU_BASE, label: `login server → ${EMU_BASE}` },
      // HAAPI session server
      { from: /https:\/\/sessionserver\.ankama\.com/g, to: EMU_BASE, label: `session server → ${EMU_BASE}` },
    ]

    for (const rewrite of WS_REWRITES) {
      if (rewrite.from.test(build)) {
        build = build.replace(rewrite.from, rewrite.to)
        changed = true
        logger.info(`Patched: ${rewrite.label}`)
      }
    }

    // config.json MUST stay pointing at localhost:3000 (served by auth server).
    // primus.js: current game builds load it at runtime via r() + "/build/primus.js"
    // (a variable, not a literal), so this replace is a no-op for them — the
    // request is handled by the webRequest interceptor in
    // _setupRequestInterceptors(). The replace below only guards older game
    // builds that DID inline the full URL, pointing them at the client's copy
    // (served from GAME_PATH/build/primus.js) instead of the emulator's 404.
    build = build.replace(/http:\/\/localhost:3000\/build\/primus\.js/g, PRIMUS_JS_URL)
    build = build.replace(/http:\/\/127\.0\.0\.1:3000\/build\/primus\.js/g, PRIMUS_JS_URL)
    // Remote installs: r() resolves to EMU_BASE (e.g. https://play-cuervok.fun)
    // so the runtime primus.js URL is EMU_BASE + /build/primus.js — serve the
    // bundled engine.io build locally the same way.
    if (EMU_BASE !== 'http://localhost:3000') {
      build = build.split(`${EMU_BASE}/build/primus.js`).join(PRIMUS_JS_URL)
    }

    // ─── makeUrlSticky: silence the expected pre-session warning ──────
    // The game's Primus connection code calls makeUrlSticky(url) which
    // checks window.Config.sessionId.  If the session hasn't been
    // established yet (expected when switching to the game server), it
    // logs "Cannot make URL sticky (no session ID has been set)" and
    // returns the URL unchanged — the logic is correct, the message is
    // pure noise on every login.  The minified pattern is a comma
    // expression `console.warn("...",e),e`; replacing the warn call with
    // `void 0` keeps the `,e` result intact while silencing the log.
    if (!build.includes('$_stickyWarnPatched')) {
      const stickyMatch = build.match(/console\.warn\("Cannot make URL sticky[^"]*",[^)]+\)/);
      if (stickyMatch) {
        build = build.replace(stickyMatch[0], 'void 0');
        changed = true;
        logger.info('Patched: makeUrlSticky warning silenced');
      }
    }

    // Helper snippet version: bump whenever packages/main/scripts/helper-attach.js
    // changes.  The snippet is embedded into the served script.js, so a plain
    // "already embedded?" check would keep serving a stale helper forever —
    // the version mark lets a later launch strip the old block and re-embed
    // the updated one.
    const HELPER_VERSION = '6'
    const helperVersionMark = `$_dofEmuHelperVersion=${HELPER_VERSION}`
    if (!build.includes(helperVersionMark)) {
      // Strip a previously embedded helper block: it is always appended at EOF
      // as a `;(function () {` IIFE whose first statements carry the init marker.
      const markerIdx = build.indexOf('$_deExposeLoginAndCert_v2')
      if (markerIdx !== -1) {
        const blockStart = build.lastIndexOf(';(function () {', markerIdx)
        if (blockStart !== -1) build = build.slice(0, blockStart).replace(/\s*$/, '') + '\n'
      }
      build = build.replace(/\s*$/, '') + '\n' + getHelperSnippet() + `\nwindow.${helperVersionMark};`
      changed = true
      logger.info(`Patched: helper snippet v${HELPER_VERSION} embedded`)
    }

    if (changed) {
      fs.writeFileSync(buildPath, build)
      logger.info('processGame: wrote patched script.js')
    }
    // Re-pin the served script.js (post-patch hash + stamp) and refresh the
    // baseline if missing. Runs every launch, no matter whether we changed
    // the file ourselves — attacks modify the file AFTER we write it, so we
    // always pin the latest state.
    writeScriptPin()

    // ─── Paridad PC ↔ web/móvil: espejo automático a data/game ──────
    // El servidor (TouchEmu GameServeModule) sirve a los clientes web y
    // la app móvil desde data/game; si nadie corre sync-server-game.mjs
    // tras un parche, ven una versión vieja del juego. Hasta hoy era un
    // paso manual: cada vez que processGame termina aquí, replicamos el
    // mismo plan del script (fixes.js/css desde game-base y el resto
    // desde la copia PC parcheada de userData; index.html NUNCA — el
    // servidor usa su boot same-origin propio). Best-effort y silencioso
    // si TouchEmu no está al lado (instalaciones sin repo vecino → skip
    // reportado una vez); GetPatchedScript invalida su caché por mtime
    // al copiar.
    void this._mirrorGameToServer(gamePath)
  }

  private _mirrorLoggedMissing = false
  private _mirrorGameToServer(gamePath: string): void {
    try {
      const candidates = [
        path.join(app.getAppPath(), '..', 'TouchEmu-Cuervok', 'data', 'game'),
        path.join(process.cwd(), '..', 'TouchEmu-Cuervok', 'data', 'game')
      ]
      const serverRoot = candidates.find(
        (cand) => fs.existsSync(path.join(cand, 'index.html'))
      )
      if (!serverRoot) {
        if (!this._mirrorLoggedMissing) {
          this._mirrorLoggedMissing = true
          logger.info('processGame: TouchEmu-Cuervok/data/game no encontrado — espejo PC→servidor desactivado (normal en installs sin repo vecino)')
        }
        return
      }
      // Misma fuente de verdad que sync-server-game.mjs:
      //  • fixes.js / fixes.css ← game-base (hotfixes independentes del
      //    updater congelado)  • el resto ← copia PC parcheada de userData.
      const plan: Array<{ rel: string; sources: string[] }> = [
        { rel: 'fixes.js', sources: [path.join(__dirname, '../game-base/fixes.js'), path.join(__dirname, '../../packages/main/game-base/fixes.js'), gamePath + '/fixes.js'] },
        { rel: 'fixes.css', sources: [path.join(__dirname, '../game-base/fixes.css'), path.join(__dirname, '../../packages/main/game-base/fixes.css'), gamePath + '/fixes.css'] },
        { rel: 'build/script.js', sources: [gamePath + '/build/script.js'] },
        { rel: 'build/styles-native.css', sources: [gamePath + '/build/styles-native.css'] },
        { rel: 'build/primus.js', sources: [gamePath + '/build/primus.js'] },
        { rel: 'keymaster2.js', sources: [gamePath + '/keymaster2.js'] }
      ]
      for (const { rel, sources } of plan) {
        const src = sources.find((p) => fs.existsSync(p))
        if (!src) continue
        const dst = path.join(serverRoot, rel)
        try {
          if (fs.existsSync(dst) && fs.readFileSync(src).equals(fs.readFileSync(dst))) continue
          fs.mkdirSync(path.dirname(dst), { recursive: true })
          fs.copyFileSync(src, dst)
          logger.info(`processGame: espejo ${rel} → ${path.relative(serverRoot, dst)} (paridad web/móvil)`)
        } catch (err) {
          logger.warn(`processGame: fallo espejando ${rel}`, err)
        }
      }
    } catch (err) {
      logger.warn('processGame: espejo PC→servidor falló (best-effort)', err)
    }
  }

  private _setupRequestInterceptors() {
    // --- Server mode: redirect HTTP traffic ---
    // Set CUV_SERVER_URL env var to use VPS (e.g. https://yourdomain.com)
    // AUTH_BASE is the EMULATOR'S Auth server (HAAPI/MegaShop/data routes it
    // serves live under /api/*) — that is DOFEMU_BASE. CUV_SERVER_URL is the
    // web PLATFORM, which has no /api/mega or /api/haapi routes: pointing
    // this at it made every interceptor redirect land on a Next.js 404 page
    // ("Unexpected token '<'" in the shop). Kept as fallback for installs
    // that only set CUV_SERVER_URL.
    const AUTH_BASE = EMU_BASE

    // Precalienta el flag de login nativo (config.json del emulador) para
    // que el primer /login/ankama ya decida con el valor real del server.
    void refreshNativeLoginMode(AUTH_BASE)

    // Client attestation secret stamped on every emulator-bound request
    // (see the onBeforeSendHeaders listener below). Must match
    // ClientAttestation.ExpectedValue in TouchEmu.Server.Auth and
    // CLIENT_ATTESTATION in packages/main/application.ts.
    const CLIENT_ATTESTATION = 'cqk_v1_6d2f8ab3c9174e5a'

    this._win.webContents.session.webRequest.onBeforeRequest(
      {
        urls: [
          // NOTE: Electron's webRequest keeps only the LAST listener attached
          // per event ("Only the last attached listener will be used"), so ALL
          // redirects MUST live in this single onBeforeRequest listener.
          'https://sessionserver.ankama.com/*',
          'https://haapi.ankama.com/*',
          'https://haapi.localhost/*',
          'https://dt-proxy-production-login.ankama-games.com/*',
          'https://dt-proxy-production-canada.ankama-games.com/*',
          'https://shop-api.ankama.com/*',
          'https://dofustouch.cdn.ankama.com/export-web/*',
          'http://localhost:3000/build/primus.js',
          'http://127.0.0.1:3000/build/primus.js',
          'http://localhost:3000/login/ankama*',
          'http://127.0.0.1:3000/login/ankama*',
          'https://localhost:3000/login/ankama*',
          'https://127.0.0.1:3000/login/ankama*',
          // Remote installs: the game's r() resolves to EMU_BASE, so
          // primus.js and /login/ankama arrive on the public origin.
          ...(EMU_BASE !== 'http://localhost:3000' ? [
            `${EMU_BASE}/build/primus.js`,
            `${EMU_BASE}/login/ankama*`
          ] : [])
        ]
      },
      (details, callback) => {
        const url = new URL(details.url)

        // DEBUG: log every intercepted request so we can see what's happening
        logger.info(`[INTERCEPT] ${details.resourceType} → ${details.url}`)

        // primus.js bootstrap (see PRIMUS_JS_URL): the game loads it at runtime
        // as r() + "/build/primus.js" → http://localhost:3000/build/primus.js,
        // which the emulator 404s ("[DofEmu-Crash] error loading script" +
        // fatal reload). Serve the bundled engine.io primus.js (the same build
        // the emulator used to serve; Ankama's version doesn't speak engine.io
        // and the auth WebSocket handshake fails with ERR_FAILED) from the
        // client's own server instead.
        if (url.pathname === '/build/primus.js' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.origin === EMU_BASE)) {
          logger.info(`[REDIRECT] primus.js → ${PRIMUS_JS_URL}`)
          callback({ redirectURL: PRIMUS_JS_URL })
          return
        }

        // Login page: the game's launcher opens /login/ankama on the emulator
        // which 404s. Two modes, driven by the emulator's config.json
        // (webAuth.requireWebPlatformAuth):
        //  - web (default/prod): redirect to the web-retro platform login
        //    page (security layer with rate limiting, brute force, etc.)
        //  - native (beta/self-hosted, flag=false): CANCEL the navigation —
        //    fixes.js injects the credential mini-form into the game's own
        //    LoginsForm and the game logs in via native HAAPI CreateApiKey.
        //    The flag refresh runs in the background so the NEXT hit uses
        //    the fresh value; the current decision uses the last known one
        //    (default web = safe).
        if (url.pathname === '/login/ankama') {
          void refreshNativeLoginMode(AUTH_BASE)
          const nativeLogin = _nativeLoginMode?.enabled === true
          if (nativeLogin) {
            logger.info('[REDIRECT] login page CANCELLED (native mode — in-game form)')
            callback({ cancel: true })
            return
          }
          const loginUrl = `${WEBRETRO_ORIGIN}/login/ankama${url.search}`
          logger.info(`[REDIRECT] login page → ${loginUrl}`)
          callback({ redirectURL: loginUrl })
          return
        }

        // Catch-all: any localhost:3000 request that wasn't matched above
        // If it looks like it was meant for the login page, redirect anyway
        if (url.pathname.startsWith('/login') && url.search.includes('code_challenge')) {
          void refreshNativeLoginMode(AUTH_BASE)
          const nativeLogin = _nativeLoginMode?.enabled === true
          if (nativeLogin) {
            logger.info('[REDIRECT] login fallback CANCELLED (native mode)')
            callback({ cancel: true })
            return
          }
          const loginUrl = `${WEBRETRO_ORIGIN}/login/ankama${url.search}`
          logger.info(`[REDIRECT] login fallback → ${loginUrl}`)
          callback({ redirectURL: loginUrl })
          return
        }

        // HAAPI CreateApiKey: POST https://sessionserver.ankama.com/json/Ankama/v5/Api/CreateApiKey
        // → POST http://localhost:3000/api/haapi/Ankama/v5/Api/CreateApiKey
        if (url.pathname.includes('/CreateApiKey')) {
          const newPath = '/api/haapi' + url.pathname.replace('/json', '')
          logger.info(`[REDIRECT] HAAPI CreateApiKey → ${AUTH_BASE}${newPath}`)
          callback({ redirectURL: `${AUTH_BASE}${newPath}` })
          return
        }

        // HAAPI CreateToken: GET https://sessionserver.ankama.com/json/Ankama/v5/Account/CreateToken
        // → GET http://localhost:3000/api/haapi/Ankama/v5/Account/CreateToken
        if (url.pathname.includes('/CreateToken')) {
          const newPath = '/api/haapi' + url.pathname.replace('/json', '')
          logger.info(`[REDIRECT] HAAPI CreateToken → ${AUTH_BASE}${newPath}`)
          callback({ redirectURL: `${AUTH_BASE}${newPath}` })
          return
        }

        // Data endpoints (dictionary, map, text): POST https://...ankama-games.com/data/...
        // → POST http://localhost:3000/api/data/...
        if (url.pathname.startsWith('/data/')) {
          const newPath = '/api' + url.pathname + url.search
          logger.info(`[REDIRECT] Data request → ${AUTH_BASE}${newPath}`)
          callback({ redirectURL: `${AUTH_BASE}${newPath}` })
          return
        }

        // Logger endpoint → swallow (don't send to real servers)
        if (url.pathname === '/logger') {
          logger.info(`[REDIRECT] Logger swallowed → ${details.url}`)
          callback({ cancel: true })
          return
        }

        // HAAPI domains (haapi.ankama.com / haapi.localhost): route to emulator where possible, stub the rest
        if (url.hostname === 'haapi.ankama.com' || url.hostname === 'haapi.localhost') {
          // Mega shop bearer token: GET /json/Ankama/v5/Shop/GetAccessTokenFromAnkamaApiKey
          // → GET http://localhost:3000/api/haapi/Ankama/v5/Shop/GetAccessTokenFromAnkamaApiKey
          if (url.pathname.includes('/Shop/GetAccessTokenFromAnkamaApiKey')) {
            const newPath = '/api/haapi' + url.pathname.replace('/json', '')
            logger.info(`[REDIRECT] HAAPI MegaShop Token → ${AUTH_BASE}${newPath}`)
            callback({ redirectURL: `${AUTH_BASE}${newPath}` })
            return
          }
          // Known emulator routes
          if (url.pathname.includes('/CreateApiKey')) {
            const newPath = '/api/haapi' + url.pathname.replace('/json', '')
            logger.info(`[REDIRECT] HAAPI CreateApiKey → ${AUTH_BASE}${newPath}`)
            callback({ redirectURL: `${AUTH_BASE}${newPath}` })
            return
          }
          if (url.pathname.includes('/CreateToken')) {
            const newPath = '/api/haapi' + url.pathname.replace('/json', '')
            logger.info(`[REDIRECT] HAAPI CreateToken → ${AUTH_BASE}${newPath}`)
            callback({ redirectURL: `${AUTH_BASE}${newPath}` })
            return
          }
          if (url.pathname.includes('/TopicsList') || url.pathname.includes('/PostsList')) {
            // Both forum endpoints are served by the same handler in the emulator.
            // The client hits /TopicsList to list changelog topics and then hits
            // /PostsList (with topic_id) to fetch the content of a specific news.
            const suffix = url.pathname.includes('/PostsList')
              ? '/api/haapi/getForumPostsList'
              : '/api/haapi/getForumTopicsList'
            const newPath = `${AUTH_BASE}${suffix}${url.search}`
            logger.info(`[REDIRECT] HAAPI Forum ${url.pathname.includes('/PostsList') ? 'Posts' : 'Topics'} → ${newPath}`)
            callback({ redirectURL: newPath })
            return
          }
          if (url.pathname.includes('/Cms/Items/Get')) {
            // CmsController is registered under /haapi prefix in the server
            // (routes: /Cms/Items/Get and /Cms/Items/GetPopupIngame). Strip the
            // /json/Ankama/v5 prefix from the client path and route under /haapi.
            const cmsPath = url.pathname
              .replace(/^\/json/, '')
              .replace(/^\/Ankama\/v\d+/, '')
            const newPath = `${AUTH_BASE}/haapi${cmsPath}${url.search}`
            logger.info(`[REDIRECT] HAAPI Cms/Items/Get → ${newPath}`)
            callback({ redirectURL: newPath })
            return
          }
          // Almanax daily event (saint of the day, offering, bonus images):
          // the Almanax tab opens → GET /json/Ankama/v5/Almanax/GetEvent.
          // The auth server proxies it from the real HAAPI (Krosmoz data)
          // with a per-date cache. It used to hit the generic stub below,
          // which returned {} and made the Almanax tab show an error.
          if (url.pathname.includes('/Almanax/GetEvent')) {
            const newPath = '/api/haapi' + url.pathname.replace('/json', '')
            logger.info(`[REDIRECT] HAAPI Almanax GetEvent → ${AUTH_BASE}${newPath}${url.search}`)
            callback({ redirectURL: `${AUTH_BASE}${newPath}${url.search}` })
            return
          }
          // All other HAAPI → stub with empty JSON (client will get no response → error)
          // Return an empty JSON array so the client doesn't crash with JSON parse errors
          logger.info(`[REDIRECT] HAAPI stub → ${url.pathname} — returning empty JSON`)
          callback({ redirectURL: `data:application/json,{}` })
          return
        }

        // Mega shop API (isMegaShop): https://shop-api.ankama.com/{lang}/shops/DOFUS_TOUCH_INGAME/*
        // → http://localhost:3000/api/mega/shops/DOFUS_TOUCH_INGAME/* (the {lang} prefix is stripped;
        //   the ":" in catalog-pages:get is rewritten to "_" to dodge any EmbedIO route quirk —
        //   the server registers both)
        if (url.hostname === 'shop-api.ankama.com') {
          // El idioma del {lang} del URL oficial es la fuente fiel del idioma
          // del cliente: se reenvía al Auth como ?lang= (el servidor lo
          // combina ?lang= ?language= body.language → shop-{lang}.json).
          const langMatch = url.pathname.match(/^\/([a-z]{2,5})(?=\/shops\/DOFUS_TOUCH_INGAME)/i)
          const lang = langMatch ? langMatch[1].toLowerCase() : ''
          const langless = url.pathname.replace(/^\/[a-z]{2,5}(?=\/shops\/DOFUS_TOUCH_INGAME)/i, '')
          const safePath = langless.replace('catalog-pages:get', 'catalog-pages_get')
          const hasLangOnQuery = /(^|[?&])(lang|language)=/.test(url.search)
          const langParam = hasLangOnQuery ? '' : `lang=${lang}`
          const newSearch = langParam ? (url.search ? `${url.search}&${langParam}` : `?${langParam}`) : url.search
          const newPath = '/api/mega' + safePath
          logger.info(`[REDIRECT] MegaShop${lang ? ` [${lang}]` : ''} → ${AUTH_BASE}${newPath}${newSearch}`)
          callback({ redirectURL: `${AUTH_BASE}${newPath}${newSearch}` })
          return
        }

        // Mega shop IAP list: https://dofustouch.cdn.ankama.com/export-web/iaps.json
        // → http://localhost:3000/api/mega/iaps.json
        if (url.hostname === 'dofustouch.cdn.ankama.com' && url.pathname.startsWith('/export-web/')) {
          const suffix = url.pathname.slice('/export-web/'.length) || 'iaps.json'
          const newPath = '/api/mega/' + suffix
          logger.info(`[REDIRECT] MegaShop IAP → ${AUTH_BASE}${newPath}`)
          callback({ redirectURL: `${AUTH_BASE}${newPath}` })
          return
        }

        // Anything else to ankama-games.com → pass through (WebSocket handled by script.js patch)
        callback({ cancel: false })
      }
    )

    this._win.webContents.session.webRequest.onBeforeSendHeaders(
      {
        urls: [
          'https://*.ankama.com/*',
          'https://*.ankama-games.com/*',
          'http://localhost:*/*',
          'http://127.0.0.1:*/*'
        ]
      },
      (details, callback) => {
        const requestHeaders = { ...(details.requestHeaders ?? {}) }
        // Multi-tab: las pestañas extra del juego corren en orígenes
        // loopback propios (127.0.0.1:8766-8769) para aislar su storage,
        // pero el gate del emulador solo allow-listea el origen principal
        // (LOCAL_SERVER_ORIGIN). Reescribimos ÚNICAMENTE el header Origin
        // en requests dirigidos al emulador para que presenten el origen
        // primario — el resto del handshake/petición queda intacto y el
        // servidor no necesita cambios (su allow-list no se amplía).
        const isEmuTarget = details.url.startsWith(EMU_BASE) ||
          details.url.startsWith(EMU_BASE.replace(/^http/, 'ws'))
        if (isEmuTarget) {
          const originKey = Object.keys(requestHeaders).find((k) => k.toLowerCase() === 'origin')
          const originVal = originKey ? requestHeaders[originKey] : undefined
          if (originVal && typeof originVal === 'string' &&
              (originVal.startsWith('http://127.0.0.1:') || originVal.startsWith('http://localhost:')) &&
              originVal !== LOCAL_SERVER_ORIGIN) {
            requestHeaders[originKey!] = LOCAL_SERVER_ORIGIN
          }
        }
        // Never touch WebSocket upgrade handshakes: stripping Sec-WebSocket-Key
        // / Sec-WebSocket-Version makes the server reject the upgrade and the
        // auth connection dies with net::ERR_FAILED. Electron reports the
        // resource type as "webSocket" (camelCase), so compare
        // case-insensitively; also skip any /primus path as a fallback.
        const resourceType = String(details.resourceType ?? '').toLowerCase()
        const isSocketUpgrade = resourceType === 'websocket' || details.url.includes('/primus')
        if (!isSocketUpgrade) {
          delete requestHeaders['Referer']
          for (const key of Object.keys(requestHeaders)) {
            if (key.startsWith('Sec-')) delete requestHeaders[key]
          }
          // Stamp the client attestation on emulator-bound HTTP requests.
          // The game iframe talks to the emulator's Auth server directly
          // (http://localhost:3000/api/haapi/..., bypassing the main-process
          // proxy), and the Auth server only mints credentials
          // (CreateApiKey / CreateToken / guest accounts) for requests
          // carrying this header — raw curl/script calls are rejected with
          // 403. Stamped here at the network layer, so only requests that
          // actually originate from this client carry it. Mirrored in
          // packages/main/application.ts for the proxy path; keep in sync
          // with ClientAttestation.ExpectedValue (TouchEmu.Server.Auth).
          if (details.url.startsWith(AUTH_BASE)) {
            requestHeaders['X-Cuervok-Client'] = CLIENT_ATTESTATION
          }
        }
        callback({ requestHeaders } as BeforeSendResponse)
      }
    )

    this._win.webContents.setWindowOpenHandler(({ url }) => {
      // If this is the login page URL, handle it inside Electron
      // so the onBeforeRequest interceptor can redirect it
      if (url.includes('/login/ankama')) {
        logger.info(`[WINDOW_OPEN] login URL detected, navigating inside Electron: ${url}`)
        this._win.webContents.loadURL(url)
        return { action: 'deny' }
      }
      // External URLs: open in system browser
      if (url.startsWith('https:') || url.startsWith('http:')) {
        shell.openExternal(url)
      }
      return { action: 'deny' }
    })

    this._win.webContents.session.webRequest.onCompleted((details) => {
      if (details.url.startsWith('http://127.0.0.1')) return
      const tag = details.statusCode >= 400 ? 'ERR' : 'OK'
      logger.info(`[HTTP ${tag}] ${details.method} ${details.statusCode} ${details.url}`)
      this._capture.logHttpResponse({
        method: details.method,
        url: details.url,
        statusCode: details.statusCode,
        responseHeaders: details.responseHeaders as Record<string, string | string[]>
      })
    })

    this._win.webContents.session.webRequest.onErrorOccurred((details) => {
      if (details.url.startsWith('http://127.0.0.1')) return
      logger.error(`[HTTP FAIL] ${details.method} ${details.url} — ${details.error}`)
      this._capture.logHttpError(details)
    })
  }

  private _setupEventHandlers() {
    this._win.webContents.on('did-finish-load', () => {
      this._injectHelperBridge()
    })

    // Fallback: when the web-retro platform is down and the login page
    // fails to load, show a user-friendly "Service Unavailable" page
    // with auto-retry instead of a blank/error screen.
    this._win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      if (errorCode === -6 /* ERR_FILE_NOT_FOUND */ ||
          errorCode === -102 /* ERR_CONNECTION_REFUSED */ ||
          errorCode === -106 /* ERR_INTERNET_DISCONNECTED */ ||
          errorCode === -118 /* ERR_CONNECTION_TIMED_OUT */ ||
          errorCode === -137 /* ERR_NAME_NOT_RESOLVED */) {
        // Only intercept failures for web-retro URLs
        if (validatedURL.startsWith(WEBRETRO_ORIGIN)) {
          logger.error(`[FALLBACK] Web-retro unavailable (${errorDescription}), showing fallback page for: ${validatedURL}`)
          // Store the failed URL in the hash so the fallback page can use it for retry
          const retryUrl = `data:text/html;charset=utf-8,${encodeURIComponent(SERVICE_UNAVAILABLE_HTML)}#${encodeURIComponent(validatedURL)}`
          this._win.webContents.loadURL(retryUrl)
        }
      }
    })

    const webContentsWithCrashEvent = this._win.webContents as unknown as {
      on(event: 'crashed', listener: (event: Electron.Event, killed: boolean) => void): void
    }
    webContentsWithCrashEvent.on('crashed', (_event, killed) => {
      Sentry.captureEvent({
        message: 'Renderer process crashed',
        level: 'fatal',
        tags: { killed: String(killed) }
      })
      logger.error(`[renderer] Process crashed: killed=${killed}`)
    })

    this._win.webContents.on('unresponsive', () => {
      Sentry.captureMessage('Renderer process unresponsive', 'warning')
      logger.warn('[renderer] Process unresponsive')
    })

    this._win.webContents.on('console-message', (_e: Electron.Event<Electron.WebContentsConsoleMessageEventParams>) => {
      const level = _e.level
      const message = _e.message
      // Persist warnings/errors + diagnostic probes to userData/game-console.log
      // so the game's console can be inspected without the launch terminal.
      const DIAG_MARKERS = ['[AUDIOPROBE]', '[jobsDiag]', '[jobsIconForce]', '[jobsPrewarm]']
      if (level === 'warning' || level === 'error' || DIAG_MARKERS.some(m => message.includes(m))) {
        this._logToFile(`[${level}] ${message}`)
      }
      if (level === 'warning' || level === 'error') {
        logger.error(`[renderer] ${message}`)
        if (message.includes('Uncaught') || message.includes('TypeError') || message.includes('ReferenceError')) {
          Sentry.captureMessage(`[Game] ${message}`, 'error')
        }
      } else {
        logger.info(`[renderer] ${message}`)
      }
    })

    this._win.on('focus', () => {
      const before = this._win.webContents.isAudioMuted()
      if (!this._globalMuted) this._win.webContents.setAudioMuted(false)
      this._logToFile(`[win] focus globalMuted=${this._globalMuted} mutedBefore=${before} mutedAfter=${this._win.webContents.isAudioMuted()}`)
    })

    this._win.on('blur', () => {
      const before = this._win.webContents.isAudioMuted()
      if (this._soundOnFocus) this._win.webContents.setAudioMuted(true)
      this._logToFile(`[win] blur soundOnFocus=${this._soundOnFocus} mutedBefore=${before} mutedAfter=${this._win.webContents.isAudioMuted()}`)
    })

    this._win.on('closed', () => {
      this._capture.stop()
      this.emit('closed')
    })
  }

  private _logToFile(line: string) {
    // Release hardening: renderer stack traces + diagnostic probes in a
    // plaintext file hand internals to users; dev keeps them, packaged
    // builds only log with CUERVOK_DEBUG_LOG=1 (support sessions).
    if (app.isPackaged && process.env.CUERVOK_DEBUG_LOG !== '1') return
    try {
      const logPath = path.join(app.getPath('userData'), 'game-console.log')
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`)
    } catch { /* best-effort */ }
  }

  private _injectHelperBridge() {
    this._win.webContents.executeJavaScript(getRuntimeHelperSnippet()).catch(() => {})
  }
}
