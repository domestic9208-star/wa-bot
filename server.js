// Сайт бота (Render): привязка номера, «возобновить», админ-панель.
// Запуск: node server.js  (бот подключается этим же процессом из bot_21.js).
// Переменные Render → Environment: ADMIN_PASSWORD (по умолчанию password1), ANTHROPIC_API_KEY (для ИИ-команд в админке)
const http = require('http')
const https = require('https')
const crypto = require('crypto')

process.on('unhandledRejection', e => console.error('Ошибка:', e))
process.on('uncaughtException', e => console.error('Ошибка:', e))

let bot = null // бот подключается ПОСЛЕ старта сайта (внизу): если он упадёт при запуске, сайт всё равно отвечает и Render не пишет failed
const PORT = Number(process.env.PORT || 7860)
const PAIR_KEY = process.env.PAIR_KEY || '' // необязательный пароль на получение кода привязки
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || 'password1')

// ---------- защита админки ----------
const sessions = new Map() // token -> expires
const fails = new Map()    // ip -> [timestamps]
const sha = s => crypto.createHash('sha256').update(String(s)).digest()
const passOk = p => crypto.timingSafeEqual(sha(p), sha(ADMIN_PASSWORD))
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim()
const cookieOf = (req, name) => { const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)')); return m ? m[1] : null }
const isAdmin = req => { const t = cookieOf(req, 'adm'); const e = t && sessions.get(t); if (!e) return false; if (e < Date.now()) { sessions.delete(t); return false } return true }
setInterval(() => { const n = Date.now(); for (const [t, e] of sessions) if (e < n) sessions.delete(t) }, 600000).unref()
const lastResume = new Map(), lastPair = new Map()

// ---------- утилиты ----------
const send = (res, code, body, headers = {}) => { res.writeHead(code, { 'Cache-Control': 'no-store', ...headers }); res.end(body) }
const json = (res, code, obj, headers = {}) => send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', ...headers })
const readBody = req => new Promise(resolve => {
  let b = ''; req.on('data', c => { b += c; if (b.length > 60000) { b = ''; req.destroy() } })
  req.on('end', () => { try { resolve(JSON.parse(b || '{}')) } catch (e) { resolve({}) } }); req.on('error', () => resolve({}))
})
const readBodyLimit = (req, limit = 20 * 1024 * 1024) => new Promise((resolve, reject) => {
  let chunks = [], size = 0, done = false
  req.on('data', c => { if (done) return; size += c.length; if (size > limit) { done = true; reject(new Error('Файл слишком большой. Максимум 15 МБ.')); req.destroy(); return } chunks.push(c) })
  req.on('end', () => { if (done) return; try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (e) { reject(new Error('Не удалось прочитать данные загрузки.')) } })
  req.on('error', e => { if (!done) reject(e) })
})

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), path = url.pathname
    if (req.method === 'GET' && (path === '/healthz' || path === '/health')) return send(res, 200, 'ok')
    if (req.method === 'GET' && path === '/') {
      const cfg = bot?.getSiteConfig?.() || {}
      const page = PAGE.replace('__SITE_CONFIG__', JSON.stringify(cfg).replace(/</g, '\\u003c'))
      return send(res, 200, page, { 'Content-Type': 'text/html; charset=utf-8' })
    }

    // --- публичные: привязка и возобновление ---
    if (req.method === 'GET' && (path === '/api/state' || path === '/api/status')) {
      if (!bot) return json(res, 200, { pair: { status: 'starting', code: null, error: null, phone: null }, mainOnline: false, needKey: !!PAIR_KEY })
      const ob = bot.getOnlineBots(); const main = ob.bots.find(b => b.main)
      return json(res, 200, { pair: bot.getPairState(), mainOnline: !!main?.online, needKey: !!PAIR_KEY })
    }
    if (path.startsWith('/api/') && !bot) return json(res, 200, { ok: false, error: 'Бот ещё запускается, подожди несколько секунд' })
    if (req.method === 'POST' && (path === '/api/pair' || path === '/api/pair/new')) {
      const b = await readBody(req)
      if (PAIR_KEY && b.key !== PAIR_KEY) return json(res, 200, { ok: false, error: 'Неверный пароль' })
      const ip = ipOf(req), now = Date.now()
      if (now - (lastPair.get(ip) || 0) < 5000) return json(res, 200, { ok: false, error: 'Подожди 5 секунд' })
      lastPair.set(ip, now)
      return json(res, 200, await bot.requestPair(b.phone))
    }
    if (req.method === 'POST' && path === '/api/resume') {
      const ip = ipOf(req), now = Date.now()
      if (now - (lastResume.get(ip) || 0) < 5000) return json(res, 429, { ok: false, error: 'Подожди несколько секунд.' })
      lastResume.set(ip, now)
      return json(res, 200, await bot.resumeBots())
    }

    // --- веб-чат ---
    if (path.startsWith('/api/chat/')) {
      const q = Object.fromEntries(url.searchParams)
      const body = req.method === 'POST' ? await readBody(req) : {}
      const r = await bot.chatApi({ method: req.method, path: path.slice(10), query: q, body, token: cookieOf(req, 'cht'), ip: ipOf(req) })
      const secure = String(req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : ''
      const h = {}
      if (r.setToken) h['Set-Cookie'] = `cht=${r.setToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`
      if (r.clearToken) h['Set-Cookie'] = `cht=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`
      if (r.buffer) return send(res, r.status, r.buffer, { 'Content-Type': r.ctype, ...(r.cache ? { 'Cache-Control': 'private, max-age=600' } : {}), ...h })
      return json(res, r.status || 200, r.json || { ok: false }, h)
    }

    // --- админ-панель ---
    if (req.method === 'POST' && path === '/api/admin/login') {
      const ip = ipOf(req), now = Date.now()
      const list = (fails.get(ip) || []).filter(t => now - t < 10 * 60000)
      if (list.length >= 5) return json(res, 429, { ok: false, error: 'Слишком много попыток. Подожди 10 минут.' })
      const b = await readBody(req)
      if (!passOk(b.password || '')) { list.push(now); fails.set(ip, list); return json(res, 401, { ok: false, error: 'Неверный пароль' }) }
      const token = crypto.randomBytes(24).toString('hex'); sessions.set(token, now + 12 * 3600000)
      const secure = String(req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : ''
      return json(res, 200, { ok: true }, { 'Set-Cookie': `adm=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}` })
    }
    if (path.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return json(res, 401, { ok: false, error: 'Нужен пароль' })
      if (req.method === 'POST' && path === '/api/admin/db') {
        let b
        try { b = await readBodyLimit(req) } catch (e) { return json(res, 413, { ok: false, error: e.message || 'Файл слишком большой.' }) }
        if (typeof b.data !== 'string' || !b.data) return json(res, 400, { ok: false, error: 'Не выбран файл базы данных.' })
        let raw
        try { raw = Buffer.from(b.data, 'base64').toString('utf8') } catch (e) { return json(res, 400, { ok: false, error: 'Не удалось прочитать файл.' }) }
        const result = bot.restoreDbSnapshot?.(raw)
        return json(res, result?.ok ? 200 : 400, result || { ok: false, error: 'Восстановление базы недоступно.' })
      }
      if (req.method === 'GET' && path === '/api/admin/db') {
        const snap = bot.getDbSnapshot(), d = new Date(snap.at || Date.now()).toISOString().slice(0, 16).replace('T', '_').replace(':', '-')
        return send(res, 200, snap.json, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="wa-bot-db_${d}.json"` })
      }
      if (req.method === 'GET' && path === '/api/admin/dbinfo') { const snap = bot.getDbSnapshot(); return json(res, 200, { at: snap.at, bytes: Buffer.byteLength(snap.json) }) }
      if (req.method === 'GET' && path === '/api/admin/bots') return json(res, 200, bot.getOnlineBots())
      if (req.method === 'GET' && path === '/api/admin/mainstate') return json(res, 200, bot.getMainState())
      if (req.method === 'POST' && path === '/api/admin/reconnect') { const b = await readBody(req); return json(res, 200, await bot.reconnectMain({ force: !!b.force })) }
      if (req.method === 'GET' && path === '/api/admin/commands') return json(res, 200, { commands: bot.listCustomCommands() })
      if (req.method === 'POST' && path === '/api/admin/ai') { const b = await readBody(req); return json(res, 200, await bot.aiCommandRequest(b.text)) }
      if (req.method === 'GET' && path === '/api/admin/site-config') return json(res, 200, { ok: true, config: bot.getSiteConfig?.() || {} })
      if (req.method === 'POST' && path === '/api/admin/site-config') {
        const b = await readBody(req)
        if (!b.config || typeof b.config !== 'object') return json(res, 400, { ok: false, error: 'Нет настроек сайта' })
        return json(res, 200, { ok: true, config: bot.updateSiteConfig(b.config) })
      }
      if (req.method === 'POST' && path === '/api/admin/site-ai') {
        const b = await readBody(req), request = String(b.text || '').trim().slice(0, 1200)
        if (!request) return json(res, 400, { ok: false, error: 'Напиши, что изменить на сайте.' })
        const key = process.env.ANTHROPIC_API_KEY
        if (!key) return json(res, 400, { ok: false, error: 'Для ИИ-редактора добавь ANTHROPIC_API_KEY в Render → Environment.' })
        try {
          const current = bot.getSiteConfig?.() || {}
          const model = process.env.AI_COMMAND_MODEL || 'claude-sonnet-5-5'
          const response = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
            body: JSON.stringify({
              model,
              max_tokens: 1800,
              system: 'Ты редактор сайта TFP WhatsApp Bot. Верни ровно один корректный JSON-объект без markdown и пояснений. Разрешённые поля: theme (bg,card,accent,text — HEX цвета формата #RRGGBB), texts (title,subtitle), labels (conn,resume,admin,chat), order (массив значений conn,resume,admin), extraButtons (массив объектов {text,url}, только https-ссылки). Не добавляй HTML, JS, CSS, скрипты или другие поля. Меняй только запрошенное; остальные параметры оставь без изменений. Текущая конфигурация: ' + JSON.stringify(current),
              messages: [{ role: 'user', content: request }]
            })
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) {
            const detail = data?.error?.message || ('HTTP ' + response.status)
            const e = new Error(detail); e.status = response.status; throw e
          }
          const rawText = (data.content || []).filter(x => x.type === 'text' || x.text).map(x => x.text || '').join('').trim()
          const raw = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
          let suggestion
          try { suggestion = JSON.parse(raw) } catch (_) {
            const a = raw.indexOf('{'), z = raw.lastIndexOf('}')
            if (a < 0 || z <= a) throw new Error('ИИ вернул ответ не в формате JSON. Попробуй сформулировать изменение короче.')
            suggestion = JSON.parse(raw.slice(a, z + 1))
          }
          if (!suggestion || typeof suggestion !== 'object' || Array.isArray(suggestion)) throw new Error('ИИ вернул пустые настройки сайта.')
          const merged = {
            theme: { ...(current.theme || {}), ...(suggestion.theme || {}) },
            texts: { ...(current.texts || {}), ...(suggestion.texts || {}) },
            labels: { ...(current.labels || {}), ...(suggestion.labels || {}) },
            order: suggestion.order || current.order,
            extraButtons: suggestion.extraButtons || current.extraButtons
          }
          const config = bot.updateSiteConfig(merged)
          return json(res, 200, { ok: true, config, message: 'ИИ применил изменения. Они уже опубликованы для всех посетителей.' })
        } catch (e) {
          let detail = String(e.message || e)
          if (e.status === 401) detail = 'Ключ Anthropic неверный или отключён. Создай новый ключ в Claude Console и замени ANTHROPIC_API_KEY в Render.'
          else if (e.status === 403) detail = 'У ключа нет доступа к API или аккаунт/рабочая область не разрешает запрос.'
          else if (e.status === 429) detail = 'Превышен лимит запросов или закончился доступный баланс API Anthropic.'
          else if (e.status === 400 && /credit|billing|balance/i.test(detail)) detail = 'На аккаунте Anthropic нет доступных API-кредитов. Проверь Billing в Claude Console.'
          return json(res, 200, { ok: false, error: 'ИИ не смог изменить сайт: ' + detail })
        }
      }
      return json(res, 404, { ok: false })
    }
    send(res, 404, 'Not found')
  } catch (e) {
    console.error('Ошибка сайта:', e?.message || e)
    try { json(res, 500, { ok: false, error: 'Ошибка сервера' }) } catch (_) {}
  }
})
setInterval(() => { const m = process.memoryUsage(); console.log(`Память: rss ${Math.round(m.rss / 1048576)} МБ, heap ${Math.round(m.heapUsed / 1048576)} МБ`) }, 5 * 60000).unref()
server.listen(PORT, '0.0.0.0', () => console.log('Сайт бота запущен на порту', PORT))

// Анти-сон: сервис сам заходит на свой адрес каждые 4 минуты (Hugging Face — SPACE_HOST, Render — RENDER_EXTERNAL_URL)
const SELF_URL = process.env.KEEP_ALIVE_URL || (process.env.SPACE_HOST ? 'https://' + process.env.SPACE_HOST : '') || process.env.RENDER_EXTERNAL_URL
if (SELF_URL && process.env.KEEP_ALIVE !== 'off') {
  const pingSelf = () => {
    try { const u = new URL('/health', SELF_URL); ;(u.protocol === 'https:' ? https : http).get(u, r => r.resume()).on('error', e => console.log('keep-alive:', e.message)).setTimeout(15000, function () { this.destroy() }) }
    catch (e) { console.log('keep-alive:', e.message) }
  }
  setInterval(pingSelf, 4 * 60 * 1000); setTimeout(pingSelf, 30 * 1000)
  console.log('Keep-alive включён →', SELF_URL)
}

// Бот подключается здесь. Файл бота: bot.js (как раньше) или bot_21.js — что лежит в репозитории.
for (const f of ['./bot.js', './bot_21.js']) {
  try { require.resolve(f) } catch (e) { continue }
  try { bot = require(f); console.log('Бот загружен из', f) } catch (e) { console.error('Бот не запустился:', e) }
  break
}
if (!bot) console.error('Файл бота не найден: положи bot.js (или bot_21.js) рядом с server.js')

// ---------- страница ----------
const PAGE = String.raw`<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>TFP WhatsApp Bot</title>
<style>
:root{--bg:#0c0e16;--card:#151827;--line:#272c45;--field:#0d0f19;--text:#f3f4fa;--muted:#9aa0b8;--accent:#6479ff;--warn:#ff5a36}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,Arial,sans-serif}
body{background:radial-gradient(ellipse 70% 260px at 50% 0,#1d2650 0,rgba(29,38,80,0) 100%),var(--bg);background-repeat:no-repeat;padding:calc(20px + env(safe-area-inset-top,0px)) 14px calc(30px + env(safe-area-inset-bottom,0px))}
.wrap{max-width:430px;margin:0 auto;display:flex;flex-direction:column}
.top{display:flex;gap:8px;align-items:center;margin:6px 0 30px}
.ci{width:50px;height:50px;flex:none;border-radius:16px;border:1px solid var(--line);background:rgba(21,24,39,.8);color:#fff;font-size:22px;cursor:pointer}
.tabs{flex:1;display:flex;gap:6px;padding:5px;background:rgba(21,24,39,.8);border:1px solid var(--line);border-radius:16px}
.tab{flex:1;border:0;border-radius:12px;padding:11px 2px;font:600 13.5px inherit;font-family:inherit;color:var(--muted);background:transparent;cursor:pointer}
.tab.on{background:#232949;color:#fff}
.tab.admin{color:var(--warn)}
.tab.admin.on{background:#2c1d27}
.card{background:var(--card);border:1px solid var(--line);border-radius:24px;padding:26px 22px;box-shadow:0 20px 60px rgba(0,0,0,.35)}
h1{font-size:28px;margin:4px 0 14px;letter-spacing:-.3px}
h2{font-size:18px;margin:0 0 10px}
p{color:var(--muted);line-height:1.5;margin:0 0 18px;font-size:16px}
label{display:block;color:var(--muted);margin:6px 0 10px;font-size:15px}
input,textarea{width:100%;background:var(--field);border:1.5px solid var(--line);border-radius:14px;color:var(--text);padding:16px;font:20px inherit;font-family:inherit;outline:0}
textarea{font-size:16px;min-height:110px;resize:vertical}
input:focus,textarea:focus{border-color:var(--accent)}
.btn{display:block;width:100%;margin-top:14px;border:0;border-radius:14px;padding:17px;background:var(--accent);color:#fff;font:800 18px inherit;font-family:inherit;cursor:pointer}
.btn:disabled{opacity:.55}
.btn.ghost{background:#232949}
.btn.danger{background:#5b2431}
.status{margin-top:18px;background:#111423;border:1px solid var(--line);border-radius:16px;padding:18px;min-height:96px}
.status small{display:block;color:var(--muted);letter-spacing:.4px;margin-bottom:10px;text-transform:uppercase;font-size:14px}
.status b{font-size:20px;line-height:1.3}
.code{font:800 34px ui-monospace,Menlo,monospace;letter-spacing:3px;margin:6px 0;color:#fff;word-break:break-all}
.hint{color:var(--muted);font-size:14.5px;line-height:1.6;margin-top:20px}
.row{display:flex;align-items:center;gap:8px}.dot{width:10px;height:10px;border-radius:50%;background:#666;flex:none}.dot.ok{background:#37d67a}.dot.bad{background:#ff5a5a}
.msg{margin-top:14px;font-size:15px;line-height:1.5;white-space:pre-wrap}.msg.ok{color:#5ee59a}.msg.err{color:#ff7b7b}
.sep{height:1px;background:var(--line);margin:22px 0}
.cmd{background:#111423;border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-top:8px;font-size:14px}.cmd b{color:#fff}.cmd span{color:var(--muted)}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.6);display:none;align-items:center;justify-content:center;padding:20px;z-index:40}.modal.on{display:flex}
.sheet{width:100%;max-width:420px;max-height:88vh;overflow-y:auto;background:var(--card);border:1px solid var(--line);border-radius:22px;padding:22px}
.hidden{display:none!important}
/* чат */
#chat{position:fixed;inset:0;z-index:30;background:var(--bg);display:none;flex-direction:column;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}
#chat.on{display:flex}
.chead{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--line);background:#121524}
.ib{width:42px;height:42px;border-radius:12px;border:0;background:#232949;color:#fff;font-size:18px;cursor:pointer;flex:none}
.ctitle{flex:1;min-width:0}.ctitle b{display:block;font-size:17px}.ctitle small{color:var(--muted);font-size:12.5px}
#authv{flex:1;overflow-y:auto;padding:24px 16px}
#authv .card{max-width:420px;margin:0 auto}
#roomv{flex:1;display:flex;flex-direction:column;min-height:0}
#msgs{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
.m{display:flex;gap:8px;align-items:flex-start}
.av{width:36px;height:36px;border-radius:50%;background:#2a3158;flex:none;display:flex;align-items:center;justify-content:center;font-weight:700;overflow:hidden;cursor:pointer;color:#fff}
.av img{width:100%;height:100%;object-fit:cover}
.bub{background:#1a1f33;border:1px solid var(--line);border-radius:16px;padding:8px 12px;min-width:0;max-width:calc(100% - 46px)}
.m.me .bub{background:#26305c}
.m.bot .bub{background:#17262b;border-color:#25444d}
.nm{font-size:13px;font-weight:700;color:#aab4ff;cursor:pointer}.nm small{color:var(--muted);font-weight:400}
.tx{white-space:pre-wrap;word-break:break-word;font-size:15.5px;line-height:1.4;margin-top:2px}
.tx img{max-width:100%;border-radius:10px;display:block;margin-top:6px}
.tx .qt{display:block;border-left:3px solid #4a5290;padding-left:8px;color:#c9cdea}
.rp{border-left:3px solid var(--accent);padding:2px 8px;margin:2px 0 4px;color:var(--muted);font-size:13px}
.tm{color:var(--muted);font-size:11.5px;margin-top:3px}
.acts{display:none;gap:6px;margin-top:6px}.m.sel .acts{display:flex}
.acts button{background:#232949;border:0;color:#fff;border-radius:10px;padding:6px 10px;font-size:13px;cursor:pointer}
#rbar{display:none;padding:6px 14px;background:#161a2c;border-top:1px solid var(--line);color:var(--muted);font-size:13px;align-items:center;justify-content:space-between;gap:8px}
#rbar.on{display:flex}
.cin{display:flex;gap:8px;padding:10px 12px;border-top:1px solid var(--line);background:#121524}
.cin input{font-size:16px;padding:12px 14px;border-radius:14px}
.cin button{width:54px;border:0;border-radius:14px;background:var(--accent);color:#fff;font-size:20px;cursor:pointer}
#cerr{color:#ff7b7b;font-size:13px;padding:0 14px 6px;min-height:0}
.pav{width:84px;height:84px;border-radius:50%;background:#2a3158;margin:0 auto 10px;display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:700;overflow:hidden}
.pav img{width:100%;height:100%;object-fit:cover}
.pn{text-align:center;font-size:22px;font-weight:800}.pu{text-align:center;color:var(--muted);margin-bottom:12px}
.stats{display:flex;gap:8px;margin:10px 0}.stats div{flex:1;background:#111423;border:1px solid var(--line);border-radius:12px;padding:10px;text-align:center;font-size:13px;color:var(--muted)}.stats b{display:block;color:#fff;font-size:17px;margin-top:2px}
.gift{display:flex;justify-content:space-between;gap:8px;background:#111423;border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-top:8px;font-size:14.5px}.gift span{color:var(--muted);font-size:13px;display:block}
.fld{margin-top:12px}.fld input{font-size:16px;padding:13px}
</style></head><body><div class="wrap">
<div class="top">
  <button class="ci" id="chatIcon" title="Чат">💬</button>
  <div class="tabs">
    <button class="tab on" data-t="conn">Подключение</button>
    <button class="tab" data-t="resume">Возобновить</button>
    <button class="tab admin" data-t="admin">Админ панель</button>
  </div>
</div>

<section id="conn" class="card">
  <h1>🤖 TFP WhatsApp Bot</h1>
  <p>Панель подключения главного номера WhatsApp.</p>
  <label for="phone">Номер телефона с кодом страны</label>
  <input id="phone" inputmode="numeric" autocomplete="tel" placeholder="77001234567">
  <input id="pkey" type="password" placeholder="Пароль (PAIR_KEY)" class="hidden" style="margin-top:10px">
  <button class="btn" id="getCode">Получить код привязки</button>
  <button class="btn ghost" id="getAnotherCode">Получить другой код</button>
  <div class="status"><small>Состояние бота</small><b id="st">Загрузка…</b><div class="code hidden" id="code"></div><div id="stSub" class="hint" style="margin:6px 0 0"></div></div>
  <div class="hint">На телефоне открой WhatsApp → Настройки → Связанные устройства → Привязать устройство → Привязать по номеру телефона и введи код. Никому не отправляй код привязки.</div>
  <button class="btn ghost hidden" id="botToggle" style="margin-top:12px" title="Отключить бота только для себя">🤖 Отключить бота для себя</button>
  <div class="msg" id="botToggleMsg"></div>
</section>

<section id="resume" class="card hidden">
  <h1>♻️ Возобновить бота</h1>
  <p>Если бот перестал работать — нажми кнопку, и он снова встанет.</p>
  <div class="status"><small>Состояние бота</small><div class="row"><span class="dot" id="rdot"></span><b id="rst">Проверяю…</b></div></div>
  <button class="btn" id="resumeBtn">Возобновить</button>
  <div class="msg" id="rmsg"></div>
</section>

<section id="admin" class="card hidden">
  <div id="login">
    <h1>🔐 Админ панель</h1>
    <p>Введи пароль, чтобы войти.</p>
    <input id="pw" type="password" placeholder="Пароль" autocomplete="current-password">
    <button class="btn" id="loginBtn">Войти</button>
    <div class="msg err" id="lmsg"></div>
  </div>
  <div id="panel" class="hidden">
    <h1>🛠 Админ панель</h1>
    <h2>🗄 База данных</h2>
    <p style="margin-bottom:6px">Снимок обновляется каждую минуту.<br><span id="dbinfo">…</span></p>
    <button class="btn ghost" id="dbBtn" style="margin-top:6px">Скачать базу данных</button>
    <input id="dbFile" type="file" accept=".json,application/json" class="hidden">
    <button class="btn" id="dbUploadBtn" style="margin-top:8px">Загрузить БД</button>
    <div class="msg" id="dbUploadMsg"></div>
    <div class="sep"></div>
    <h2>1. Добавить команду (ИИ)</h2>
    <p style="margin-bottom:10px">Опиши словами, что добавить или изменить — ИИ поймёт смысл и обновит команду.</p>
    <textarea id="aiText" placeholder="Например: добавь команду :удача, которая отвечает случайным числом от 1 до 100"></textarea>
    <button class="btn" id="aiBtn">Отправить ИИ</button>
    <div class="msg" id="aiMsg"></div>
    <div id="cmdList"></div>
    <div class="sep"></div>
    <h2>2. Изменить сайт для всех</h2>
    <p style="margin-bottom:10px">ИИ меняет оформление по твоему описанию. Ниже можно вручную менять цвета, тексты, порядок блоков и добавлять кнопки-ссылки.</p>
    <textarea id="siteAiText" placeholder="Например: сделай фон чёрным, акцент фиолетовым, название поменяй на TFP Premium"></textarea>
    <button class="btn" id="siteAiBtn">✨ Изменить сайт через ИИ</button>
    <div class="msg" id="siteAiMsg"></div>
    <div class="fld"><label>Название сайта</label><input id="siteTitle" maxlength="100"></div>
    <div class="fld"><label>Описание</label><input id="siteSubtitle" maxlength="100"></div>
    <div class="fld"><label>Текст кнопки «Подключение»</label><input id="siteLabelConn" maxlength="32"></div>
    <div class="fld"><label>Текст кнопки «Возобновить»</label><input id="siteLabelResume" maxlength="32"></div>
    <div class="fld"><label>Текст кнопки «Админ панель»</label><input id="siteLabelAdmin" maxlength="32"></div>
    <div class="grid" style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px">
      <div><label>Фон</label><input id="siteBg" type="color" style="height:52px;padding:5px"></div>
      <div><label>Карточки</label><input id="siteCard" type="color" style="height:52px;padding:5px"></div>
      <div><label>Акцент</label><input id="siteAccent" type="color" style="height:52px;padding:5px"></div>
      <div><label>Текст</label><input id="siteText" type="color" style="height:52px;padding:5px"></div>
    </div>
    <h2 style="margin-top:18px">Порядок блоков — перетаскивай</h2>
    <div id="siteOrder" class="cmd"></div>
    <h2 style="margin-top:18px">Добавить кнопку-ссылку</h2>
    <div class="fld"><input id="siteBtnText" placeholder="Текст кнопки"></div>
    <div class="fld"><input id="siteBtnUrl" placeholder="https://example.com"></div>
    <button class="btn ghost" id="siteAddBtn">＋ Добавить кнопку</button>
    <div id="siteExtraButtons"></div>
    <button class="btn" id="siteSaveBtn">💾 Опубликовать изменения для всех</button>
    <div class="msg" id="siteSaveMsg"></div>
    <div class="sep"></div>
    <h2>3. Подключённые боты</h2>
    <button class="btn ghost" id="botsBtn" style="margin-top:6px">Посмотреть всех онлайн ботов</button>
    <div class="sep"></div>
    <h2>4. Главный бот</h2>
    <p style="margin-bottom:6px">Пока главный бот переподключается, главным временно становится случайный онлайн-бот. Когда главный подключится — статус вернётся ему.</p>
    <div class="status" style="min-height:0"><small>Состояние</small><div class="row"><span class="dot" id="mdot"></span><b id="mst">…</b></div><div class="hint" id="mact" style="margin:8px 0 0"></div><div class="code hidden" id="mcode"></div><div class="hint hidden" id="mhint" style="margin:6px 0 0">WhatsApp → Настройки → Связанные устройства → Привязать устройство → Привязать по номеру телефона → введи код.</div></div>
    <button class="btn danger" id="reBtn">Переподключить главного бота</button>
    <div class="msg" id="reMsg"></div>
  </div>
</div>
</section>
</div>

<div class="modal" id="modal"><div class="sheet"><h2 id="mTitle">Боты</h2><div id="mBody"></div><button class="btn ghost" id="mClose">Закрыть</button></div></div>

<!-- ЧАТ -->
<div id="chat">
  <div class="chead">
    <button class="ib" id="cx" title="Выйти из чата">✕</button>
    <div class="ctitle"><b>💬 Общий чат</b><small id="csub">…</small></div>
    <button class="ib hidden" id="clock" title="Закрыть / открыть чат">🔓</button>
    <button class="ib hidden" id="cset" title="Настройки профиля">⚙️</button>
  </div>
  <div id="authv" class="hidden">
    <div class="card">
      <h1 id="aTitle">Вход в чат</h1>
      <p id="aSub">Войди, чтобы писать в общем чате с ботом. Баланс общий с WhatsApp.</p>
      <div class="fld" id="aNickW" style="display:none"><label>Ник (как тебя видят)</label><input id="aNick" maxlength="24" placeholder="Например: Вася"></div>
      <div class="fld"><label>Юз (уникальный, как @bot)</label><input id="aUser" maxlength="21" autocapitalize="off" autocomplete="username" placeholder="@bot"></div>
      <div class="fld"><label>Пароль</label><input id="aPass" type="password" autocomplete="current-password" placeholder="пароль: 12345"></div>
      <button class="btn" id="aGo">Войти</button>
      <button class="btn ghost" id="aSwap">Нет аккаунта? Зарегистрироваться</button>
      <div class="msg err" id="aErr"></div>
    </div>
  </div>
  <div id="roomv" class="hidden">
    <div id="msgs"></div>
    <div id="cerr"></div>
    <div id="rbar"><span id="rtxt"></span><button class="ib" id="rx" style="width:32px;height:32px;font-size:14px">✕</button></div>
    <div class="cin"><input id="cin" maxlength="500" placeholder="Сообщение или команда, например :меню"><button id="csend">➤</button></div>
  </div>
</div>
<div class="modal" id="pmodal" style="z-index:50"><div class="sheet" id="pbody"></div></div>

<script>
const SITE_CONFIG = __SITE_CONFIG__;
const $ = id => document.getElementById(id)
const api = async (path, body) => {
  const r = await fetch(path, body === undefined ? { credentials: 'same-origin' } : { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  let j = {}; try { j = await r.json() } catch (e) {}
  return { status: r.status, ...j }
}

function applySiteConfig(c) {
  if (!c) return
  const root = document.documentElement, t = c.theme || {}
  if (t.bg) root.style.setProperty('--bg', t.bg)
  if (t.card) root.style.setProperty('--card', t.card)
  if (t.accent) root.style.setProperty('--accent', t.accent)
  if (t.text) root.style.setProperty('--text', t.text)
  if (c.texts?.title) $('conn').querySelector('h1').textContent = c.texts.title
  if (c.texts?.subtitle) $('conn').querySelector('p').textContent = c.texts.subtitle
  const labels = c.labels || {}
  document.querySelector('[data-t="conn"]').textContent = labels.conn || 'Подключение'
  document.querySelector('[data-t="resume"]').textContent = labels.resume || 'Возобновить'
  document.querySelector('[data-t="admin"]').textContent = labels.admin || 'Админ панель'
  $('chatIcon').textContent = labels.chat || '💬'
  const order = c.order || ['conn','resume','admin']
  const tabs = document.querySelector('.tabs')
  order.forEach((id, i) => {
    const el = $(id); if (el) el.style.order = String(i + 1)
    const tabButton = document.querySelector('[data-t="' + id + '"]')
    if (tabs && tabButton) tabs.append(tabButton)
  })
  const top = document.querySelector('.top'); if (top) top.style.order = '0'
  let extras = $('customSiteButtons')
  if (!extras) { extras = document.createElement('div'); extras.id = 'customSiteButtons'; extras.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin:-16px 0 18px'; $('conn').parentNode.insertBefore(extras, $('conn')) }
  extras.textContent = ''
  for (const b of (c.extraButtons || [])) {
    const a = document.createElement('a'); a.href = b.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = b.text
    a.className = 'btn ghost'; a.style.cssText = 'width:auto;display:inline-block;margin:0;padding:10px 14px;text-decoration:none;font-size:14px'
    extras.append(a)
  }
}
applySiteConfig(SITE_CONFIG)
let siteDraft = null
function renderSiteEditor(c) {
  siteDraft = JSON.parse(JSON.stringify(c || SITE_CONFIG))
  $('siteTitle').value = siteDraft.texts?.title || ''
  $('siteSubtitle').value = siteDraft.texts?.subtitle || ''
  $('siteLabelConn').value = siteDraft.labels?.conn || 'Подключение'
  $('siteLabelResume').value = siteDraft.labels?.resume || 'Возобновить'
  $('siteLabelAdmin').value = siteDraft.labels?.admin || 'Админ панель'
  $('siteBg').value = siteDraft.theme?.bg || '#0c0e16'
  $('siteCard').value = siteDraft.theme?.card || '#151827'
  $('siteAccent').value = siteDraft.theme?.accent || '#6479ff'
  $('siteText').value = siteDraft.theme?.text || '#f3f4fa'
  renderSiteOrderOnly()
  renderExtraButtons()
}
function renderSiteOrderOnly() {
  const names = { conn: 'Подключение', resume: 'Возобновить', admin: 'Админ-панель' }, box = $('siteOrder')
  box.textContent = ''
  for (const id of siteDraft.order) {
    const item = document.createElement('div'); item.className='cmd'; item.draggable=true; item.dataset.id=id
    item.style.cssText='display:flex;align-items:center;gap:8px;cursor:grab'
    const title=document.createElement('span'); title.textContent='☰  '+names[id]; title.style.flex='1'
    const move=(delta)=>{const a=siteDraft.order.indexOf(id),b=a+delta;if(b<0||b>=siteDraft.order.length)return;[siteDraft.order[a],siteDraft.order[b]]=[siteDraft.order[b],siteDraft.order[a]];renderSiteOrderOnly()}
    const up=document.createElement('button');up.textContent='↑';up.title='Выше';up.style.cssText='background:#232949;color:white;border:0;border-radius:8px;padding:7px 12px';up.onclick=()=>move(-1)
    const down=document.createElement('button');down.textContent='↓';down.title='Ниже';down.style.cssText='background:#232949;color:white;border:0;border-radius:8px;padding:7px 12px';down.onclick=()=>move(1)
    item.append(title,up,down)
    item.ondragstart=e=>{e.dataTransfer.setData('text/plain',id);item.style.opacity='.45'}
    item.ondragend=()=>item.style.opacity='1'
    item.ondragover=e=>e.preventDefault()
    item.ondrop=e=>{e.preventDefault();const from=e.dataTransfer.getData('text/plain'),a=siteDraft.order.indexOf(from),b=siteDraft.order.indexOf(id);if(a<0||b<0)return;siteDraft.order.splice(a,1);siteDraft.order.splice(b,0,from);renderSiteOrderOnly()}
    box.append(item)
  }
}
function renderExtraButtons() {
  const box = $('siteExtraButtons'); box.textContent = ''
  ;(siteDraft.extraButtons || []).forEach((b, i) => { const row = document.createElement('div'); row.className='cmd'; const label=document.createElement('span'); label.textContent=b.text+' — '+b.url; const del=document.createElement('button'); del.textContent='Удалить'; del.style.cssText='float:right;background:#5b2431;color:white;border:0;border-radius:8px;padding:5px 8px'; del.onclick=()=>{siteDraft.extraButtons.splice(i,1);renderExtraButtons()}; row.append(label,del); box.append(row) })
}
async function loadSiteEditor() { const r=await api('/api/admin/site-config'); if(r.ok) renderSiteEditor(r.config) }
let tab = 'conn'
document.querySelectorAll('.tab').forEach(b => b.onclick = () => {
  tab = b.dataset.t
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('on', x === b))
  for (const id of ['conn', 'resume', 'admin']) $(id).classList.toggle('hidden', id !== tab)
  poll()
})

// ----- подключение -----
const STATUS = { need_phone: 'Ожидает номер телефона', starting: 'Запускаюсь…', requesting: 'Запрашиваю код у WhatsApp…', code_ready: 'Код готов — введи его в WhatsApp', linking: 'Привязываю аккаунт…', connecting: 'Подключаюсь к WhatsApp…', connected: '✅ Бот подключён и работает', error: 'Ошибка' }
async function poll() {
  try {
    const s = await api('/api/state'); if (!s.pair) return
    const p = s.pair; $('pkey').classList.toggle('hidden', !s.needKey)
    $('st').textContent = STATUS[p.status] || p.status
    const codeEl = $('code')
    if (p.code) { codeEl.textContent = p.code; codeEl.classList.remove('hidden') } else codeEl.classList.add('hidden')
    $('stSub').textContent = p.status === 'error' && p.error ? p.error : p.status === 'code_ready' && p.ageSec != null ? 'Код получен ' + p.ageSec + ' сек назад. Номер: ' + (p.phone || '') : ''
    const on = !!s.mainOnline
    $('rdot').className = 'dot ' + (on ? 'ok' : 'bad'); $('rst').textContent = on ? 'Бот работает' : 'Бот не в сети'
  } catch (e) {}
}
setInterval(poll, 2000); poll()
async function requestPairCode(buttonId, endpoint, loadingText) {
  const b = $(buttonId), oldText = b.textContent
  b.disabled = true; b.textContent = loadingText
  try {
    const r = await api(endpoint, { phone: $('phone').value, key: $('pkey').value })
    if (!r.ok) { $('st').textContent = 'Ошибка'; $('stSub').textContent = r.error || 'Не получилось' }
    else { $('st').textContent = 'Запрашиваю новый код…'; $('stSub').textContent = 'Подожди несколько секунд, код появится здесь.'; poll() }
  } catch (e) { $('st').textContent = 'Ошибка'; $('stSub').textContent = e.message || 'Не удалось связаться с сервером.' }
  finally { b.disabled = false; b.textContent = oldText }
}
$('getCode').onclick = () => requestPairCode('getCode', '/api/pair', 'Запрашиваю…')
$('getAnotherCode').onclick = () => requestPairCode('getAnotherCode', '/api/pair/new', 'Получаю другой код…')

// ----- возобновить -----
$('resumeBtn').onclick = async () => {
  const b = $('resumeBtn'), m = $('rmsg'); b.disabled = true; m.className = 'msg'; m.textContent = 'Поднимаю бота… это может занять до минуты'
  const r = await api('/api/resume', {})
  b.disabled = false
  if (r.ok) { m.className = 'msg ok'; m.textContent = r.message || 'Готово ✅' } else { m.className = 'msg err'; m.textContent = r.error || 'Не получилось' }
  poll()
}

// ----- админ-панель -----
async function showPanel() { $('login').classList.add('hidden'); $('panel').classList.remove('hidden'); loadDbInfo(); loadCmds(); mainState(); loadSiteEditor() }
async function loadDbInfo() {
  const r = await api('/api/admin/dbinfo'); if (!r.at) return
  $('dbinfo').textContent = 'Снимок от ' + new Date(r.at).toLocaleTimeString() + ' · ' + Math.round((r.bytes || 0) / 1024) + ' КБ'
}
async function loadCmds() {
  const r = await api('/api/admin/commands'); const box = $('cmdList'); box.textContent = ''
  for (const c of (r.commands || [])) {
    const d = document.createElement('div'); d.className = 'cmd'
    const b = document.createElement('b'); b.textContent = ':' + c.name
    const s = document.createElement('span'); s.textContent = ' — ' + (c.description || c.responses[0] || '')
    d.append(b, s); box.append(d)
  }
}
async function mainState() {
  if (tab !== 'admin' || $('panel').classList.contains('hidden')) return
  const r = await api('/api/admin/mainstate'); if (r.mainOnline === undefined) return
  $('mdot').className = 'dot ' + (r.mainOnline ? 'ok' : 'bad')
  $('mst').textContent = r.mainOnline ? 'Главный бот онлайн' : (STATUS[r.status] || 'Главный бот не в сети')
  $('mact').textContent = r.acting ? 'Временно главный: ' + r.acting + (r.actingOnline ? '' : ' (не в сети)') : ''
  const show = !!r.code && !r.mainOnline
  $('mcode').classList.toggle('hidden', !show); $('mhint').classList.toggle('hidden', !show); $('mcode').textContent = r.code || ''
}
setInterval(() => { if (tab === 'admin' && !$('panel').classList.contains('hidden')) { mainState(); loadDbInfo() } }, 3000)
api('/api/admin/commands').then(r => { if (r.commands) showPanel() })
$('loginBtn').onclick = async () => {
  const r = await api('/api/admin/login', { password: $('pw').value })
  if (r.ok) { $('lmsg').textContent = ''; $('pw').value = ''; showPanel() } else $('lmsg').textContent = r.error || 'Ошибка'
}
$('pw').addEventListener('keydown', e => { if (e.key === 'Enter') $('loginBtn').click() })
$('dbBtn').onclick = () => { location.href = '/api/admin/db' }
$('dbUploadBtn').onclick = () => $('dbFile').click()
$('dbFile').onchange = async () => {
  const file = $('dbFile').files?.[0]; if (!file) return
  const msg = $('dbUploadMsg'), btn = $('dbUploadBtn')
  if (!file.name.toLowerCase().endsWith('.json')) { msg.className='msg err'; msg.textContent='Выбери JSON-файл базы данных.'; $('dbFile').value=''; return }
  if (file.size > 15 * 1024 * 1024) { msg.className='msg err'; msg.textContent='Файл слишком большой. Максимум 15 МБ.'; $('dbFile').value=''; return }
  if (!confirm('Восстановить базу из выбранного файла? Текущая база будет заменена. Перед заменой сервер создаст резервную копию.')) { $('dbFile').value=''; return }
  btn.disabled=true; msg.className='msg'; msg.textContent='Загружаю и проверяю базу…'
  try {
    const data = await new Promise((resolve,reject)=>{ const fr=new FileReader(); fr.onload=()=>resolve(String(fr.result).split(',')[1]||''); fr.onerror=()=>reject(new Error('Не удалось прочитать файл.')); fr.readAsDataURL(file) })
    const r=await api('/api/admin/db',{data})
    if(!r.ok){msg.className='msg err';msg.textContent=r.error||'Не удалось восстановить базу.'}
    else {msg.className='msg ok';msg.textContent=r.message||'База успешно восстановлена.';loadDbInfo()}
  } catch(e) { msg.className='msg err'; msg.textContent=e.message||'Ошибка загрузки.' }
  finally { btn.disabled=false; $('dbFile').value='' }
}
$('aiBtn').onclick = async () => {
  const text = $('aiText').value.trim(); if (!text) return
  const b = $('aiBtn'), m = $('aiMsg'); b.disabled = true; m.className = 'msg'; m.textContent = 'ИИ думает…'
  const r = await api('/api/admin/ai', { text })
  b.disabled = false
  if (r.status === 401) { m.className = 'msg err'; m.textContent = 'Сессия закончилась — войди снова.'; return }
  if (!r.ok) { m.className = 'msg err'; m.textContent = r.error || 'Ошибка'; return }
  m.className = 'msg ok'; m.textContent = [r.say, ...(r.changes || [])].filter(Boolean).join('\n')
  loadCmds()
}
$('siteAiBtn').onclick = async () => {
  const text=$('siteAiText').value.trim(); if(!text) return
  const b=$('siteAiBtn'),m=$('siteAiMsg'); b.disabled=true; m.className='msg'; m.textContent='ИИ редактирует сайт…'
  const r=await api('/api/admin/site-ai',{text}); b.disabled=false
  if(!r.ok){m.className='msg err';m.textContent=r.error||'Ошибка ИИ';return}
  renderSiteEditor(r.config); applySiteConfig(r.config); m.className='msg ok';m.textContent=r.message||'Изменения применены.'
}
$('siteAddBtn').onclick = () => {
  const text=$('siteBtnText').value.trim(), url=$('siteBtnUrl').value.trim()
  if(!text || !/^https:\/\//i.test(url)){ $('siteSaveMsg').className='msg err'; $('siteSaveMsg').textContent='Укажи текст и ссылку, начинающуюся с https://'; return }
  siteDraft=siteDraft||JSON.parse(JSON.stringify(SITE_CONFIG)); siteDraft.extraButtons=siteDraft.extraButtons||[]
  if(siteDraft.extraButtons.length>=5){$('siteSaveMsg').textContent='Можно добавить максимум 5 кнопок.';return}
  siteDraft.extraButtons.push({text,url}); $('siteBtnText').value=''; $('siteBtnUrl').value=''; renderExtraButtons()
}
$('siteSaveBtn').onclick = async () => {
  if(!siteDraft) return
  siteDraft.texts={title:$('siteTitle').value,subtitle:$('siteSubtitle').value}
  siteDraft.labels={...(siteDraft.labels||{}),conn:$('siteLabelConn').value,resume:$('siteLabelResume').value,admin:$('siteLabelAdmin').value}
  siteDraft.theme={bg:$('siteBg').value,card:$('siteCard').value,accent:$('siteAccent').value,text:$('siteText').value}
  const r=await api('/api/admin/site-config',{config:siteDraft})
  const m=$('siteSaveMsg'); m.className='msg '+(r.ok?'ok':'err'); m.textContent=r.ok?'Опубликовано для всех посетителей сайта ✅':(r.error||'Не получилось сохранить')
  if(r.ok){siteDraft=r.config;applySiteConfig(r.config)}
}
$('botsBtn').onclick = async () => {
  const r = await api('/api/admin/bots')
  $('mTitle').textContent = 'Подключённые боты'
  const body = $('mBody'); body.textContent = ''
  const sum = document.createElement('p'); sum.textContent = 'Подключено: ' + (r.total || 0) + ' · онлайн: ' + (r.online || 0); body.append(sum)
  for (const x of (r.bots || [])) {
    const row = document.createElement('div'); row.className = 'row cmd'
    const dot = document.createElement('span'); dot.className = 'dot ' + (x.online ? 'ok' : 'bad')
    const t = document.createElement('span'); t.style.color = '#fff'; t.textContent = x.name + (x.online ? ' — онлайн' : ' — не в сети')
    row.append(dot, t); body.append(row)
  }
  $('modal').classList.add('on')
}
$('mClose').onclick = () => $('modal').classList.remove('on')
$('reBtn').onclick = async () => {
  const b = $('reBtn'), m = $('reMsg'); b.disabled = true; m.className = 'msg'; m.textContent = 'Переподключаю… подожди до минуты'
  let r = await api('/api/admin/reconnect', { force: false })
  if (r.needConfirm) {
    if (!confirm(r.error)) { b.disabled = false; m.textContent = ''; return }
    r = await api('/api/admin/reconnect', { force: true })
  }
  b.disabled = false
  if (r.status === 401) { m.className = 'msg err'; m.textContent = 'Сессия закончилась — войди снова.'; return }
  m.className = 'msg ' + (r.ok ? 'ok' : 'err')
  m.textContent = (r.message || r.error || '') + (r.acting ? '\nВременно главный: ' + r.acting : '')
  mainState()
}

// ----- ЧАТ -----
const CH = { me: null, on: false, after: 0, ds: 0, busy: false, reply: null, closed: false, timer: null, mode: 'login', avv: Date.now() }
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
function fmt(s) {
  let t = esc(s)
  t = t.replace(/(^|\n)&gt; ?([^\n]*)/g, '$1<span class="qt">$2</span>')
  t = t.replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s.,!?)])/g, '$1<i>$2</i>').replace(/~([^~\n]+)~/g, '<s>$1</s>')
  return t
}
const hm = t => { const d = new Date(t); return d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0') }
function avatarEl(uid, name, has, bot) {
  const a = document.createElement('div'); a.className = 'av'
  if (bot) a.textContent = '🤖'
  else if (has) { const i = document.createElement('img'); i.src = '/api/chat/avatar/' + uid + '?v=' + CH.avv; a.append(i) }
  else a.textContent = (name || '?').trim().charAt(0).toUpperCase()
  return a
}
function showAuth() {
  CH.me = null; clearInterval(CH.timer)
  $('roomv').classList.add('hidden'); $('authv').classList.remove('hidden'); $('cset').classList.add('hidden'); $('clock').classList.add('hidden'); $('botToggle').classList.remove('hidden'); $('botToggle').textContent='🔐 Войти в чат, чтобы отключить бота'
  $('csub').textContent = 'нужен аккаунт'; setMode(CH.mode)
}
function setMode(m) {
  CH.mode = m; const reg = m === 'reg'
  $('aTitle').textContent = reg ? 'Регистрация' : 'Вход в чат'
  $('aNickW').style.display = reg ? '' : 'none'
  $('aGo').textContent = reg ? 'Создать аккаунт' : 'Войти'
  $('aSwap').textContent = reg ? 'Уже есть аккаунт? Войти' : 'Нет аккаунта? Зарегистрироваться'
  $('aSub').textContent = reg ? 'Придумай юз (как @bot) и пароль. Один юз — один человек, повторяться юзы не могут.' : 'Войди, чтобы писать в общем чате с ботом. Баланс общий с WhatsApp.'
  $('aErr').textContent = ''
}
$('aSwap').onclick = () => setMode(CH.mode === 'reg' ? 'login' : 'reg')
$('aGo').onclick = async () => {
  const b = $('aGo'); b.disabled = true; $('aErr').textContent = ''
  const body = { username: $('aUser').value, password: $('aPass').value }
  if (CH.mode === 'reg') body.nick = $('aNick').value
  const r = await api('/api/chat/' + (CH.mode === 'reg' ? 'register' : 'login'), body)
  b.disabled = false
  if (!r.ok) { $('aErr').textContent = r.error || 'Не получилось'; return }
  $('aPass').value = ''; enterRoom(r.me)
}
$('aPass').addEventListener('keydown', e => { if (e.key === 'Enter') $('aGo').click() })
function enterRoom(me) {
  CH.me = me; CH.after = 0; CH.ds = 0; CH.avv = Date.now(); $('msgs').textContent = ''
  $('authv').classList.add('hidden'); $('roomv').classList.remove('hidden'); $('cset').classList.remove('hidden'); $('botToggle').classList.remove('hidden'); $('botToggle').textContent=me.botDisabled?'🚫 Включить бота для себя':'🤖 Отключить бота для себя'; $('botToggle').title=me.botDisabled?'Включить бота для себя':'Отключить бота только для себя'
  $('clock').classList.toggle('hidden', !me.admin)
  clearInterval(CH.timer); chatPoll(); CH.timer = setInterval(chatPoll, 1500)
}
async function openChat() {
  CH.on = true; $('chat').classList.add('on')
  const r = await api('/api/chat/me')
  if (r.ok) enterRoom(r.me); else showAuth()
}
$('chatIcon').onclick = openChat
$('cx').onclick = () => { CH.on = false; $('chat').classList.remove('on'); clearInterval(CH.timer) }
function renderMsg(m) {
  const mine = CH.me && m.uid === CH.me.uid
  const w = document.createElement('div'); w.className = 'm' + (mine ? ' me' : '') + (m.bot ? ' bot' : ''); w.dataset.id = m.id
  w.append(Object.assign(avatarEl(m.uid, m.name, m.av, m.bot), { onclick: e => { e.stopPropagation(); openProfile(m.uid) } }))
  const bub = document.createElement('div'); bub.className = 'bub'
  const nm = document.createElement('div'); nm.className = 'nm'
  nm.append(document.createTextNode(m.name + (m.bot ? ' ✅' : '') + (m.adm ? ' 👑' : '') + ' '))
  const sm = document.createElement('small'); sm.textContent = '@' + (m.user || ''); nm.append(sm)
  nm.onclick = e => { e.stopPropagation(); openProfile(m.uid) }
  bub.append(nm)
  if (m.reply) { const rp = document.createElement('div'); rp.className = 'rp'; rp.textContent = m.reply.name + ': ' + m.reply.text; bub.append(rp) }
  const tx = document.createElement('div'); tx.className = 'tx'; tx.innerHTML = (m.priv ? '🔒 ' : '') + fmt(m.text || '')
  if (m.img) { const im = document.createElement('img'); im.src = m.img; im.loading = 'lazy'; im.onerror = () => im.remove(); tx.append(im) }
  bub.append(tx)
  const tm = document.createElement('div'); tm.className = 'tm'; tm.textContent = hm(m.t) + (m.priv ? ' · только тебе' : ''); bub.append(tm)
  const acts = document.createElement('div'); acts.className = 'acts'
  const rb = document.createElement('button'); rb.textContent = '↩ Ответить'; rb.onclick = e => { e.stopPropagation(); setReply(m); w.classList.remove('sel') }
  acts.append(rb)
  if (CH.me && CH.me.admin && !m.priv) { const db = document.createElement('button'); db.textContent = '🗑 Удалить'; db.onclick = async e => { e.stopPropagation(); await api('/api/chat/admin', { action: 'delete', id: m.id }) }; acts.append(db) }
  bub.append(acts); w.append(bub)
  w.onclick = () => { const was = w.classList.contains('sel'); document.querySelectorAll('.m.sel').forEach(x => x.classList.remove('sel')); if (!was) w.classList.add('sel') }
  return w
}
function setReply(m) {
  CH.reply = m ? m.id : null
  $('rbar').classList.toggle('on', !!m)
  if (m) $('rtxt').textContent = '↩ ' + m.name + ': ' + String(m.text || '').slice(0, 50)
  $('cin').focus()
}
$('rx').onclick = () => setReply(null)
async function chatPoll() {
  if (!CH.on || CH.busy || !CH.me) return
  CH.busy = true
  try {
    const r = await api('/api/chat/poll?after=' + CH.after + '&ds=' + CH.ds)
    if (r.status === 401) { showAuth(); return }
    if (!r.ok) return
    CH.me = r.me; CH.closed = r.closed; CH.ds = r.ds; $('botToggle').textContent=r.me.botDisabled?'🚫 Включить бота для себя':'🤖 Отключить бота для себя'; $('botToggle').title=r.me.botDisabled?'Включить бота для себя':'Отключить бота только для себя'
    $('csub').textContent = 'онлайн: ' + r.online + ' · бот ' + (r.botOnline ? 'в сети' : 'не в сети') + (r.closed ? ' · 🔒 чат закрыт' : '')
    $('clock').textContent = r.closed ? '🔒' : '🔓'
    $('cin').disabled = r.closed && !r.me.admin; $('cin').placeholder = r.closed && !r.me.admin ? 'Чат закрыт админом' : 'Сообщение или команда, например :меню'
    const box = $('msgs'), near = box.scrollHeight - box.scrollTop - box.clientHeight < 140
    for (const id of r.dels || []) { const el = box.querySelector('[data-id="' + id + '"]'); if (el) el.remove() }
    for (const m of r.msgs || []) { if (m.id > CH.after) CH.after = m.id; if (!box.querySelector('[data-id="' + m.id + '"]')) box.append(renderMsg(m)) }
    while (box.children.length > 200) box.firstChild.remove()
    if (near || !box.dataset.init) { box.scrollTop = box.scrollHeight; box.dataset.init = 1 }
  } catch (e) {} finally { CH.busy = false }
}
async function chatSend() {
  const inp = $('cin'), text = inp.value.trim(); if (!text) return
  inp.value = ''; $('cerr').textContent = ''
  const r = await api('/api/chat/send', { text, reply: CH.reply })
  if (!r.ok) { $('cerr').textContent = r.error || 'Не отправилось'; if (r.status === 401) showAuth(); inp.value = text; return }
  setReply(null); chatPoll()
}
$('csend').onclick = chatSend
$('cin').addEventListener('keydown', e => { if (e.key === 'Enter') chatSend() })
$('clock').onclick = async () => { await api('/api/chat/admin', { action: CH.closed ? 'open' : 'close' }); chatPoll() }
$('botToggle').onclick = async () => {
  if(!CH.me) { openChat(); return }
  const disabled=!CH.me.botDisabled
  const r=await api('/api/chat/bot-toggle',{disabled})
  if(!r.ok){$('cerr').textContent=r.error||'Не получилось изменить настройку';return}
  CH.me=r.me; $('botToggle').textContent=disabled?'🚫 Включить бота для себя':'🤖 Отключить бота для себя'; $('botToggle').title=disabled?'Включить бота для себя':'Отключить бота только для себя'
  $('botToggleMsg').className='msg ok'; $('botToggleMsg').textContent=disabled?'Бот отключён только для твоего аккаунта.':'Бот снова включён для твоего аккаунта.'
}

// профиль
function giftsBox(p) {
  const box = document.createElement('div')
  const h = document.createElement('h2'); h.textContent = '🎁 Подарки'; h.style.marginTop = '14px'; box.append(h)
  if (!p.gifts || !p.gifts.length) { const e = document.createElement('p'); e.textContent = 'Пока нет подарков.'; box.append(e); return box }
  for (const g of p.gifts) {
    const d = document.createElement('div'); d.className = 'gift'
    const l = document.createElement('div'); l.textContent = g.emoji + ' ' + g.name + ' × ' + g.count
    const sp = document.createElement('span'); sp.textContent = g.price + ' ФК / ' + g.rub + ' ₽ за штуку'; l.append(sp)
    const r = document.createElement('div'); r.style.textAlign = 'right'; r.textContent = (g.price * g.count) + ' ФК'
    const sp2 = document.createElement('span'); sp2.textContent = (g.rub * g.count) + ' ₽'; r.append(sp2)
    d.append(l, r); box.append(d)
  }
  const tot = document.createElement('p'); tot.style.marginTop = '10px'; tot.textContent = 'Всего: ' + p.giftsFk + ' ФК / ' + p.giftsRub + ' ₽'; box.append(tot)
  return box
}
function profileHead(p, box) {
  const av = document.createElement('div'); av.className = 'pav'
  if (p.bot) av.textContent = '🤖'
  else if (p.av) { const i = document.createElement('img'); i.src = '/api/chat/avatar/' + p.uid + '?v=' + CH.avv; av.append(i) }
  else av.textContent = (p.nick || '?').charAt(0).toUpperCase()
  const n = document.createElement('div'); n.className = 'pn'; n.textContent = p.nick + (p.bot ? ' ✅' : '') + (p.admin ? ' 👑' : '')
  const u = document.createElement('div'); u.className = 'pu'; u.textContent = '@' + p.username + (p.bot ? ' · official' : '') + (p.admin ? ' · админ' : '')
  box.append(av, n, u)
  if (p.bot) { const a = document.createElement('p'); a.textContent = p.about || ''; box.append(a); return }
  const st = document.createElement('div'); st.className = 'stats'
  const mk = (k, v) => { const d = document.createElement('div'); d.textContent = k; const b = document.createElement('b'); b.textContent = v; d.append(b); return d }
  st.append(mk('Баланс', p.balance + ' ФК'), mk('Уровень', p.lvl), mk('В чате с', new Date(p.since).toLocaleDateString()))
  box.append(st)
}
async function openProfile(uid) {
  const r = await api('/api/chat/profile?uid=' + encodeURIComponent(uid)); if (!r.ok) return
  const p = r.profile, box = $('pbody'); box.textContent = ''
  profileHead(p, box)
  if (!p.bot) box.append(giftsBox(p))
  if (CH.me && CH.me.admin && !p.bot && !p.me && !p.admin) {
    const b = document.createElement('button'); b.className = 'btn danger'; b.textContent = p.banned ? 'Разблокировать' : 'Заблокировать в чате'
    b.onclick = async () => { await api('/api/chat/admin', { action: p.banned ? 'unban' : 'ban', uid: p.uid }); $('pmodal').classList.remove('on') }
    box.append(b)
  }
  const c = document.createElement('button'); c.className = 'btn ghost'; c.textContent = 'Закрыть'; c.onclick = () => $('pmodal').classList.remove('on'); box.append(c)
  $('pmodal').classList.add('on')
}
function shrinkImage(file) {
  return new Promise((res, rej) => {
    const img = new Image(), url = URL.createObjectURL(file)
    img.onload = () => {
      const c = document.createElement('canvas'); c.width = c.height = 96
      const s = Math.min(img.width, img.height), sx = (img.width - s) / 2, sy = (img.height - s) / 2
      c.getContext('2d').drawImage(img, sx, sy, s, s, 0, 0, 96, 96); URL.revokeObjectURL(url)
      let q = 0.7, d = c.toDataURL('image/jpeg', q); while (d.length > 15000 && q > 0.2) { q -= 0.15; d = c.toDataURL('image/jpeg', q) }
      res(d)
    }
    img.onerror = () => rej(new Error('Не картинка')); img.src = url
  })
}
$('cset').onclick = async () => {
  const r = await api('/api/chat/profile'); if (!r.ok) return
  const p = r.profile, box = $('pbody'); box.textContent = ''
  profileHead(p, box)
  let newAvatar
  const field = (label, val, type, ph) => { const w = document.createElement('div'); w.className = 'fld'; const l = document.createElement('label'); l.textContent = label; const i = document.createElement('input'); i.type = type || 'text'; i.value = val || ''; if (ph) i.placeholder = ph; w.append(l, i); box.append(w); return i }
  const fl = document.createElement('div'); fl.className = 'fld'; const fl2 = document.createElement('label'); fl2.textContent = 'Аватарка'
  const file = document.createElement('input'); file.type = 'file'; file.accept = 'image/*'; file.style.fontSize = '14px'
  file.onchange = async () => { try { newAvatar = await shrinkImage(file.files[0]); msg.className = 'msg ok'; msg.textContent = 'Аватарка выбрана — нажми «Сохранить».' } catch (e) { msg.className = 'msg err'; msg.textContent = 'Не получилось открыть картинку' } }
  fl.append(fl2, file); box.append(fl)
  const nick = field('Ник', CH.me.nick, 'text'), user = field('Юз (уникальный)', CH.me.username, 'text')
  user.autocapitalize = 'off'
  const oldp = field('Старый пароль (если меняешь пароль)', '', 'password'), newp = field('Новый пароль', '', 'password')
  const msg = document.createElement('div'); msg.className = 'msg'
  const save = document.createElement('button'); save.className = 'btn'; save.textContent = 'Сохранить'
  save.onclick = async () => {
    const body = { nick: nick.value, username: user.value }
    if (newAvatar) body.avatar = newAvatar
    if (newp.value) { body.oldPassword = oldp.value; body.newPassword = newp.value }
    const rr = await api('/api/chat/settings', body)
    if (!rr.ok) { msg.className = 'msg err'; msg.textContent = rr.error || 'Не получилось'; return }
    CH.me = rr.me; CH.avv = Date.now(); msg.className = 'msg ok'; msg.textContent = 'Сохранено ✅'; $('msgs').textContent = ''; CH.after = 0
  }
  box.append(save, msg)
  // WhatsApp
  const wh = document.createElement('h2'); wh.textContent = '📱 WhatsApp'; wh.style.marginTop = '18px'; box.append(wh)
  const wp = document.createElement('p'); box.append(wp)
  if (CH.me.linked) wp.textContent = '✅ Аккаунт привязан к WhatsApp — баланс и подарки общие.'
  else {
    wp.textContent = 'Привяжи свой WhatsApp, чтобы монеты из чата попадали в бота и наоборот.'
    const lb = document.createElement('button'); lb.className = 'btn ghost'; lb.textContent = 'Привязать WhatsApp'
    lb.onclick = async () => { const x = await api('/api/chat/link-code', {}); if (!x.ok) { wp.textContent = x.error || 'Ошибка'; return } wp.textContent = 'Напиши боту В ЛИЧКУ в WhatsApp команду:\n:привязать_сайт ' + x.code + '\nКод действует ' + x.minutes + ' минут. Никому его не показывай.'; wp.style.whiteSpace = 'pre-wrap'; lb.remove() }
    box.append(lb)
  }
  box.append(giftsBox(p))
  const out = document.createElement('button'); out.className = 'btn danger'; out.textContent = 'Выйти из аккаунта'
  out.onclick = async () => { await api('/api/chat/logout', {}); $('pmodal').classList.remove('on'); showAuth() }
  const cl = document.createElement('button'); cl.className = 'btn ghost'; cl.textContent = 'Закрыть'; cl.onclick = () => $('pmodal').classList.remove('on')
  box.append(out, cl); $('pmodal').classList.add('on')
}
</script></body></html>
`
