const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion, downloadMediaMessage } = require('@whiskeysockets/baileys')
const pino = require('pino')
const qrcode = require('qrcode-terminal')
const readline = require('readline')

process.on('unhandledRejection', e => console.error('Ошибка:', e))
process.on('uncaughtException', e => console.error('Ошибка:', e))

// вопрос в терминале (для номера телефона)
const ask = q => new Promise(res => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, a => { rl.close(); res(a) }) })
let phoneNumber = process.env.PHONE_NUMBER || null // на Render номер задаётся через Environment Variable
const fs = require('fs')
const https = require('https')
let sharp = null
try { sharp = require('sharp') } catch(e){ console.error('Модуль sharp не установлен — :стикер работать не будет (npm install)') }

// Список владельцев: только цифры, с кодом страны. Можно добавить несколько.
// Если команды влд не работают — напиши в группе ":мой_id" и вставь сюда цифры, которые покажет бот.
// Дополнительные владельцы можно добавить в Render → Environment → OWNER_IDS (через запятую)
const OWNERS = ['77778071033', ...String(process.env.OWNER_IDS || '').split(/[\s,]+/).filter(Boolean)]
// "77778071033:12@s.whatsapp.net" -> "77778071033"
const idNum = id => String(id || '').split('@')[0].split(':')[0]
const isOwnerId = id => OWNERS.includes(idNum(id))

// Награды за победы (в флайкоинах)
const REWARDS = { mafia: 200, roulette: 100, durak: 150, hangman: 50, ttt: 60 }
const CHAT_LINK = 'https://chat.whatsapp.com/FJeUo76iNXCLQvNM4vUhbB?mode=gi_t'
const VALUTA = 'флайкоинов🪽'
const L = `\n\n📌 ${CHAT_LINK}`

const BOT_GROUP_LINK = 'https://chat.whatsapp.com/FJeUo76iNXCLQvNM4vUhbB?s=cl&p=i&ilr=4&iam=2'
const MAIN_NUMBER = OWNERS[0]
const TRANSFER_FEE_PCT = 5      // комиссия за перевод, % (платит отправитель сверху суммы)
const MARKET_FEE_PCT = 5        // комиссия рынка, % (удерживается с продавца)
const MARKET_LIST_COST = 300    // цена выставления лота
const MARKET_DAYS = 7           // сколько дней лот висит на рынке
const MAX_LISTINGS = 5          // максимум лотов от одного игрока
const TZ_OFFSET_H = Number(process.env.TZ_OFFSET_H ?? 5) // во сколько часов (по UTC+N) обновляются задания; 5 = Казахстан
const FLOOD_CD_MS = 0           // cooldown команд отключён
const FLOOD_GLOBAL_LIMIT = Number(process.env.FLOOD_GLOBAL_LIMIT || 999999) // команд за 10 сек на весь бот
const FLOOD_USER_LIMIT = Number(process.env.FLOOD_USER_LIMIT || 999999)      // команд за 10 сек от одного человека
const SOLDIER_PRICE = 25        // цена одного солдата, флайкоинов
const DAILY_BASE = 150, DAILY_STEP = 30, DAILY_MAX = 500 // ежедневка: 150, 180, 210 ... максимум 500
const dailyReward = streak => Math.min(DAILY_MAX, DAILY_BASE + DAILY_STEP * (Math.max(1, streak) - 1))
// Что нового в последнем обновлении (команда :новые_км). При следующей обнове замени список.
const UPDATE_NAME = 'Обновление: кланы-войска, ежедневка, постоянная база'
const NEW_COMMANDS = [
  ':ежедневка — ежедневная награда со стриком (150 → 180 → 210 … максимум 500 за день)',
  ':клан_купить_войско N — купить N солдат в клан (1 солдат = ' + SOLDIER_PRICE + ' флайкоинов)',
  ':клан_война Название — теперь война идёт на войсках, а не на монетках',
  ':новые_км — этот список',
  ':бд_статус — состояние базы данных (только влд)'
]
const MAX_BOTS = Number(process.env.MAX_BOTS || 10)                     // сколько чужих ботов можно подключить

// ---------- ХРАНИЛИЩЕ ----------
// Всё живёт в DATA_DIR (по умолчанию ./data):
//   data/db.json            — кланы, промо, рынок и т.д.
//   data/users/НОМЕР.json   — база КАЖДОГО игрока отдельным файлом (пишется онлайн при каждом изменении)
//   data/sessions/          — сессии WhatsApp (main и подключённые боты)
//   data/backups/           — автобэкапы раз в 6 часов
// На Render файловая система стирается при каждом деплое. Чтобы данные НЕ обнулялись:
//   1) подключи Render Disk и поставь DATA_DIR=/var/data  (рекомендуется, сохраняет и сессии), и/или
//   2) задай GH_TOKEN + GH_REPO (приватный репозиторий "user/repo") — база будет дублироваться в GitHub
//      и автоматически восстановится после деплоя.
const DATA_DIR = (process.env.DATA_DIR || './data').replace(/\/+$/, '')
const USERS_DIR = DATA_DIR + '/users', SESSIONS_DIR = DATA_DIR + '/sessions', BACKUP_DIR = DATA_DIR + '/backups'
for (const d of [DATA_DIR, USERS_DIR, SESSIONS_DIR, BACKUP_DIR]) fs.mkdirSync(d, { recursive: true })
const GH_TOKEN = process.env.GH_TOKEN, GH_REPO = process.env.GH_REPO
const GH_PATH = process.env.GH_PATH || 'wa-bot-data.json', GH_BRANCH = process.env.GH_BRANCH || ''
const ghEnabled = !!(GH_TOKEN && GH_REPO)
const userFile = id => USERS_DIR + '/' + String(id).replace('@s.whatsapp.net', '').replace(/[^\w.-]/g, '_') + '.json'
const writeAtomic = (p, str) => { const t = p + '.tmp'; fs.writeFileSync(t, str); fs.renameSync(t, p) }
const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch(e){ return null } }

// перенос старых файлов (из прошлых версий бота) в новую папку
try { if (fs.existsSync('./auth') && !fs.existsSync(SESSIONS_DIR + '/main')) fs.cpSync('./auth', SESSIONS_DIR + '/main', { recursive: true }) } catch(e){ console.error('перенос auth:', e?.message) }
try { if (fs.existsSync('./auth_sessions')) for (const n of fs.readdirSync('./auth_sessions')) if (!fs.existsSync(SESSIONS_DIR + '/' + n)) fs.cpSync('./auth_sessions/' + n, SESSIONS_DIR + '/' + n, { recursive: true }) } catch(e){ console.error('перенос auth_sessions:', e?.message) }
try { if (fs.existsSync('./welcome.json') && !fs.existsSync(DATA_DIR + '/welcome.json')) fs.copyFileSync('./welcome.json', DATA_DIR + '/welcome.json') } catch(e){}

let db = { users:{}, clans:{}, promos:{}, bank:{} }
const savedDb = readJson(DATA_DIR + '/db.json'), legacyDb = readJson('./db.json')
const hadLocalData = !!(savedDb || legacyDb)
if (savedDb) {
  db = savedDb; db.users = {}
  for (const f of fs.readdirSync(USERS_DIR)) if (f.endsWith('.json')) { const u = readJson(USERS_DIR + '/' + f); if (u && u.id) db.users[u.id] = u }
} else if (legacyDb) db = legacyDb

function ensureDb(){
  if (!db.users) db.users = {}
  for (const k of ['users','clans','promos','bank','clanWars','words','names','regs','bots']) if (!db[k]) db[k] = {}
  if (!Array.isArray(db.market)) db.market = []
  if (!db.marketSeq) db.marketSeq = 0
  for (const u of Object.values(db.users)) {
    if (u.role === undefined) u.role = ''
    if (!u.marriage) u.marriage = null
    if (!Array.isArray(u.children)) u.children = []
    if (!u.socialMessages) u.socialMessages = 0
    if (!u.socialGroups) u.socialGroups = {}
    if (!u.amulets) u.amulets = {}
  }
}
ensureDb()

// запись: только изменившиеся файлы, атомарно, с задержкой 0.5 сек
const lastUser = new Map()
let lastRest = '', saveTimer = null, ghDirty = false, ghBusy = false
function flush(){
  clearTimeout(saveTimer); saveTimer = null
  try {
    const { users, ...rest } = db
    const rs = JSON.stringify(rest, null, 2)
    if (rs !== lastRest) { writeAtomic(DATA_DIR + '/db.json', rs); lastRest = rs; ghDirty = true }
    for (const [id, u] of Object.entries(db.users)) {
      const us = JSON.stringify(u, null, 2)
      if (lastUser.get(id) !== us) { writeAtomic(userFile(id), us); lastUser.set(id, us); ghDirty = true }
    }
  } catch(e){ console.error('Ошибка сохранения базы:', e?.message || e) }
}
const save = () => { if (!saveTimer) saveTimer = setTimeout(flush, 500) }
save()

// онлайн-копия в GitHub (по желанию)
function ghReq(method, body, raw){
  return new Promise(resolve => {
    const req = https.request({ hostname: 'api.github.com', path: `/repos/${GH_REPO}/contents/${GH_PATH}${GH_BRANCH && method === 'GET' ? '?ref=' + GH_BRANCH : ''}`, method,
      headers: { 'User-Agent': 'wa-bot', 'Authorization': 'Bearer ' + GH_TOKEN, 'Accept': raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', ...(body ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      let d = ''; res.setEncoding('utf8'); res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d }))
    })
    req.on('error', e => resolve({ status: 0, body: String(e) })); req.setTimeout(20000, () => req.destroy())
    if (body) req.write(JSON.stringify(body)); req.end()
  })
}
async function ghPush(){
  if (!ghEnabled || !ghDirty || ghBusy) return
  ghBusy = true; ghDirty = false
  try {
    const { users, ...rest } = db
    const content = Buffer.from(JSON.stringify({ at: Date.now(), rest, users }), 'utf8').toString('base64')
    const g = await ghReq('GET', null, false)
    const sha = g.status === 200 ? JSON.parse(g.body).sha : undefined
    const r = await ghReq('PUT', { message: 'db ' + new Date().toISOString(), content, ...(sha ? { sha } : {}), ...(GH_BRANCH ? { branch: GH_BRANCH } : {}) })
    if (r.status < 200 || r.status >= 300) throw new Error('GitHub ' + r.status + ' ' + String(r.body).slice(0, 150))
  } catch(e){ ghDirty = true; console.error('GitHub-бэкап не удался:', e?.message || e) }
  ghBusy = false
}
async function ghPull(){
  if (!ghEnabled) return
  const r = await ghReq('GET', null, true)
  if (r.status !== 200) { console.log('GitHub: сохранённой базы нет (статус ' + r.status + ')'); return }
  try {
    const snap = JSON.parse(r.body)
    db = { ...snap.rest, users: snap.users || {} }; ensureDb()
    lastRest = ''; lastUser.clear(); flush(); ghDirty = false
    console.log('✅ База восстановлена из GitHub: игроков', Object.keys(db.users).length)
  } catch(e){ console.error('GitHub: не смог прочитать базу:', e?.message || e) }
}
setInterval(() => ghPush(), 60000).unref?.()
// автобэкап раз в 6 часов (хранится 28 штук)
function makeBackup(){
  try {
    flush(); writeAtomic(BACKUP_DIR + '/' + new Date().toISOString().slice(0, 13).replace('T', '_') + 'h.json', JSON.stringify(db))
    const files = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.json')).sort()
    while (files.length > 28) fs.unlinkSync(BACKUP_DIR + '/' + files.shift())
  } catch(e){ console.error('бэкап:', e?.message || e) }
}
setInterval(makeBackup, 6 * 3600 * 1000).unref?.()
// при выключении/деплое Render присылает SIGTERM — успеваем всё записать
let shuttingDown = false
const shutdown = async sig => {
  if (shuttingDown) return; shuttingDown = true
  console.log('Выключение (' + sig + '): сохраняю базу...')
  flush(); if (ghEnabled) await Promise.race([ghPush(), new Promise(r => setTimeout(r, 8000))])
  process.exit(0)
}
process.on('SIGTERM', () => shutdown('SIGTERM')); process.on('SIGINT', () => shutdown('SIGINT'))

// ---------- ИДЕНТИФИКАТОРЫ И НИКИ ----------
// Новый WhatsApp в группах часто показывает людей как "123456@lid" вместо номера.
// Мы запоминаем соответствие lid -> номер и приводим всех к виду "номер@s.whatsapp.net".
const lidMap = {}
const isLid = id => String(id || '').endsWith('@lid')
const canon = id => {
  if (!id) return id
  const n = idNum(id)
  if (isLid(id)) return lidMap[n] ? lidMap[n] + '@s.whatsapp.net' : n + '@lid'
  return n + '@s.whatsapp.net'
}
function learn(lid, pn){
  if (!lid || !pn || !isLid(lid) || isLid(pn)) return
  const l = idNum(lid), p = idNum(pn); if (!l || !p) return
  lidMap[l] = p
  const lj = l + '@lid', pj = p + '@s.whatsapp.net'
  if (db.names[lj] && !db.names[pj]) db.names[pj] = db.names[lj]
}
// ник из профиля WhatsApp (запоминается, когда человек пишет в чате)
const setName = (id, name) => { name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 40); if (id && name) db.names[canon(id)] = name }
const nameOf = id => {
  if (!id) return 'кого-то'
  const c = canon(id)
  return db.names[c] || db.names[id] || (isLid(c) ? 'участник' : idNum(c))
}

function getUser(id){
  if(!db.users[id]){
    db.users[id] = {
      id, balance:100, lvl:1, exp:0, clan:null, rep:0, moder:false, usedPromos:[], warns:0,
      wins:0, loses:0, ttt_wins:0, durak_wins:0, created:Date.now(),
      role:'', marriage:null, children:[], socialMessages:0, socialGroups:{}, amulets:{}
    }
  }
  return db.users[id]
}

// целое положительное число или null
const toInt = s => { const n = parseInt(s); return Number.isFinite(n) && n > 0 ? n : null }


// ---------- ПРОЦЕНТ-КОМИССИЯ / ВРЕМЯ ----------
const pctFee = (n, pct) => Math.max(1, Math.ceil(n * pct / 100))
const fmtLeft = ms => { const m = Math.max(0, Math.floor(ms / 60000)); const d = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60), mm = m % 60; return (d ? d + 'д ' : '') + (d || h ? h + 'ч ' : '') + mm + 'м' }

// ---------- АМУЛЕТЫ НА ДЕНЬГИ ----------
const AMULETS = {
  бомж:  { name: 'Амулет бомжа', emoji: '🥫', mult: 1.1, price: 700 },
  тфп:   { name: 'Амулет ТФП',   emoji: '🪽', mult: 1.4, price: 2400 },
  элита: { name: 'Амулет элиты', emoji: '🍺', mult: 1.5, price: 2700 }
}
const amuletKey = s => { s = String(s || '').toLowerCase().replace(/^амулет_?/, ''); if (s.startsWith('бомж')) return 'бомж'; if (s.startsWith('тфп')) return 'тфп'; if (s.startsWith('элит')) return 'элита'; return null }
const amuletLabel = k => `${AMULETS[k].name} ${AMULETS[k].emoji}`
const listedCount = (sellerId, type, item) => db.market.filter(l => l.seller === sellerId && l.type === type && l.item === item).length
// амулет, выставленный на рынок, не работает, пока лот висит
const freeAmulets = (u, k) => Math.max(0, ((u.amulets || {})[k] || 0) - listedCount(u.id, 'amulet', k))
const bestAmuletKey = u => { let best = null; for (const k of Object.keys(AMULETS)) if (freeAmulets(u, k) > 0 && (!best || AMULETS[k].mult > AMULETS[best].mult)) best = k; return best }
const amuletMult = u => { const k = bestAmuletKey(u); return k ? AMULETS[k].mult : 1 }
// начисление ЗАРАБОТКА (награды за игры, мини-игры, задания) с учётом амулета
const earn = (u, base) => { const gain = Math.round(base * amuletMult(u)); u.balance += gain; return gain }

// ---------- ЕЖЕДНЕВНЫЕ ЗАДАНИЯ ----------
const QUESTS = [
  { id: 'msgs', title: 'Написать 100 сообщений в группе', goal: 100,  reward: 50,  progress: (u, q) => q.msgs },
  { id: 'ttt',  title: 'Победить 3 раза в ТТТ',           goal: 3,    reward: 100, progress: (u, q) => q.ttt },
  { id: 'save', title: 'Накопить 1000 флайкоинов',        goal: 1000, reward: 130, progress: (u) => u.balance }
]
const dayKey = () => Math.floor((Date.now() + TZ_OFFSET_H * 3600000) / 86400000)
const msToReset = () => (dayKey() + 1) * 86400000 - TZ_OFFSET_H * 3600000 - Date.now()
function getQuests(u){
  const d = dayKey()
  if (!u.quests || u.quests.day !== d) u.quests = { day: d, msgs: 0, ttt: 0, claimed: {} }
  return u.quests
}

// ---------- РЫНОК ----------
const isClanListed = name => db.market.some(l => l.type === 'clan' && l.item === name)
function listingItemLabel(l){
  if (l.type === 'amulet') return amuletLabel(l.item)
  if (l.type === 'role') return `Роль «${l.item}»`
  return `Клан «${String(l.item).replace(/_/g, ' ')}»`
}
function listingValid(l){
  const s = db.users[l.seller]; if (!s) return false
  if (l.type === 'amulet') return ((s.amulets || {})[l.item] || 0) >= 1
  if (l.type === 'role') return s.role === l.item
  if (l.type === 'clan') { const c = db.clans[l.item]; return !!c && c.leader === l.seller }
  return false
}
function marketSweep(){
  const now = Date.now(), n = db.market.length
  db.market = db.market.filter(l => l.expires > now && listingValid(l))
  if (db.market.length !== n) save()
}
setInterval(marketSweep, 60000).unref?.()
const fmtListing = l => `${l.id}. ${listingItemLabel(l)}\nОт кого: ${nameOf(l.seller)}\nЦена: ${l.price} ${VALUTA}\nКомиссия: ${MARKET_FEE_PCT}% (${pctFee(l.price, MARKET_FEE_PCT)} ${VALUTA}, удерживается с продавца)\nУйдет с продажи через: ${fmtLeft(l.expires - Date.now())}`

// ---------- ИГРЫ ----------
let mafia = {}, ttt = {}, wordGames = {}, wordQueue = {}, mathGames = {}, hangmanGames = {}
let pendingMarriages = {} // targetId -> {from, at}
let welcomeCfg = {} // gJid -> {text, image}  (image = buffer or url string)
try { if(fs.existsSync(DATA_DIR+'/welcome.json')) welcomeCfg = JSON.parse(fs.readFileSync(DATA_DIR+'/welcome.json','utf8')) } catch(e){}
const saveWelcome = () => fs.writeFileSync(DATA_DIR+'/welcome.json', JSON.stringify(welcomeCfg, null, 2))

// Аниме-гифки для РП (публичные URL)
const RP_GIFS = {
  обнять: 'https://media.giphy.com/media/l2QDM9Jnim1YVEnTs/giphy.gif',
  чмок: 'https://media.giphy.com/media/G3vaXHOJmTq4w/giphy.gif',
  поцеловать: 'https://media.giphy.com/media/11kXFNRcZLFzZy/giphy.gif',
  шлеп: 'https://media.giphy.com/media/Zau0nm7M9yq4E/giphy.gif',
  ударить: 'https://media.giphy.com/media/xUA7aM09ByyR1w5YWc/giphy.gif',
  убить: 'https://media.giphy.com/media/3o7TKMt1VV4EB3K6i0/giphy.gif'
}
const RP_GIFS_FALLBACK = RP_GIFS
const SUITS = ['черви','буби','крести','пики']
const VALUES = ['6','7','8','9','10','J','Q','K','A']
const VAL_POWER = { '6':6,'7':7,'8':8,'9':9,'10':10,'J':11,'Q':12,'K':13,'A':14 }
function createDeck(){ let d=[]; for(let s of SUITS) for(let v of VALUES) d.push(`${v}_${s}`); return d.sort(()=>Math.random()-0.5) }
function canBeat(a,d,trump){ let [av,as]=a.split('_'), [dv,ds]=d.split('_'); if(ds===as && VAL_POWER[dv]>VAL_POWER[av]) return true; if(ds===trump && as!==trump) return true; return false }
// "j_ПИКИ" -> "J_пики"
const normCard = c => { const [v,s] = (c||'').split('_'); return (v||'').toUpperCase() + '_' + (s||'').toLowerCase() }

function tttBoard(b){ let cell = (i) => b[i]==='X'?'❌':b[i]==='O'?'⭕':`${i+1}️⃣`; return `${cell(0)} ${cell(1)} ${cell(2)}\n${cell(3)} ${cell(4)} ${cell(5)}\n${cell(6)} ${cell(7)} ${cell(8)}` }
function tttWin(b){ const wins=[[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]]; for(let w of wins){ if(b[w[0]] && b[w[0]]===b[w[1]] && b[w[0]]===b[w[2]]) return b[w[0]] } if(b.every(x=>x)) return 'draw'; return null }

// добор карт: козырь лежит в конце колоды и берётся последним
function refill(game){
  for (const p of [game.attacker, game.defender])
    while (game.hands[p].length < 6 && game.deck.length > 0) game.hands[p].push(game.deck.shift())
}

// ---------- ИГРА "СЛОВА" ----------
// При наличии words.txt бот использует его. Если файла нет — работает встроенный словарь.
const fallbackWords = `арбуз зебра автобус самолет телефон машина магазин море река гора дом дерево яблоко апельсин банан книга ручка школа учитель ученик город страна работа завод компьютер программа интернет телефон музыка фильм игра футбол хоккей теннис солнце луна звезда небо облако дождь снег ветер вода огонь земля воздух камень песок лес поле цветок трава птица рыба кошка собака лошадь корова овца хлеб молоко сыр суп чай кофе сахар соль мед день ночь утро вечер неделя месяц год весна лето осень зима январь февраль март апрель май июнь июль август сентябрь октябрь ноябрь декабрь семья друг подруга человек ребенок мальчик девочка отец мать брат сестра дедушка бабушка учеба задача ответ вопрос слово буква число время место дорога поезд самолет корабль окно дверь стол стул кровать кухня комната одежда обувь шапка куртка экран клавиатура мышь зарядка свет лампа песня звук голос радость счастье победа команда игрок герой история столица деньги монета подарок сюрприз здоровье спорт бассейн бег мяч ракетка`.split(/\s+/).filter(Boolean).map(x=>x.toLowerCase().replace(/ё/g,'е'));
let WORDS=[];
try {
  if(fs.existsSync('./words.txt')) WORDS=fs.readFileSync('./words.txt','utf8').split(/\r?\n/).map(x=>x.trim().toLowerCase().replace(/ё/g,'е')).filter(x=>/^[а-я]{3,}$/.test(x));
} catch(e) {}
if(WORDS.length<1000) WORDS=fallbackWords;
let wordSet=new Set(WORDS);
const normalizeWord=w=>(w||'').toLowerCase().replace(/ё/g,'е').replace(/[^а-я]/g,'');
const lastPlayableLetter=w=>{
  const a=normalizeWord(w);
  if(!a) return '';
  // слово не начинается на ь, ъ, ы — берём предыдущую букву
  for(let i=a.length-1;i>=0;i--){
    if(!'ьъы'.includes(a[i])) return a[i];
  }
  return a[a.length-1]||'';
};
const firstPlayableLetter=w=>{const a=normalizeWord(w);return a?a[0]:''};
const getWordsByFirst=ch=>WORDS.filter(w=>w[0]===ch);
function newWordGame(a,b){
  const first=WORDS[Math.floor(Math.random()*WORDS.length)]||'арбуз';
  return {players:[a,b],turn:a,current:first,used:[first],score:{[a]:0,[b]:0},startedAt:Date.now(),turnTime:30,timer:null};
}

async function ensureWordList(){
  if(WORDS.length>=100000) return;
  const url='https://raw.githubusercontent.com/hingston/russian/master/100000-russian-words.txt';
  await new Promise(resolve=>{
    const req=https.get(url,res=>{
      if(res.statusCode!==200){res.resume(); return resolve()}
      let data=''; res.setEncoding('utf8');
      res.on('data',chunk=>data+=chunk);
      res.on('end',()=>{
        const list=data.split(/\r?\n/).map(x=>x.trim().toLowerCase().replace(/ё/g,'е')).filter(x=>/^[а-я]{3,}$/.test(x));
        if(list.length>=1000){ WORDS=[...new Set(list)]; wordSet=new Set(WORDS); fs.writeFileSync('./words.txt',WORDS.join('\n')); }
        resolve();
      });
    });
    req.on('error',()=>resolve()); req.setTimeout(15000,()=>{req.destroy();resolve()});
  });
}

// ---------- МЕНЮ ----------
const menu_main = `
🤖 ᥴᥙρ𐔖ⲫυ᥈ь — главное меню
⚠️ Все команды работают ТОЛЬКО с двоеточием: :стата, :пинг и т.д.

───⊱ 👤 ᥒρ𐔖ⲫυ᥈ь ⊰───
📊 :стата — твоя статистика
📶 :пинг — проверка бота
💰 :баланс — твой баланс
💸 :топ — топ игроков
👥 :топ_соо — самые активные в группе
🆕 :новые_км — что нового в последней обнове
🎁 :ежедневка — ежедневная награда со стриком
🖼 :стикер — сделать стикер из картинки (отправь фото с подписью :стикер или ответь на фото командой :стикер)
🤖 :подключить_бота — как подключить бота к своему аккаунту

───⊱ 🎮 ᥲᥣᥣ_игρы ⊰───
🎮 :алл_игры — все игры

───⊱ 💕 ᥲᥣᥣ_ρп ⊰───
💕 :алл_рп — свадьба, дети и отношения

───⊱ 👑 ᥲᥣᥣ_κᥣᥲᥒ ⊰───
👑 :алл_клан_меню — все команды кланов

───⊱ 💸 ᥲᥣᥣ_экономика ⊰───
💸 :алл_экономика — магазин, перевод и экономика

───⊱ 🛠 κм_м𐔖дερ ⊰───
🛠 :км_модер — команды модерации

───⊱ 🔗 ᥴᥙρ𐔖ⲫυ᥈ь ⊰───
📌 ${CHAT_LINK}
👑 Влд — 77778071033
`

const menu_games = `
───⊱ 🎮 ᥲᥣᥣ_игρы ⊰───
🎯 :виселица — виселица
🔢 :матис_легкий — лёгкая математика (ответ через :матис_легкий число)
🧠 :матис_сложный — сложная математика (ответ через :матис_сложный число)
⭕ :ттт @ — крестики-нолики
🌃 :мафия_старт — создать лобби мафии
🌃 :мафия_войти — войти в лобби
🌃 :мафия_начать — начать игру (от 4 игроков)
🌃 :мафия_стоп — отменить лобби/игру
🌃 :мафия_голос @ — голосование днём
⭕ :ттт_войти — войти в лобби ТТТ
⭕ :ттт_ход 1-9 — сделать ход
⭕ :ттт_стоп — остановить ТТТ
📝 :слова — игра в слова (таймер 30→10 сек, +3 за слово)
🛑 :слова_стоп — остановить игру
🎰 :казино [ставка] — казино (50% проигрыш / 35% 1.5× / 2% джекпот 3×)
⭐ :лвл — прокачать уровень за 500 флайкоинов
📌 ${CHAT_LINK}
`

const menu_clans = `
───⊱ 👑 ᥲᥣᥣ_κᥣᥲᥒ ⊰───
👑 :создать_клан Название — создать клан за 3000
👑 :вступить_клан Название — вступить в клан
👑 :выйти_клан — выйти из клана
🗑 :удалить_клан — удалить клан (только влд клана, с подтверждением)
👑 :мой_клан — информация о клане
🏦 :клан_банк_положить 100 — внести в банк клана
🏆 :топ_кланы — топ кланов
🪖 :клан_купить_войско N — купить N солдат (1 солдат = ${SOLDIER_PRICE} ${VALUTA})
⚔️ :клан_война Название — война войсками (монеты не списываются)
📌 :алл_клан_меню — это меню
`

const menu_economy = `
───⊱ 💸 ᥲᥣᥣ_экономика ⊰───
💰 :баланс — баланс
💸 :перевод 500 @ — перевести флайкоины (комиссия 5% сверху)
📋 :задания — ежедневные задания (обновляются каждые сутки)
🎁 :ежедневка — награда за день со стриком (150 → 500)
🧿 :амулет_на_деньгиХ — амулеты, которые увеличивают заработок
🧿 :купить_амулет бомж / тфп / элита — купить амулет
🏪 :рынок — рынок игроков (амулеты, роли, кланы)
🛒 :рынок_купить N — купить лот №N
📤 :рынок_продать амулет элита 3000 — выставить амулет
📤 :рынок_продать роль 3000 — выставить свою роль
📤 :рынок_продать клан 5000 — выставить свой клан (только влд клана)
❌ :рынок_снять N — снять свой лот с продажи
📋 :рынок_мои — мои лоты
🛒 :магазин — магазин ролей
👤 :создать_кастом_роль Название — создать роль за 4000
🎩 Бомж — 500
👑 Элита — 3000
🎁 :промо Название — активировать промо
🏦 :банк_положить_100 — вклад
🏦 :банк_снять — забрать вклад
📌 ${CHAT_LINK}
`

const menu_rp = `
───⊱ 💕 ᥲᥣᥣ_ρп ⊰───
💍 :свадьба @ — предложить свадьбу
✅ :подтвердить_свадьба — согласиться на свадьбу
💔 :развод — развестись
👶 :ребенок мальчик — завести мальчика
👶 :ребенок девочка — завести девочку
👨‍👩‍👧 :дети — показать детей и их возраст
🗑️ :удалить_ребенка 1 — удалить ребёнка
💕 :чмок @ / :обнять @ / :поцеловать @
❤️ :реп_+ @ / :реп_- @
📌 ${CHAT_LINK}
`

const menu_otn = menu_rp
const menu_moder = `
───⊱ 🛠 κм_м𐔖дερ ⊰───
👮 Пользоваться могут: админы группы, модеры бота и владелец.\n(Бот сам должен быть админом группы!)\n\n👋 :приветствие_текст [текст] — текст для новых участников ({name}, {user})
📸 :приветствие_фото — ответь на фото, чтобы поставить картинку
🚫 :приветствие_выкл — выключить приветствие
🔒 :закрыть_чат
🔓 :открыть_чат
👢 :кик @
⚠️ :пред @
🛡️ :выдать_модерку @
🛡️ :убрать_модерку @

👑 Только владелец:
💸 :addmoney 1000 @ — выдать деньги
💸 :money-_ 1000 @ — забрать деньги
🎁 :создать_промо Название Сумма Кол-во
🆔 :мой_id — показать свой ID
🤖 :боты — список подключённых ботов
🤖 :отключить_бота НОМЕР — отключить чужого бота
✅ :yes_register / ❌ :no_register — одобрить/отклонить заявку на бота (в личке с человеком)
`

const menu_connect = `
🤖 КАК ПОДКЛЮЧИТЬ ТФП БОТА СЕБЕ НА АККАУНТ

1️⃣ Напиши боту в лс (${MAIN_NUMBER}):
:register_bot

2️⃣ Бот попросит объяснить, в каких целях и в каких группах ты будешь использовать бота — это нужно, чтобы не испортить репутацию бота (а то мало куда он попадёт). Напиши ответ обычным сообщением.

3️⃣ Потом владелец должен ответить :yes_register

4️⃣ Потом тебе придёт код.

📲 Как привязать бота?
С этим кодом нужно: Настройки → Связанные устройства → Связывание устройства → По номеру телефона → вставь туда этот код (скопируй его).

👥 Как подключить бота в группу?
В описании группы напиши [bot_tfp_(твой номер)]
Например: [bot_tfp_77001234567]
Тег может стоять в начале, в середине или в конце описания. Бот работает ТОЛЬКО в группах с этим тегом.

✅ Потом бот подключится в группу.
📌 ${BOT_GROUP_LINK}
`

// Все имена команд, найденные в этом файле: нужны, чтобы игра «Слова» не принимала команды за слова (:пинг, :стата и т.д.)
const RESERVED_CMDS = (() => {
  const set = new Set()
  try {
    const src = fs.readFileSync(__filename, 'utf8')
    for (const m of src.matchAll(/\b(?:cmd|text)\s*===\s*'([^']+)'/g)) set.add(m[1])
    for (const m of src.matchAll(/\[([^\[\]]*)\]\.includes\((?:cmd|text)\)/g)) for (const x of m[1].matchAll(/'([^']+)'/g)) set.add(x[1])
  } catch(e){}
  return set
})()

// ---------- ПОДКЛЮЧЕНИЕ БОТОВ ДРУГИМ ЛЮДЯМ ----------
const MAIN_KEY = 'main'
const bots = {} // 'main' и номера -> { sock, cfg }
const sessionDir = p => `${SESSIONS_DIR}/${p}`
const sendViaMain = async (jid, text) => { try { const s = bots[MAIN_KEY]?.sock; if (s && jid) await s.sendMessage(jid, { text }) } catch(e){ console.error('отправка через главного бота:', e?.message || e) } }
const findRegByChat = (jid, canonId) => Object.values(db.regs).find(r => r.jid === jid || (canonId && !isLid(canonId) && r.phone === idNum(canonId)))
const msgConnected = n => `✅ Бот успешно подключен\n\nДля того чтобы запустить его в группе, где в описании написано\n[bot_tfp_${n}]\n\nСсылка на группу по боту: ${BOT_GROUP_LINK}`

function removeSubBot(cfg, why){
  const phone = cfg.phone; cfg.dead = true; clearTimeout(cfg.timer)
  try { bots[phone]?.sock?.end(undefined) } catch(e){}
  delete bots[phone]; delete db.bots[phone]
  const notify = db.regs[phone]?.jid; delete db.regs[phone]; save()
  try { fs.rmSync(sessionDir(phone), { recursive: true, force: true }) } catch(e){}
  if (notify) sendViaMain(notify, `ℹ️ Бот отключён от номера ${phone} (${why}).\nЧтобы подключить снова: :register_bot`)
}
async function abandonPairing(cfg, why){
  if (cfg.dead) return
  cfg.dead = true; clearTimeout(cfg.timer)
  try { bots[cfg.phone]?.sock?.end(undefined) } catch(e){}
  delete bots[cfg.phone]
  try { fs.rmSync(sessionDir(cfg.phone), { recursive: true, force: true }) } catch(e){}
  const reg = db.regs[cfg.phone]
  if (reg && reg.state !== 'linked') { reg.state = 'approved'; save() }
  if (reg) await sendViaMain(reg.jid, `⌛ Не удалось привязать бота (${why}).\nОдобрение сохранено — напиши :get_code, и я пришлю новый код.`)
}
async function beginPairing(reg){
  const phone = reg.phone
  if (bots[phone]) return 'busy'
  if (Object.keys(bots).filter(k => k !== MAIN_KEY).length >= MAX_BOTS) return 'limit'
  try { fs.rmSync(sessionDir(phone), { recursive: true, force: true }) } catch(e){}
  reg.state = 'pairing'; save()
  const cfg = {
    dir: sessionDir(phone), phone, isMain: false, paired: false, codeRequested: false, dead: false,
    pairing: {
      onCode: async code => {
        const pretty = (code.match(/.{1,4}/g) || [code]).join('-')
        await sendViaMain(reg.jid, `🔑 Код для привязки бота к номеру ${phone} (скопируй следующее сообщение):`)
        await sendViaMain(reg.jid, pretty)
        await sendViaMain(reg.jid, `📲 Теперь: Настройки → Связанные устройства → Связывание устройства → По номеру телефона → вставь код.\nКод действует несколько минут. Не успел или не подошёл — напиши :get_code`)
      },
      onFail: e => abandonPairing(cfg, e?.message || 'ошибка'),
      onLinked: async () => {
        clearTimeout(cfg.timer); reg.state = 'linked'
        db.bots[phone] = { phone, jid: reg.jid, since: Date.now() }; save()
        await sendViaMain(reg.jid, msgConnected(phone))
      }
    }
  }
  bots[phone] = { cfg }
  cfg.timer = setTimeout(() => { if (!cfg.paired && reg.state === 'pairing') abandonPairing(cfg, 'код не был введён вовремя') }, 4 * 60 * 1000)
  startBot(cfg).catch(e => { console.error(e); abandonPairing(cfg, 'ошибка запуска') })
  return 'ok'
}
async function bootSubBots(){
  for (const phone of Object.keys(db.bots)) {
    if (!fs.existsSync(sessionDir(phone) + '/creds.json')) { console.log('Нет сохранённой сессии для', phone, '— убираю из списка'); delete db.bots[phone]; save(); continue }
    const cfg = { dir: sessionDir(phone), phone, isMain: false, paired: true, dead: false }
    bots[phone] = { cfg }
    startBot(cfg).catch(e => console.error('Ошибка запуска бота', phone, e))
    await new Promise(r => setTimeout(r, 3000))
  }
}

// ---------- БОТ ----------
async function startBot(botCfg){
  if (botCfg.dead) return
  const botKey = botCfg.isMain ? MAIN_KEY : botCfg.phone
  const { state, saveCreds } = await useMultiFileAuthState(botCfg.dir)
  // привязка по коду (если аккаунт ещё не привязан)
  if (botCfg.isMain && !state.creds.registered && phoneNumber === null && process.stdin.isTTY) {
    console.log('\nКак привязать WhatsApp?\n  • Просто нажми Enter — покажу QR-код\n  • Или введи номер бота с кодом страны, только цифры (пример: 77001234567) — покажу код из 8 символов')
    phoneNumber = (await ask('Номер (или Enter): ')).replace(/\D/g, '')
  }
  // используем версию протокола, встроенную в Baileys (стабильнее, чем автозагрузка самой свежей)
  const { version } = await fetchLatestWaWebVersion()
  console.log('WhatsApp Web Version:', version.join('.'))
  const sock = makeWASocket({ auth: state, version, logger: pino({ level: 'silent' }) })
  bots[botKey] = { sock, cfg: botCfg }
  sock.ev.on('creds.update', saveCreds)
  if (botCfg.isMain && !state.creds.registered && phoneNumber) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phoneNumber)
        console.log('\n==============================')
        console.log('  КОД ДЛЯ WHATSAPP:  ' + (code.match(/.{1,4}/g) || [code]).join('-'))
        console.log('==============================')
        console.log('Телефон: WhatsApp → Настройки → Связанные устройства → Привязать устройство → Привязать по номеру телефона → введи код\n')
      } catch (e) { console.error('Не удалось получить код:', e?.message || e) }
    }, 4000)
  }
  // привязка номера игрока (код уходит ему в личку через главного бота)
  let codeAsked = false
  const askCode = async () => {
    if (!botCfg.pairing || codeAsked || botCfg.codeRequested) return
    codeAsked = true; botCfg.codeRequested = true
    try { const code = await sock.requestPairingCode(botCfg.phone); await botCfg.pairing?.onCode(code) }
    catch (e) { console.error('Не удалось получить код для', botCfg.phone, e?.message || e); await botCfg.pairing?.onFail(e) }
  }

  // ---------- ДАННЫЕ ГРУППЫ (админы, номера участников) ----------
  const groupCache = {}
  async function getGroup(gJid, force){
    const c = groupCache[gJid]
    // не чаще раза в 20 сек при принудительном обновлении, иначе кэш живёт 2 минуты
    if(c && Date.now() - c.t < (force ? 20000 : 120000)) return c.m
    try {
      const meta = await sock.groupMetadata(gJid)
      groupCache[gJid] = { m: meta, t: Date.now() }
      for(const p of meta.participants || []){
        const lid = p.lid || (isLid(p.id) ? p.id : null), pn = p.jid || (!isLid(p.id) ? p.id : null)
        if(lid && pn) learn(lid, pn)
      }
      return meta
    } catch(e){
      groupCache[gJid] = { m: c?.m || null, t: Date.now() - (c?.m ? 0 : 100000) }
      console.error('groupMetadata не получен:', e?.message || e)
      return c?.m || null
    }
  }
  async function senderIsAdmin(gJid, raw, canonId){
    const meta = await getGroup(gJid, false)
    if(!meta) return false
    const mine = new Set([idNum(raw), idNum(canonId)])
    const lidOfMine = Object.keys(lidMap).find(k => lidMap[k] === idNum(canonId)); if(lidOfMine) mine.add(lidOfMine)
    return (meta.participants || []).some(p => p.admin && [p.id, p.jid, p.lid].filter(Boolean).some(x => mine.has(idNum(x))))
  }

  // ---------- БОТ РАБОТАЕТ ТОЛЬКО В ГРУППАХ С ТЕГОМ [bot_tfp_НОМЕР] В ОПИСАНИИ ----------
  const myNum = () => idNum(sock.user?.id) || botCfg.phone || ''
  async function groupEnabled(gJid){
    // Бот работает во всех группах. Ограничение по [bot_tfp_НОМЕР] отключено.
    return true
  }

  sock.ev.on('groups.update', ups => { for (const u of ups || []) if (u.id) delete groupCache[u.id] })

  // ---------- АНТИСПАМ: при шквале команд бот берёт кд 30 сек, чтобы WhatsApp не забанил ----------
  const flood = { times: [], until: 0, notified: new Set(), userTimes: new Map(), userUntil: new Map() }
  function floodCheck(id, chatJid){
    const now = Date.now(), sec = Math.round(FLOOD_CD_MS / 1000)
    if (flood.until > now) {
      if (flood.notified.has(chatJid)) return { silent: true }
      flood.notified.add(chatJid)
      return { text: `⏳ Слишком много команд одновременно! Бот на кд ${sec} сек, чтобы WhatsApp не забанил его за спам. Попробуйте чуть позже.` }
    }
    if (flood.until) { flood.until = 0; flood.notified.clear(); flood.times = [] }
    if ((flood.userUntil.get(id) || 0) > now) return { silent: true }
    const ut = (flood.userTimes.get(id) || []).filter(t => now - t < 10000); ut.push(now); flood.userTimes.set(id, ut)
    if (ut.length > FLOOD_USER_LIMIT) { flood.userUntil.set(id, now + FLOOD_CD_MS); flood.userTimes.delete(id); return { text: `⏳ ${nameOf(id)}, не спамь командами! Кд ${sec} сек.` } }
    flood.times = flood.times.filter(t => now - t < 10000); flood.times.push(now)
    if (flood.times.length > FLOOD_GLOBAL_LIMIT) { flood.until = now + FLOOD_CD_MS; flood.notified = new Set([chatJid]); return { text: `⏳ Слишком много команд одновременно! Бот на кд ${sec} сек, чтобы WhatsApp не забанил его за спам. Попробуйте чуть позже.` } }
    return null
  }

  // ---------- ЗАЯВКА НА БОТА: человек в личке пишет, зачем ему бот ----------
  async function onRegText(jid, sender, raw, msg){
    const reg = findRegByChat(jid, sender)
    if (!reg || reg.state !== 'awaiting_reason') return
    reg.reason = raw.slice(0, 1000); reg.state = 'pending'; reg.at = Date.now(); save()
    await sock.sendMessage(jid, { text: `✅ Заявка отправлена владельцу на рассмотрение.\nКогда он одобрит (:yes_register), я пришлю код для привязки.\n\nТвой тег для группы: [bot_tfp_${reg.phone}]${L}` }, { quoted: msg })
    for (const o of OWNERS) {
      if (o === idNum(jid)) continue
      try { await sock.sendMessage(o + '@s.whatsapp.net', { text: `📥 Заявка на бота\nНомер: ${reg.phone}\nНик: ${nameOf(sender)}\n\nЦель и группы:\n${reg.reason}\n\n✅ Одобрить: в личке с ним напиши :yes_register (или :yes_register ${reg.phone})\n❌ Отклонить: :no_register` }) } catch(e){}
    }
  }

  // запоминаем id собственных ответов бота, чтобы он не реагировал сам на себя,
  // но при этом реагировал на сообщения владельца, если бот привязан к его номеру
  const sentIds = new Set()
  const _send = sock.sendMessage.bind(sock)
  sock.sendMessage = async (...a) => {
    const r = await _send(...a)
    if (r?.key?.id) { sentIds.add(r.key.id); if (sentIds.size > 500) sentIds.delete(sentIds.values().next().value) }
    return r
  }
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr, isNewLogin }) => {
    const code = lastDisconnect?.error?.output?.statusCode
    const tag = botCfg.isMain ? 'главный' : botCfg.phone
    if (isNewLogin) botCfg.paired = true
    if (qr) { if (botCfg.isMain) qrcode.generate(qr, { small: true }); else askCode() }
    if (connection === 'open') {
      console.log('✅ Бот подключен (' + tag + ')')
      if (botCfg.pairing) { const p = botCfg.pairing; botCfg.pairing = null; try { await p.onLinked() } catch(e){ console.error(e) } }
    }
    if (connection === 'close') {
      console.log(`Соединение закрыто (${tag}), код:`, code, '|', lastDisconnect?.error?.message)
      if (botCfg.dead) return
      if (code === DisconnectReason.restartRequired) botCfg.paired = true // WhatsApp просит перезапуск сразу после успешной привязки
      if (code === DisconnectReason.loggedOut) {
        if (botCfg.isMain) console.log('❌ Вышли из аккаунта. Удали папку auth и запусти заново')
        else removeSubBot(botCfg, 'аккаунт вышел из связанных устройств')
        return
      }
      if (!botCfg.isMain && botCfg.pairing && !botCfg.paired) { await abandonPairing(botCfg, 'соединение закрыто до ввода кода'); return }
      setTimeout(() => startBot(botCfg).catch(e => console.error('Ошибка перезапуска:', e)), 3000)
    }
  })

  // ники из контактов WhatsApp + соответствие lid -> номер
  const onContacts = list => { for(const c of list || []){
    if(c.lid && c.id) learn(c.lid, c.id); else if(isLid(c.id) && c.phoneNumber) learn(c.id, c.phoneNumber)
    const nm = c.notify || c.name; if(c.id && nm) setName(c.id, nm)
  } }
  sock.ev.on('contacts.upsert', onContacts)
  sock.ev.on('contacts.update', onContacts)
  sock.ev.on('chats.phoneNumberShare', ({ lid, jid: pn }) => learn(lid, pn))

  // приветствие новых участников
  sock.ev.on('group-participants.update', async (upd) => {
    try {
      if(upd.action !== 'add') return
      const gJid = upd.id
      if(!(await groupEnabled(gJid))) return
      const cfg = welcomeCfg[gJid]
      if(!cfg || !cfg.text) return
      for(const p of (upd.participants || [])){
        const pid = canon(p)
        const name = nameOf(pid)
        const text = String(cfg.text).replace(/\{name\}/gi, name).replace(/\{user\}/gi, '@'+idNum(pid))
        if(cfg.image){
          try {
            const imgPayload = (typeof cfg.image === 'string' && fs.existsSync(cfg.image))
              ? { image: fs.readFileSync(cfg.image), caption: text, mentions: [pid] }
              : { image: { url: cfg.image }, caption: text, mentions: [pid] }
            await sock.sendMessage(gJid, imgPayload)
          } catch(e){
            await sock.sendMessage(gJid, { text: text, mentions: [pid] })
          }
        } else {
          await sock.sendMessage(gJid, { text: text, mentions: [pid] })
        }
      }
    } catch(e){ console.error('welcome error', e?.message || e) }
  })


  const dm = (to, t) => sock.sendMessage(to, { text: t })
  const sendHands = async (game) => { for(let pid of game.players){ let handStr = game.hands[pid].map((c,i)=>`${i+1}. ${c}`).join('\n'); await dm(pid, `🃏 Твои карты [Козырь: ${game.trump}]\n${handStr}\nСтавка: ${game.bet} ${VALUTA}`) } }

  // --- мафия: вспомогательные ---
  const listAlive = g => g.alive.map((p,i)=>`${i+1}. ${nameOf(p)}`).join('\n')
  const nightPrompt = async g => {
    for(const p of g.alive){
      const r = g.roles[p]
      const hint = r==='мафия'?':убить N' : r==='доктор'?':вылечить N' : r==='шериф'?':проверить N' : null
      if(hint) await dm(p, `🌃 НОЧЬ ${g.day}. Живые:\n${listAlive(g)}\nНапиши мне в ЛС: ${hint} (N — номер из списка)`)
    }
  }
  const checkWin = async gJid => {
    const g = mafia[gJid]; if(!g) return false
    const m = g.alive.filter(p=>g.roles[p]==='мафия').length, o = g.alive.length - m
    if(m===0 || m>=o){
      const t = m===0 ? '🏆 Победили МИРНЫЕ!' : '🏆 Победила МАФИЯ!'
      const winners = g.players.filter(p => m===0 ? g.roles[p]!=='мафия' : g.roles[p]==='мафия')
      winners.forEach(p => { const u = getUser(p); earn(u, REWARDS.mafia); u.wins++ })
      g.players.filter(p=>!winners.includes(p)).forEach(p => getUser(p).loses++)
      save()
      await dm(gJid, `${t}\nКаждому победителю +${REWARDS.mafia} ${VALUTA} (с амулетом больше)\nРоли: ${g.players.map(p=>nameOf(p)+' — '+g.roles[p]).join(', ')}${L}`)
      delete mafia[gJid]; return true
    }
    return false
  }
  const resolveNight = async gJid => {
    const g = mafia[gJid]; if(!g || g.phase!=='night' || !g.night.kill) return
    const docAlive = g.alive.some(p=>g.roles[p]==='доктор')
    if(docAlive && !g.night.healDone) return
    let res
    if(g.night.kill === g.night.heal) res = `☀️ ДЕНЬ ${g.day} — Доктор спас, никто не умер`
    else { g.alive = g.alive.filter(id=>id!==g.night.kill); res = `☀️ ДЕНЬ ${g.day} — Убили ${nameOf(g.night.kill)}` }
    g.phase = 'day'; g.night = {}; g.votes = {}
    await dm(gJid, `${res}\nЖивых: ${g.alive.length}\nГолосуйте: :мафия_голос @юзер${L}`)
    await checkWin(gJid)
  }

  async function handle(msg){
    if(!msg.message) return
    if(msg.key.fromMe && sentIds.has(msg.key.id)) return // свои ответы бота игнорируем
    // разворачиваем исчезающие/view-once обёртки
    let m = msg.message
    m = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m
    const jid = msg.key.remoteJid; if(!jid || jid==='status@broadcast') return
    const myId = idNum(sock.user?.id) + '@s.whatsapp.net'
    const isGroup = jid.endsWith('@g.us')
    // работаем только в группах, где в описании стоит [bot_tfp_НОМЕР_БОТА]
    if(isGroup && !(await groupEnabled(jid))) return
    const rawSender = msg.key.fromMe ? myId : (msg.key.participant || jid)
    // WhatsApp иногда сам подсказывает номер для lid-идентификатора
    if(msg.key.participant && msg.key.participantPn) learn(msg.key.participant, msg.key.participantPn)
    if(!isGroup && isLid(jid) && msg.key.senderPn) learn(jid, msg.key.senderPn)
    const ctx0 = m.extendedTextMessage?.contextInfo
    // если кого-то из участников знаем только как lid — подгружаем список участников группы (там есть номера)
    if(isGroup && [rawSender, ctx0?.participant, ...(ctx0?.mentionedJid || [])].some(x => isLid(x) && !lidMap[idNum(x)])) await getGroup(jid, true)
    const sender = canon(rawSender)
    if(msg.key.fromMe) setName(sender, sock.user?.name); else if(msg.pushName) setName(sender, msg.pushName)
    const num = nameOf(sender)

    const raw = (m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '').trim(); if(!raw) return
    if(raw.startsWith(':')) console.log(`📩 Команда ${botCfg.isMain ? 'главного' : botCfg.phone}: ${jid} -> ${raw}`)
    if(isGroup){ const su=getUser(sender); su.socialMessages=(su.socialMessages||0)+1; su.socialGroups[jid]=(su.socialGroups[jid]||0)+1; getQuests(su).msgs++; save() }
    // Отвечаем ТОЛЬКО на сообщения, начинающиеся с ":" (реакции 👍 выше работают без префикса)
    if(!raw.startsWith(':')){
      // в личке главного бота человек пишет, зачем ему бот (после :register_bot)
      if(!isGroup && botCfg.isMain && !msg.key.fromMe) await onRegText(jid, sender, raw, msg)
      return
    }
    const body = raw.slice(1).trim(); if(!body) return
    const text = body.toLowerCase(); const args = body.split(/\s+/); let cmd = text.split(/\s+/)[0]
    // Поддерживаем как :матис_легкий, так и :матис легкий / :матис сложный
    if(cmd === 'матис' && ['легкий','лёгкий','сложный'].includes((args[1]||'').toLowerCase())) {
      const mode = (args[1]||'').toLowerCase().replace('ё','е')
      cmd = mode === 'сложный' ? 'матис_сложный' : 'матис_легкий'
      args.splice(1, 1)
    }
    const user = getUser(sender)
    const ctx = m.extendedTextMessage?.contextInfo
    const rpTarget = ctx?.mentionedJid?.[0] ? canon(ctx.mentionedJid[0]) : undefined; const quotedParticipant = ctx?.participant ? canon(ctx.participant) : undefined
    const targetNum = rpTarget ? nameOf(rpTarget) : 'кого-то'
    const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: msg })
    const isOwner = isOwnerId(sender) || isOwnerId(rawSender)
    // админ группы (проверяем по настоящим данным группы WhatsApp)
    let adminCache
    const isAdmin = async () => {
      if(!isGroup) return false
      if(adminCache === undefined){
        try { adminCache = await senderIsAdmin(jid, rawSender, sender) } catch(e){ console.error('Не смог проверить админа:', e?.message || e); adminCache = false }
      }
      return adminCache
    }
    // модератор = влд ИЛИ модер бота ИЛИ админ группы
    const canMod = async () => isOwner || user.moder || await isAdmin()
    const NO_MOD = `❌ Это могут только админы группы, модеры и владелец${L}`

    // ---------- МАФИЯ В ЛС (выбор цели по номеру) ----------
    if(!isGroup){
      for(let gJid in mafia){
        const g = mafia[gJid]; if(g.phase!=='night' || !g.alive.includes(sender)) continue
        const role = g.roles[sender]; const target = g.alive[parseInt(args[1])-1]
        if(cmd==='убить' && role==='мафия'){
          if(!target){ await dm(sender,'❌ :убить N (номер из списка)'); return }
          g.night.kill = target; await dm(sender,`🔪 Выбрал ${nameOf(target)}`)
          await dm(gJid,`🌃 Мафия сделала выбор...${L}`); await resolveNight(gJid); return
        }
        if(cmd==='вылечить' && role==='доктор'){
          if(!target){ await dm(sender,'❌ :вылечить N (номер из списка)'); return }
          g.night.heal = target; g.night.healDone = true; await dm(sender,`💉 Лечишь ${nameOf(target)}`)
          await resolveNight(gJid); return
        }
        if(cmd==='проверить' && role==='шериф'){
          if(!target){ await dm(sender,'❌ :проверить N (номер из списка)'); return }
          await dm(sender,`🔍 ${nameOf(target)}: ${g.roles[target]==='мафия'?'МАФИЯ 🔪':'НЕ мафия ✅'}`); return
        }
      }
      // в личке работают все команды, кроме групповых
      if(/^(ттт|крестики|мафия_|кик|пред|закрыть_чат|открыть_чат)/.test(text)) return reply(`❌ Эта команда работает только в группе${L}`)
    }

    // ---------- МЕНЮ ----------
    if(['меню','алл','алл_меню'].includes(text)) return reply(menu_main)
    if(['алл_игры','игры'].includes(text)) return reply(menu_games)
    if(['алл_отн','отн'].includes(text)) return reply(menu_otn)
    if(['км_модер','модер'].includes(text)) return reply(menu_moder)
    if(text==='мой_id'){
      const adm = isGroup ? ((await isAdmin()) ? 'да' : 'нет') : '—'
      return reply(`🆔 Твой ID: ${idNum(rawSender)}${isLid(rawSender)?' (скрытый, lid)':''}\n📱 Номер для бота: ${idNum(sender)}${isLid(sender)?' (не определён)':''}\n👑 Владелец: ${isOwner?'да':'нет'}\n🛡️ Админ группы: ${adm}\n🏷️ Твой ник: ${num}${L}`)
    }

    if(['алл_клан_меню','клан_меню'].includes(text)) return reply(menu_clans)
    if(['алл_экономика','экономика'].includes(text)) return reply(menu_economy)
    if(['алл_рп','рп'].includes(text)) return reply(menu_rp)

    // ---------- КАК ПОДКЛЮЧИТЬ БОТА ----------
    if(['подключить_бота','как_подключить','подключение_бота','register_help'].includes(cmd)) return reply(menu_connect)

    // ---------- СТИКЕР ИЗ КАРТИНКИ ----------
    if(cmd==='стикер' || cmd==='sticker'){
      const qm = ctx?.quotedMessage
      const img = m.imageMessage || qm?.imageMessage || qm?.ephemeralMessage?.message?.imageMessage || qm?.viewOnceMessage?.message?.imageMessage || qm?.viewOnceMessageV2?.message?.imageMessage
      if(!img) return reply(`❌ Отправь картинку с подписью :стикер или ответь на картинку командой :стикер${L}`)
      if(!sharp) return reply(`❌ На сервере не установлен модуль sharp. Выполни: npm install${L}`)
      try {
        const key = m.imageMessage ? msg.key : { remoteJid: jid, id: ctx?.stanzaId, participant: ctx?.participant, fromMe: false }
        const buf = await downloadMediaMessage({ key, message: { imageMessage: img } }, 'buffer', {}, { logger: pino({ level:'silent' }), reuploadRequest: sock.updateMediaMessage })
        const webp = await sharp(buf).resize(512, 512, { fit:'contain', background:{ r:0, g:0, b:0, alpha:0 } }).webp({ quality: 80 }).toBuffer()
        await sock.sendMessage(jid, { sticker: webp }, { quoted: msg })
      } catch(e){ console.error('sticker', e); return reply(`❌ Не получилось сделать стикер: ${e?.message||e}${L}`) }
      return
    }

    // ---------- ЕЖЕДНЕВНЫЕ ЗАДАНИЯ (выполненные награды выдаются при вызове :задания) ----------
    if(cmd==='задания' || cmd==='задание'){
      const q = getQuests(user); let paid = 0; const lines = []
      QUESTS.forEach((t,i)=>{
        const cur = Math.min(t.goal, t.progress(user,q)); let status
        if(q.claimed[t.id]) status = '✅ выполнено'
        else if(cur >= t.goal){ const gain = earn(user, t.reward); q.claimed[t.id] = true; paid += gain; status = `🎁 получено +${gain} ${VALUTA}` }
        else status = `⏳ награда +${t.reward} ${VALUTA}`
        lines.push(`${i+1}. ${t.title}\n   ${cur}/${t.goal} — ${status}`)
      })
      save()
      return reply(`📋 ЗАДАНИЯ НА СЕГОДНЯ\n🔄 Обновятся через ${fmtLeft(msToReset())}\n\n${lines.join('\n')}\n${paid?`\n💰 Получено за задания: +${paid} ${VALUTA}`:''}\n💰 Баланс: ${user.balance} ${VALUTA}${L}`)
    }

    // ---------- АМУЛЕТЫ НА ДЕНЬГИ ----------
    if(['амулет_на_деньгих','амулет_на_деньгиx','амулет_на_деньги','амулеты'].includes(cmd) || cmd==='купить_амулет'){
      if(!user.amulets) user.amulets = {}
      let want = null
      if(cmd==='купить_амулет') want = args[1] || ''
      else if((args[1]||'').toLowerCase()==='купить') want = args[2] || ''
      if(want !== null){
        const k = amuletKey(want)
        if(!k) return reply(`❌ Пиши: :купить_амулет бомж / тфп / элита${L}`)
        const a = AMULETS[k]
        if((user.amulets[k]||0) > 0) return reply(`❌ У тебя уже есть ${amuletLabel(k)}${L}`)
        if(user.balance < a.price) return reply(`❌ ${a.name} стоит ${a.price} ${VALUTA}. У тебя ${user.balance}${L}`)
        user.balance -= a.price; user.amulets[k] = 1; save()
        return reply(`✅ Куплен ${amuletLabel(k)}!\n📈 Твой множитель наград: ×${amuletMult(user)}\n💰 Баланс: ${user.balance} ${VALUTA}${L}`)
      }
      const mine = Object.keys(AMULETS).filter(k=>(user.amulets[k]||0)>0).map(k=>amuletLabel(k)+(freeAmulets(user,k)<1?' (на рынке)':''))
      return reply(`🧿 АМУЛЕТЫ НА ДЕНЬГИ\nУвеличивают награды за игры, мини-игры и задания.\n\n${Object.keys(AMULETS).map(k=>`${AMULETS[k].emoji} ${AMULETS[k].name} — ×${AMULETS[k].mult} к деньгам — ${AMULETS[k].price} ${VALUTA}`).join('\n')}\n\n🛒 Купить: :купить_амулет бомж / тфп / элита\n🏪 Амулеты можно продавать на рынке: :рынок\n\n🎒 У тебя: ${mine.join(', ')||'нет'}\n📈 Твой множитель: ×${amuletMult(user)} (работает самый сильный амулет)${L}`)
    }

    // ---------- РЫНОК ----------
    if(cmd==='рынок' || cmd==='рынок_мои'){
      marketSweep()
      const typeFilter = ({амулеты:'amulet',амулет:'amulet',роли:'role',роль:'role',кланы:'clan',клан:'clan'})[(args[1]||'').toLowerCase()]
      let list = db.market.slice().sort((a,b)=>b.id-a.id)
      if(cmd==='рынок_мои') list = list.filter(l=>l.seller===sender)
      else if(typeFilter) list = list.filter(l=>l.type===typeFilter)
      const shown = list.slice(0,15)
      const head = cmd==='рынок_мои' ? '📋 ТВОИ ЛОТЫ' : '🏪 РЫНОК'
      const body2 = shown.length ? shown.map(fmtListing).join('\n\n') : (cmd==='рынок_мои' ? 'У тебя нет лотов.' : 'Пока ничего не продаётся.')
      return reply(`${head}\n(цифра слева — номер лота)\n\n${body2}${list.length>shown.length?`\n\n…и ещё ${list.length-shown.length}`:''}\n\n🛒 Купить: :рынок_купить НОМЕР\n📤 Выставить: :рынок_продать амулет элита 3000 | :рынок_продать роль 3000 | :рынок_продать клан 5000\n❌ Снять: :рынок_снять НОМЕР\n🔎 Фильтр: :рынок амулеты / роли / кланы\n💡 Выставить лот стоит ${MARKET_LIST_COST} ${VALUTA}, срок — ${MARKET_DAYS} дней.${L}`)
    }
    if(cmd==='рынок_продать'){
      marketSweep()
      const usage = `❌ Формат:\n:рынок_продать амулет элита 3000\n:рынок_продать роль 3000\n:рынок_продать клан 5000\nВыставить лот стоит ${MARKET_LIST_COST} ${VALUTA}, срок ${MARKET_DAYS} дней.${L}`
      const kind = (args[1]||'').toLowerCase(); let type, item, priceStr
      if(['амулет','амулеты'].includes(kind)){ type='amulet'; item=amuletKey(args[2]); priceStr=args[3] }
      else if(['роль','роли'].includes(kind)){ type='role'; item=user.role; priceStr=args[2] }
      else if(kind==='клан'){ type='clan'; item=user.clan; priceStr=args[2] }
      else return reply(usage)
      const price = toInt(priceStr)
      if(!price || price < 10 || price > 100000000) return reply(usage)
      if(db.market.filter(l=>l.seller===sender).length >= MAX_LISTINGS) return reply(`❌ Можно держать максимум ${MAX_LISTINGS} лотов. Сними лишний: :рынок_снять НОМЕР${L}`)
      if(type==='amulet'){
        if(!item) return reply(usage)
        if(freeAmulets(user,item) < 1) return reply(`❌ У тебя нет свободного ${amuletLabel(item)} (или он уже на рынке)${L}`)
      } else if(type==='role'){
        if(!item) return reply(`❌ У тебя нет роли для продажи${L}`)
        if(db.market.some(l=>l.type==='role' && l.seller===sender)) return reply(`❌ Твоя роль уже выставлена на рынок${L}`)
      } else {
        if(!item || !db.clans[item]) return reply(`❌ Ты не в клане${L}`)
        if(db.clans[item].leader!==sender) return reply(`❌ Продать клан может только его влд (лидер): ${nameOf(db.clans[item].leader)}${L}`)
        if(isClanListed(item)) return reply(`❌ Этот клан уже выставлен на рынок${L}`)
      }
      if(user.balance < MARKET_LIST_COST) return reply(`❌ Выставить лот стоит ${MARKET_LIST_COST} ${VALUTA}. У тебя ${user.balance}${L}`)
      user.balance -= MARKET_LIST_COST
      const l = { id: ++db.marketSeq, type, item, seller: sender, price, created: Date.now(), expires: Date.now() + MARKET_DAYS*86400000 }
      db.market.push(l); save()
      return reply(`✅ Выставлено на рынок!\n\n${fmtListing(l)}\n\n💸 За выставление списано ${MARKET_LIST_COST} ${VALUTA}. Баланс: ${user.balance}\n❌ Снять: :рынок_снять ${l.id}${L}`)
    }
    if(cmd==='рынок_снять'){
      marketSweep()
      const id = toInt(args[1]); let l
      if(id) l = db.market.find(x=>x.id===id)
      else { const mine = db.market.filter(x=>x.seller===sender); if(mine.length===1) l = mine[0]; else return reply(`❌ Укажи номер лота: :рынок_снять НОМЕР (свои лоты: :рынок_мои)${L}`) }
      if(!l) return reply(`❌ Лот не найден${L}`)
      if(l.seller!==sender && !isOwner) return reply(`❌ Это не твой лот${L}`)
      db.market = db.market.filter(x=>x.id!==l.id); save()
      return reply(`✅ Лот №${l.id} (${listingItemLabel(l)}) снят с продажи, предмет остался у владельца.\n(Оплата за выставление не возвращается)${L}`)
    }
    if(cmd==='рынок_купить'){
      marketSweep()
      const id = toInt(args[1]); const l = id ? db.market.find(x=>x.id===id) : null
      if(!l) return reply(`❌ Лот не найден. Смотри :рынок\nФормат: :рынок_купить НОМЕР${L}`)
      if(l.seller===sender) return reply(`❌ Это твой лот. Снять с продажи: :рынок_снять ${l.id}${L}`)
      if(user.balance < l.price) return reply(`❌ Лот стоит ${l.price} ${VALUTA}. У тебя ${user.balance}${L}`)
      if(!user.amulets) user.amulets = {}
      if(l.type==='amulet' && (user.amulets[l.item]||0) > 0) return reply(`❌ У тебя уже есть ${amuletLabel(l.item)}${L}`)
      if(l.type==='role' && user.role) return reply(`❌ У тебя уже есть роль: ${user.role}${L}`)
      if(l.type==='clan' && user.clan && user.clan!==l.item) return reply(`❌ Ты состоишь в клане ${user.clan}. Сначала выйди: :выйти_клан${L}`)
      const seller = getUser(l.seller); const fee = pctFee(l.price, MARKET_FEE_PCT)
      user.balance -= l.price; seller.balance += l.price - fee
      let extra = ''
      if(l.type==='amulet'){ seller.amulets[l.item] = (seller.amulets[l.item]||1) - 1; user.amulets[l.item] = (user.amulets[l.item]||0) + 1 }
      else if(l.type==='role'){ seller.role = ''; user.role = l.item }
      else {
        const c = db.clans[l.item]
        c.members = c.members.filter(x=>x!==l.seller); seller.clan = null
        if(!c.members.includes(sender)) c.members.push(sender)
        c.leader = sender; user.clan = l.item
        extra = `\n👑 Ты новый влд клана ${l.item}! Прежний влд (${nameOf(l.seller)}) вышел из клана.`
      }
      db.market = db.market.filter(x=>x.id!==l.id); save()
      return reply(`✅ Куплено: ${listingItemLabel(l)}\n👤 У: ${nameOf(l.seller)}\n💸 Цена: ${l.price} ${VALUTA} (комиссия ${MARKET_FEE_PCT}% = ${fee} удержана с продавца)\n💰 Баланс: ${user.balance} ${VALUTA}${extra}${L}`)
    }

    // ---------- ПОДКЛЮЧЕНИЕ БОТА ДРУГОМУ ЧЕЛОВЕКУ (только в личке главного бота) ----------
    if(cmd==='register_bot'){
      if(!botCfg.isMain) return reply(`❌ Подключение ботов работает только в личке главного бота: ${MAIN_NUMBER}${L}`)
      if(isGroup) return reply(`❌ Напиши мне в личку (${MAIN_NUMBER}): :register_bot${L}`)
      const phone = isLid(sender) ? (args[1]||'').replace(/\D/g,'') : idNum(sender)
      if(!/^\d{10,15}$/.test(phone)) return reply(`❌ Не могу определить твой номер. Напиши с номером: :register_bot 77001234567${L}`)
      if(phone===MAIN_NUMBER) return reply(`❌ Это номер главного бота${L}`)
      if(db.bots[phone]) return reply(`✅ На номер ${phone} бот уже подключён.\nТег для группы: [bot_tfp_${phone}]${L}`)
      const old = db.regs[phone]
      if(old && old.state==='pairing') return reply(`⏳ Код уже выслан. Не пришёл или истёк — напиши :get_code${L}`)
      if(old && old.state==='approved') return reply(`✅ Заявка уже одобрена. Напиши :get_code, чтобы получить код${L}`)
      if(old && old.state==='pending') return reply(`⏳ Заявка уже на рассмотрении у владельца${L}`)
      db.regs[phone] = { phone, jid, state:'awaiting_reason', at: Date.now() }; save()
      return reply(`🤖 ЗАЯВКА НА ПОДКЛЮЧЕНИЕ БОТА\nНомер: ${phone}\n\nТеперь ОДНИМ сообщением (без двоеточия в начале) напиши:\n• в каких целях будешь использовать бота\n• в каких группах (названия или ссылки)\n\nЭто нужно, чтобы не испортить репутацию бота — а то мало куда он попадёт.\nПотом владелец рассмотрит заявку, и если одобрит — тебе придёт код для привязки.\n\nПодробнее: :подключить_бота${L}`)
    }
    if(cmd==='yes_register' || cmd==='no_register'){
      if(!botCfg.isMain) return
      if(!isOwner) return reply(`❌ Это может только владелец ${MAIN_NUMBER}${L}`)
      const argPhone = (args[1]||'').replace(/\D/g,'')
      const reg = argPhone ? db.regs[argPhone] : (!isGroup ? findRegByChat(jid, canon(jid)) : null)
      if(!reg) return reply(`❌ Заявка не найдена. Напиши :yes_register в личке с этим человеком или укажи номер: :yes_register 77001234567${L}`)
      if(reg.state==='linked') return reply(`ℹ️ Бот уже подключён к номеру ${reg.phone}${L}`)
      if(cmd==='no_register'){ delete db.regs[reg.phone]; save(); await sendViaMain(reg.jid, `❌ Заявка на подключение бота отклонена владельцем.`); return reply(`❌ Заявка ${reg.phone} отклонена${L}`) }
      if(reg.state==='pairing') return reply(`⏳ Код для ${reg.phone} уже выслан${L}`)
      reg.state = 'approved'; save()
      await sendViaMain(reg.jid, `✅ Заявка одобрена! Сейчас пришлю код для привязки.`)
      const r = await beginPairing(reg)
      if(r==='limit') return reply(`❌ Достигнут лимит подключённых ботов (${MAX_BOTS})${L}`)
      if(r==='busy') return reply(`⏳ Для ${reg.phone} уже идёт привязка${L}`)
      return reply(`✅ Заявка ${reg.phone} одобрена, код отправлен в личку.${L}`)
    }
    if(cmd==='get_code'){
      if(!botCfg.isMain) return
      const reg = findRegByChat(jid, sender)
      if(!reg) return reply(`❌ Заявки нет. Сначала напиши :register_bot${L}`)
      if(reg.state==='linked') return reply(`✅ Бот уже подключён. Тег для группы: [bot_tfp_${reg.phone}]${L}`)
      if(reg.state==='pairing') return reply(`⏳ Код уже выслан, подожди пару минут (или смотри сообщения выше)${L}`)
      if(reg.state!=='approved') return reply(`⏳ Заявка ещё не одобрена владельцем${L}`)
      const r = await beginPairing(reg)
      if(r==='limit') return reply(`❌ Достигнут лимит подключённых ботов (${MAX_BOTS}). Попробуй позже${L}`)
      if(r==='busy') return reply(`⏳ Привязка уже идёт${L}`)
      return reply(`🔑 Генерирую новый код...${L}`)
    }
    if(cmd==='боты'){
      if(!isOwner) return reply(`❌ Только владелец${L}`)
      const rows = Object.values(db.bots).map(b=>`• ${b.phone} — ${bots[b.phone]?.sock?.user ? '🟢 онлайн' : '🔴 офлайн'}`)
      return reply(`🤖 ПОДКЛЮЧЁННЫЕ БОТЫ (${rows.length}/${MAX_BOTS})\n${rows.join('\n')||'Пока нет'}${L}`)
    }
    if(cmd==='отключить_бота'){
      if(!isOwner) return reply(`❌ Только владелец${L}`)
      const phone = (args[1]||'').replace(/\D/g,''); const b = db.bots[phone]
      if(!b) return reply(`❌ Бот с номером ${phone||'?'} не найден. Список: :боты${L}`)
      removeSubBot(bots[phone]?.cfg || { phone }, 'отключён владельцем')
      return reply(`✅ Бот ${phone} отключён${L}`)
    }

    if(text==='магазин') return reply(`🛒 МАГАЗИН\n🎩 Бомж — 500 ${VALUTA}\n👑 Элита — 3000 ${VALUTA}\n✨ Кастомная роль — 4000 ${VALUTA}\n\n:купить_роль бомж\n:купить_роль элита\n:создать_кастом_роль Название${L}`)
    if(cmd==='купить_роль'){
      const role=(args[1]||'').toLowerCase(); const prices={бомж:500,элита:3000};
      if(!prices[role]) return reply(`❌ Доступно: :купить_роль бомж или :купить_роль элита${L}`)
      if(user.role) return reply(`❌ У тебя уже есть роль: ${user.role}${L}`)
      if(user.balance<prices[role]) return reply(`❌ Нужно ${prices[role]} ${VALUTA}. У тебя ${user.balance}${L}`)
      user.balance-=prices[role]; user.role=role==='бомж'?'Бомж':'Элита'; save(); return reply(`✅ Куплена роль ${user.role}!${L}`)
    }
    if(cmd==='создать_кастом_роль'){
      const roleName=body.slice('создать_кастом_роль'.length).trim();
      if(!roleName) return reply(`❌ Пример: :создать_кастом_роль Легенда${L}`)
      if(user.role) return reply(`❌ У тебя уже есть роль: ${user.role}${L}`)
      if(user.balance<4000) return reply(`❌ Кастомная роль стоит 4000 ${VALUTA}. У тебя ${user.balance}${L}`)
      if(roleName.length>30) return reply(`❌ Название роли максимум 30 символов${L}`)
      user.balance-=4000; user.role=roleName.replace(/\s+/g,' ').slice(0,30); save(); return reply(`✅ Создана кастомная роль: ${user.role}!${L}`)
    }
    if(cmd==='перевод'){
      const amount=toInt(args[1]); const target=rpTarget||quotedParticipant;
      if(!amount || !target) return reply(`❌ Формат: :перевод 500 @пользователь${L}`)
      if(target===sender) return reply(`❌ Себе переводить нельзя${L}`)
      const fee = pctFee(amount, TRANSFER_FEE_PCT)
      if(user.balance<amount+fee) return reply(`❌ Недостаточно средств. Нужно ${amount} + комиссия ${TRANSFER_FEE_PCT}% (${fee}) = ${amount+fee}. Баланс: ${user.balance}${L}`)
      const tu=getUser(target); user.balance-=amount+fee; tu.balance+=amount; save(); return reply(`💸 Перевод выполнен: ${amount} ${VALUTA} → ${nameOf(target)}\n🧾 Комиссия ${TRANSFER_FEE_PCT}%: ${fee} ${VALUTA} (списана с тебя сверху)\n💰 Баланс: ${user.balance} ${VALUTA}${L}`)
    }
    if(cmd==='money-_' || cmd==='money-'){
      if(!isOwner) return reply(`❌ Только владелец 77778071033${L}`)
      const amount=toInt(args[1]); const target=rpTarget||quotedParticipant;
      if(!amount || !target) return reply(`❌ Формат: :money-_ 1000 @пользователь${L}`)
      const tu=getUser(target); const removed=Math.min(amount,Math.max(0,tu.balance)); tu.balance-=removed; save(); return reply(`💸 У ${nameOf(target)} списано ${removed} ${VALUTA}. Баланс: ${tu.balance}${L}`)
    }
    if(cmd==='топ_соо'){
      if(!isGroup) return reply(`❌ :топ_соо работает только в группах${L}`)
      const rows=Object.values(db.users).filter(u=>u.socialGroups?.[jid]).sort((a,b)=>(b.socialGroups[jid]||0)-(a.socialGroups[jid]||0)).slice(0,10)
      return reply(`👥 ТОП АКТИВНЫХ В ЭТОЙ ГРУППЕ\n\n${rows.map((u,i)=>`${i+1}. ${nameOf(u.id)} — ${u.socialGroups[jid]||0} сообщений`).join('\n')||'Пока нет статистики'}${L}`)
    }

    // ---------- СЛОВА ----------
    if(cmd==='слова'){
      if(!isGroup) return reply(`❌ :слова работает только в группе${L}`)
      if(wordGames[jid]) return reply(`📝 Игра уже идёт: ${wordGames[jid].players.map(x=>nameOf(x)).join(' vs ')}${L}`)
      if(wordQueue[jid] && wordQueue[jid]!==sender){
        const a=wordQueue[jid]; delete wordQueue[jid]; wordGames[jid]=newWordGame(a,sender); const g=wordGames[jid];
        const startTurnTimer = (game, chatJid) => {
          if(game.timer) clearTimeout(game.timer);
          const limit = game.turnTime;
          game.timer = setTimeout(async () => {
            if(!wordGames[chatJid] || wordGames[chatJid] !== game) return;
            const loser = game.turn;
            const winner = game.players.find(x => x !== loser);
            const pot = (game.score[loser]||0) + (game.score[winner]||0);
            if(winner){ const wu = getUser(winner); wu.balance += pot; wu.wins = (wu.wins||0)+1; }
            getUser(loser).loses = (getUser(loser).loses||0)+1;
            save();
            delete wordGames[chatJid];
            try { await sock.sendMessage(chatJid, { text: `⏰ ВРЕМЯ ВЫШЛО!\n${nameOf(loser)} не успел за ${limit} сек.\n🏆 Победитель: ${nameOf(winner)}\n💰 Забрал ${pot} ${VALUTA} (все очки за слова)${L}` }) } catch(e){}
          }, limit * 1000);
        };
        startTurnTimer(g, jid);
        return reply(`📝 СОПЕРНИК НАЙДЕН!\n${nameOf(a)} 🆚 ${nameOf(sender)}\n\nСтартовое слово: ${g.current}\nХодит ${nameOf(g.turn)} — напиши :${lastPlayableLetter(g.current)}...\n⏱ На ход: ${g.turnTime} сек (с каждым словом таймер уменьшается до 10 сек)\nЗа каждое верное слово +3 ${VALUTA}. Повторять слова нельзя.${L}`)
      }
      wordQueue[jid]=sender; return reply(`📝 ПОИСК СОПЕРНИКА...\n${num} ждёт второго игрока. Другой игрок должен написать :слова.${L}`)
    }
    if(cmd==='слова_стоп'){
      if(wordGames[jid]){ const g=wordGames[jid]; if(!g.players.includes(sender)&&!(await canMod())) return reply(`❌ Только игрок, админ или модер${L}`); if(g.timer) clearTimeout(g.timer); delete wordGames[jid]; return reply(`🛑 Игра «Слова» остановлена.${L}`) }
      if(wordQueue[jid]===sender||(await canMod())){ delete wordQueue[jid]; return reply(`🛑 Поиск соперника остановлен.${L}`) }
      return reply(`❌ У тебя нет активного поиска.${L}`)
    }
    // ВАЖНО: ход в словах принимаем только от игрока и только если это не команда бота,
    // иначе :пинг, :стата и т.д. (они тоже есть в словаре) блокировались бы во время игры
    if(wordGames[jid] && !RESERVED_CMDS.has(cmd) && wordGames[jid].players.includes(sender) && wordSet.has(normalizeWord(cmd))){
      const g=wordGames[jid]
      if(g.turn!==sender) return reply(`❌ Сейчас ходит ${nameOf(g.turn)}${L}`)
      const w=normalizeWord(cmd); const need=lastPlayableLetter(g.current)
      if(!w || w.length<3) return reply(`❌ Напиши нормальное слово минимум из 3 букв${L}`)
      if(firstPlayableLetter(w)!==need) return reply(`❌ Нужно слово на букву «${need.toUpperCase()}»${L}`)
      if(!wordSet.has(w)) return reply(`❌ Такого слова нет в словаре.${L}`)
      if(g.used.includes(w)) return reply(`❌ Это слово уже использовали.${L}`)
      // нельзя начинать на ь ъ ы
      if('ьъы'.includes(firstPlayableLetter(w))) return reply(`❌ Слово не может начинаться на «ь», «ъ» или «ы»${L}`)
      g.used.push(w); const gain3 = earn(user, 3); g.score[sender]=(g.score[sender]||0)+3; g.current=w; g.turn=g.players.find(x=>x!==sender); 
      // уменьшаем таймер с каждым словом (мин 10 сек)
      g.turnTime = Math.max(10, (g.turnTime||30) - 2);
      if(g.timer) clearTimeout(g.timer);
      const limit = g.turnTime;
      g.timer = setTimeout(async () => {
        if(!wordGames[jid] || wordGames[jid] !== g) return;
        const loser = g.turn;
        const winner = g.players.find(x => x !== loser);
        const pot = (g.score[loser]||0) + (g.score[winner]||0);
        if(winner){ const wu = getUser(winner); wu.balance += pot; wu.wins = (wu.wins||0)+1; }
        getUser(loser).loses = (getUser(loser).loses||0)+1;
        save();
        delete wordGames[jid];
        try { await sock.sendMessage(jid, { text: `⏰ ВРЕМЯ ВЫШЛО!\n${nameOf(loser)} не успел за ${limit} сек.\n🏆 Победитель: ${nameOf(winner)}\n💰 Забрал ${pot} ${VALUTA} (все очки за слова)${L}` }) } catch(e){}
      }, limit * 1000);
      save()
      return reply(`✅ ${nameOf(sender)}: ${w}\n💰 +${gain3} ${VALUTA}\n➡️ Следующее слово на «${lastPlayableLetter(w).toUpperCase()}»\n⏱ На ход: ${g.turnTime} сек\n📊 ${nameOf(g.players[0])}: ${g.score[g.players[0]]} | ${nameOf(g.players[1])}: ${g.score[g.players[1]]}${L}`)
    }

    // ---------- СВАДЬБА И ДЕТИ ----------
    if(cmd==='свадьба'){
      if(!rpTarget) return reply(`❌ Формат: :свадьба @пользователь${L}`)
      if(rpTarget===sender) return reply(`❌ Нельзя жениться на себе${L}`)
      const partner=getUser(rpTarget); if(user.marriage||partner.marriage) return reply(`❌ Кто-то из вас уже состоит в браке${L}`)
      pendingMarriages[rpTarget] = { from: sender, at: Date.now() }
      return reply(`💍 ${num} предлагает ${targetNum} пожениться!\n\n${targetNum}, напиши :подтвердить_свадьба чтобы согласиться.\nПредложение действует 5 минут.${L}`)
    }
    if(cmd==='подтвердить_свадьба' || cmd==='подтвердить_свадьбу'){
      const prop = pendingMarriages[sender]
      if(!prop) return reply(`❌ Тебе никто не предлагал свадьбу. Или предложение истекло.${L}`)
      if(Date.now() - prop.at > 5*60*1000){ delete pendingMarriages[sender]; return reply(`❌ Предложение истекло (5 мин).${L}`) }
      const fromId = prop.from
      const proposer = getUser(fromId)
      if(proposer.marriage || user.marriage){ delete pendingMarriages[sender]; return reply(`❌ Кто-то из вас уже в браке${L}`) }
      proposer.marriage = sender; user.marriage = fromId; delete pendingMarriages[sender]; save()
      return reply(`💍 ${nameOf(fromId)} и ${num} теперь муж и жена! ❤️ Поздравляем!${L}`)
    }
    if(cmd==='развод'){
      if(!user.marriage) return reply(`❌ Ты не состоишь в браке${L}`)
      const partner=getUser(user.marriage); const pn=nameOf(user.marriage); user.marriage=null; if(partner.marriage===sender) partner.marriage=null; save(); return reply(`💔 Развод с ${pn} оформлен.${L}`)
    }
    if(cmd==='ребенок'){
      if(!user.marriage) return reply(`❌ Сначала нужна свадьба${L}`)
      const gender=(args[1]||'').toLowerCase(); if(!['мальчик','девочка'].includes(gender)) return reply(`❌ Пиши: :ребенок мальчик или :ребенок девочка${L}`)
      const child={id:Date.now().toString(),gender, bornAt:Date.now()}; user.children.push(child); const partner=getUser(user.marriage); partner.children=partner.children||[]; partner.children.push(child); save(); return reply(`👶 У вас появился ${gender}!\nВозраст: 0 лет${L}`)
    }
    if(cmd==='дети'){
      if(!user.children?.length) return reply(`👶 Детей пока нет.${L}`)
      return reply(`👨‍👩‍👧 ДЕТИ\n\n${user.children.map((c,i)=>`${i+1}. ${c.gender}, ${Math.floor((Date.now()-c.bornAt)/(365.25*86400000))} лет`).join('\n')}${L}`)
    }
    if(cmd==='удалить_ребенка'){
      const i=(parseInt(args[1])-1); if(!user.children?.[i]) return reply(`❌ Такого ребёнка нет. :дети${L}`)
      const child=user.children[i]; user.children.splice(i,1); if(user.marriage){ const partner=getUser(user.marriage); partner.children=(partner.children||[]).filter(c=>c.id!==child.id) } save(); return reply(`🗑️ Ребёнок №${i+1} удалён.${L}`)
    }

    // ---------- КЛАНОВАЯ ВОЙНА (на войсках, монетки не списываются) ----------
    if(cmd==='клан_купить_войско' || cmd==='купить_войско'){
      const c = user.clan && db.clans[user.clan]
      if(!c) return reply(`❌ Ты не в клане${L}`)
      const n = toInt(args[1])
      if(!n || n > 100000) return reply(`❌ Формат: :клан_купить_войско 10\n1 солдат = ${SOLDIER_PRICE} ${VALUTA}${L}`)
      const cost = n * SOLDIER_PRICE
      if(user.balance < cost) return reply(`❌ ${n} солдат стоят ${cost} ${VALUTA}, а у тебя ${user.balance} ${VALUTA}${L}`)
      user.balance -= cost; c.army = (c.army || 0) + n; save()
      return reply(`🪖 Ты купил ${n} солдат для клана ${user.clan}!\n💸 Потрачено: ${cost} ${VALUTA}\n⚔️ Войско клана: ${c.army}\n💰 Твой баланс: ${user.balance} ${VALUTA}${L}`)
    }
    if(cmd==='клан_война'){
      if(!user.clan || !db.clans[user.clan]) return reply(`❌ Ты не в клане${L}`)
      const targetName=(args.slice(1).join('_')||'').toLowerCase(); const enemy=db.clans[targetName]; const own=db.clans[user.clan]
      if(!targetName) return reply(`❌ Формат: :клан_война Название${L}`)
      if(!enemy) return reply(`❌ Клан ${targetName} не найден${L}`)
      if(targetName===user.clan) return reply(`❌ Нельзя воевать с самим собой${L}`)
      if(own.leader!==sender) return reply(`❌ Начать войну может только лидер клана${L}`)
      const a=own.army||0, b=enemy.army||0
      if(a<1) return reply(`❌ В твоём клане нет войска. Купи солдат: :клан_купить_войско N (1 солдат = ${SOLDIER_PRICE} ${VALUTA})${L}`)
      if(b<1) return reply(`❌ У клана ${targetName} нет войска — воевать не с кем${L}`)
      // шанс победы пропорционален размеру войска
      const ownWin = Math.random() < a/(a+b)
      const lossOwn = ownWin ? Math.floor(a*0.2) : Math.ceil(a*0.5)
      const lossEnemy = ownWin ? Math.ceil(b*0.5) : Math.floor(b*0.2)
      own.army = a - lossOwn; enemy.army = b - lossEnemy; save()
      return reply(`⚔️ КЛАНОВАЯ ВОЙНА\n🪖 ${user.clan}: ${a} солдат (потери ${lossOwn})\n🪖 ${targetName}: ${b} солдат (потери ${lossEnemy})\n\n🏆 Победил: ${ownWin?user.clan:targetName}\n📉 Победитель теряет 20% войска, проигравший — 50%.\n💰 Монеты в битве не участвуют.\n🪖 Осталось: ${user.clan} — ${own.army}, ${targetName} — ${enemy.army}${L}`)
    }
    // ---------- ЕЖЕДНЕВКА (стрик) ----------
    if(cmd==='ежедневка' || cmd==='ежедневная' || cmd==='daily'){
      const d = dayKey(); const dl = user.daily || (user.daily = { streak: 0, last: -1 })
      if(dl.last === d) return reply(`⏳ Ты уже забрал ежедневку сегодня.\n🔥 Стрик: ${dl.streak} дн.\n⌛ Следующая через ${fmtLeft(msToReset())} — будет ${dailyReward(dl.streak+1)} ${VALUTA}${L}`)
      const lost = dl.last !== -1 && dl.last < d - 1 && dl.streak > 1
      dl.streak = dl.last === d - 1 ? dl.streak + 1 : 1
      dl.last = d
      const gain = dailyReward(dl.streak); user.balance += gain; save()
      return reply(`🎁 ЕЖЕДНЕВКА\n🔥 Стрик: ${dl.streak} дн.${lost?' (прошлый стрик сгорел — пропущен день)':''}\n💰 +${gain} ${VALUTA}${gain>=DAILY_MAX?' (максимум в день)':''}\n⏭ Завтра: ${dailyReward(dl.streak+1)} ${VALUTA}\n💰 Баланс: ${user.balance} ${VALUTA}${L}`)
    }
    // ---------- НОВЫЕ КОМАНДЫ ----------
    if(['новые_км','новые_команды','новое','обнова'].includes(cmd)){
      return reply(`🆕 ${UPDATE_NAME}\n\n${NEW_COMMANDS.map(x=>'• '+x).join('\n')}${L}`)
    }
    if(cmd==='бд_статус'){
      if(!isOwner) return reply(`❌ Только влд!${L}`)
      let files = 0; try { files = fs.readdirSync(USERS_DIR).length } catch(e){}
      return reply(`🗄 БАЗА ДАННЫХ\n📁 Папка: ${DATA_DIR}\n👤 Игроков в памяти: ${Object.keys(db.users).length}\n📄 Файлов игроков: ${files}\n👑 Кланов: ${Object.keys(db.clans).length}\n🔐 Сессий: ${(()=>{try{return fs.readdirSync(SESSIONS_DIR).length}catch(e){return 0}})()}\n☁️ GitHub-копия: ${ghEnabled?(ghDirty?'есть несохранённые изменения':'актуальна'):'не настроена (GH_TOKEN/GH_REPO)'}${L}`)
    }
    // ---------- ВЫДАЧА ДЕНЕГ ----------
    if(cmd==='addmoney'){
      if(!isOwner) return reply(`❌ Только влд!${L}`)
      const amount = parseInt(args[1]); if(isNaN(amount)) return reply(`❌ Пиши: :addmoney 1000 @юзер или ответь на сообщение: :addmoney 1000${L}`)
      let targetId = rpTarget || quotedParticipant; if(!targetId) return reply(`❌ Кому? Отметь @ или ответь на сообщение!${L}`)
      const targetUser = getUser(targetId); targetUser.balance += amount; save()
      return reply(`💸 Выдал ${amount} ${VALUTA} юзеру ${nameOf(targetId)}!\nЕго баланс: ${targetUser.balance} ${VALUTA}${L}`)
    }

    if(text==='пинг'){
      const t0 = Date.now(); const pingMsg = await sock.sendMessage(jid,{text:`📶 пингую...`}); const latency = Date.now()-t0
      return sock.sendMessage(jid,{text:`📶 ПИНГ!\n🏓 Задержка: ${latency}мс\n👤 Ник: ${num}\n🆔 ${idNum(sender)}\n💰 ${user.balance} ${VALUTA}${L}`,edit:pingMsg.key})
    }

    // ---------- ТОП / СТАТА / БАЛАНС ----------
    if(['топ','топ_игроков','топ_деньги','топ_флай','топ_богачей'].includes(text)){
      let top = Object.entries(db.users).map(([id,u])=>({id,...u})).sort((a,b)=>b.balance-a.balance).slice(0,10)
      if(top.length===0) return reply(`❌ Нет игроков${L}`)
      let t = `💸 ТОП 10 БОГАЧЕЙ ПО ${VALUTA}!\n\n`
      top.forEach((u,i)=>{ t+=`${i+1}. ${nameOf(u.id)} — ${u.balance} ${VALUTA} | lvl ${u.lvl} | клан ${u.clan||'нет'}\n` })
      return reply(t+`\nТвой баланс: ${user.balance} ${VALUTA}${L}`)
    }
    if(text==='стата') return reply(`📊 СТАТА ${num} — бд для каждого!\n💰 ${user.balance} ${VALUTA}\n👤 Роль: ${user.role||'нет'}\n🧿 Амулет: ${bestAmuletKey(user)?amuletLabel(bestAmuletKey(user))+' (×'+amuletMult(user)+')':'нет'}\n⭐ Lvl ${user.lvl} | Exp ${user.exp}\n💍 Брак: ${user.marriage?nameOf(user.marriage):'нет'}\n👶 Детей: ${(user.children||[]).length}\n👑 Клан: ${user.clan||'нет'}\n❤️ Репа: ${user.rep}\n⚠️ Преды: ${user.warns}/3\n🏆 Побед: ${user.wins} | Поражений: ${user.loses}\n⭕ ТТТ побед: ${user.ttt_wins}\n🃏 Дурак побед: ${user.durak_wins}${L}`)
    if(text==='баланс') return reply(`💰 Баланс: ${user.balance} ${VALUTA}${L}`)

    // ---------- БАНК ----------
    if(text.startsWith('банк_положить_')){
      const sum = toInt(text.split('_').pop()); if(!sum || sum<10) return reply(`❌ Минимум 10 ${VALUTA}!${L}`)
      if(db.bank[sender]) return reply(`❌ У тебя уже есть вклад! Сначала забери: :банк_снять${L}`)
      if(user.balance<sum) return reply(`❌ У тебя ${user.balance} ${VALUTA}, хочешь ${sum}${L}`)
      user.balance-=sum; db.bank[sender]={amount:sum,time:Date.now()}; save()
      return reply(`🏦 Положил ${sum} ${VALUTA}. Через 5ч ${Math.floor(sum*1.5)} ${VALUTA}. Баланс: ${user.balance} ${VALUTA}${L}`)
    }
    if(text==='банк' || text==='банк_снять'){
      const dep = db.bank[sender]; if(!dep) return reply(`❌ Нет вклада${L}`)
      const left = 5*3600*1000-(Date.now()-dep.time)
      if(left>0) return reply(`⏳ Жди ${Math.ceil(left/60000)} мин, получишь ${Math.floor(dep.amount*1.5)} ${VALUTA}${L}`)
      const win = Math.floor(dep.amount*1.5); user.balance+=win; delete db.bank[sender]; save()
      return reply(`✅ Вложил ${dep.amount}, получил ${win} ${VALUTA}. Баланс: ${user.balance} ${VALUTA}${L}`)
    }

    // ---------- ПРИВЕТСТВИЕ НОВЫХ УЧАСТНИКОВ ----------
    if(cmd==='приветствие_текст' || cmd==='приветствие'){
      if(!isGroup) return reply(`❌ Только в группе${L}`)
      if(!(await isAdmin()) && !isOwner && !user.moder) return reply(`❌ Только админ/модер/владелец${L}`)
      const txt = body.slice(cmd.length).trim()
      if(!txt) return reply(`❌ Формат: :приветствие_текст Привет, {name}! Добро пожаловать!\nПлейсхолдеры: {name} — ник, {user} — @номер\nЧтобы с фото: ответь на фото командой :приветствие_фото${L}`)
      if(!welcomeCfg[jid]) welcomeCfg[jid] = {}
      welcomeCfg[jid].text = txt
      saveWelcome()
      return reply(`✅ Приветственный текст сохранён:\n${txt}${L}`)
    }
    if(cmd==='приветствие_фото'){
      if(!isGroup) return reply(`❌ Только в группе${L}`)
      if(!(await isAdmin()) && !isOwner && !user.moder) return reply(`❌ Только админ/модер/владелец${L}`)
      const q = m.extendedTextMessage?.contextInfo?.quotedMessage || msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
      const img = m.imageMessage || q?.imageMessage || q?.viewOnceMessage?.message?.imageMessage || q?.ephemeralMessage?.message?.imageMessage
      if(!img) return reply(`❌ Ответь на фото сообщением :приветствие_фото${L}`)
      try {
        const mediaMsg = { key: msg.key, message: q ? q : { imageMessage: img } }
        // если quoted — передаём quoted как message
        if(q) mediaMsg.message = q
        else mediaMsg.message = { imageMessage: img }
        const stream = await downloadMediaMessage(
          mediaMsg, 'buffer', {}, { logger: pino({level:'silent'}), reuploadRequest: sock.updateMediaMessage }
        )
        const path = `./welcome_${idNum(jid)}.jpg`
        fs.writeFileSync(path, stream)
        if(!welcomeCfg[jid]) welcomeCfg[jid] = {}
        welcomeCfg[jid].image = path
        saveWelcome()
        return reply(`✅ Фото для приветствия сохранено.${L}`)
      } catch(e){
        console.error(e)
        return reply(`❌ Не удалось сохранить фото: ${e?.message||e}${L}`)
      }
    }
    if(cmd==='приветствие_выкл'){
      if(!isGroup) return reply(`❌ Только в группе${L}`)
      if(!(await isAdmin()) && !isOwner && !user.moder) return reply(`❌ Только админ/модер/владелец${L}`)
      delete welcomeCfg[jid]
      saveWelcome()
      return reply(`✅ Приветствие выключено для этой группы.${L}`)
    }

    // ---------- КАЗИНО ----------
    if(cmd==='казино'){
      const bet = toInt(args[1])
      if(!bet) return reply(`❌ Формат: :казино [ставка]\nПример: :казино 100${L}`)
      if(user.balance < bet) return reply(`❌ Недостаточно средств. У тебя ${user.balance} ${VALUTA}${L}`)
      user.balance -= bet
      const r = Math.random() * 100
      let result, multi, emojis
      if(r < 50){ // 50% проигрыш
        multi = 0
        const loses = [['💀','🍒','🍋'],['🍋','💀','🍉'],['🍉','🍇','💀'],['❌','❌','❌'],['💔','💔','💔'],['🍒','🍋','🍉']]
        emojis = loses[Math.floor(Math.random()*loses.length)].join(' ')
        result = '❌ ПРОИГРЫШ'
      } else if(r < 85){ // 35% 1.5x (2 одинаковых эмодзи)
        multi = 1.5
        const pairs = [['🍒','🍒','🍋'],['🍋','🍋','🍉'],['🍉','🍉','🍇'],['🍇','🍇','🍒'],['⭐','⭐','💎'],['7️⃣','7️⃣','🍋']]
        emojis = pairs[Math.floor(Math.random()*pairs.length)].join(' ')
        result = '✅ ВЫИГРЫШ 1.5×'
      } else if(r < 87){ // 2% джекпот 3x
        multi = 3; emojis = '7️⃣ 7️⃣ 7️⃣'; result = '🔥 ДЖЕКПОТ 3×'
      } else { // 13% тоже проигрыш
        multi = 0
        emojis = '🍒 🍋 🍉'
        result = '❌ ПРОИГРЫШ'
      }
      // точные шансы: 50% lose, 35% 1.5, 2% 3x, 13% lose extra
      // уже сделали 2 + 35 + rest lose
      const win = Math.floor(bet * multi)
      if(win > 0) user.balance += win
      save()
      return reply(`🎰 КАЗИНО\n${emojis}\n\n${result}\nСтавка: ${bet} → ${win > 0 ? '+'+win : 'сгорело'}\n💰 Баланс: ${user.balance} ${VALUTA}${L}`)
    }

    // ---------- ПРОКАЧКА LVL ЗА ФЛАЙКОИНЫ ----------
    if(cmd==='лвл' || cmd==='прокачать_лвл' || cmd==='кач_лвл'){
      const cost = 500
      if(user.balance < cost) return reply(`❌ Нужно ${cost} ${VALUTA} для 1 уровня. У тебя ${user.balance}${L}`)
      user.balance -= cost
      user.lvl = (user.lvl || 1) + 1
      save()
      return reply(`⭐ Уровень повышен!\nТеперь Lvl ${user.lvl}\n💰 Потрачено ${cost} ${VALUTA}. Остаток: ${user.balance}${L}`)
    }

    // ---------- РП (только точное первое слово) + аниме гифки ----------
    const sendRp = async (action, emojiText) => {
      const gifUrl = (RP_GIFS_FALLBACK && RP_GIFS_FALLBACK[action]) || (RP_GIFS && RP_GIFS[action])
      const textMsg = `${emojiText}${L}`
      if(gifUrl){
        try {
          await sock.sendMessage(jid, { video: { url: gifUrl }, gifPlayback: true, caption: textMsg }, { quoted: msg })
          return
        } catch(e){ console.error('gif fail', action, e?.message) }
      }
      return reply(textMsg)
    }
    if(cmd==='чмок') return sendRp('чмок', `💋 ${num} чмокнул ${targetNum} в щечку! 😘`)
    if(cmd==='обнять') return sendRp('обнять', `🤗 ${num} обнял ${targetNum}!`)
    if(cmd==='поцеловать') return sendRp('поцеловать', `😍 ${num} поцеловал ${targetNum}!`)
    if(cmd==='шлеп') return sendRp('шлеп', `👋 ${num} шлепнул ${targetNum}!`)
    if(cmd==='ударить') return sendRp('ударить', `👊 ${num} ударил ${targetNum}!`)
    if(cmd==='убить') return sendRp('убить', `🔪 ${num} убил ${targetNum}... R.I.P.`)
    if(cmd==='реп_+' || cmd==='реп_-'){
      if(!rpTarget) return reply(`❌ ${cmd} @юзер${L}`)
      if(rpTarget===sender) return reply(`❌ Себе репу менять нельзя!${L}`)
      const u = getUser(rpTarget); const plus = cmd==='реп_+'; u.rep += plus?1:-1; save()
      return reply(`${plus?'❤️ +1':'💔 -1'} реп ${targetNum}! У него ${u.rep}${L}`)
    }

    // ---------- КЛАНЫ ----------
    if(['кланы','топ_кланы','клан_топ'].includes(text)){
      let top = Object.entries(db.clans).map(([name,c])=>({name,...c})).sort((a,b)=>b.balance-a.balance).slice(0,10)
      if(top.length===0) return reply(`❌ Кланов нет! Создай за 3000 ${VALUTA}: :создать_клан Название${L}`)
      let t = `👑 ТОП 10 КЛАНОВ ПО БАНКУ!\n\n`; top.forEach((c,i)=> t+=`${i+1}. ${c.name} — ${c.balance} ${VALUTA} | ${c.members.length} чел. | лидер ${nameOf(c.leader)}\n`)
      return reply(t+L)
    }
    if(text.startsWith('создать_клан ')){
      const name = args.slice(1).join('_').toLowerCase(); if(!name) return reply(`❌ Пиши: :создать_клан Название — стоит 3000 ${VALUTA}!${L}`)
      if(db.clans[name]) return reply(`❌ Уже есть такой клан!${L}`)
      if(user.clan) return reply(`❌ Ты уже в клане ${user.clan}!${L}`)
      if(user.balance < 3000) return reply(`❌ Создать клан стоит 3000 ${VALUTA}! У тебя ${user.balance} ${VALUTA}!${L}`)
      user.balance -= 3000; db.clans[name]={balance:0,members:[sender],leader:sender}; user.clan=name; save()
      return reply(`✅ Клан ${name} создан за 3000 ${VALUTA}!\nТы лидер! Баланс: ${user.balance} ${VALUTA}${L}`)
    }
    if(text.startsWith('вступить_клан ') || text.startsWith('вступить клан ')){
      const name = text.replace('вступить_клан ','').replace('вступить клан ','').trim().replace(/\s+/g,'_')
      if(!name) return reply(`❌ Пиши: :вступить_клан Название\nПример: вступить_клан fly${L}`)
      if(!db.clans[name]) return reply(`❌ Клан ${name} не найден! Посмотри: кланы${L}`)
      if(user.clan) return reply(`❌ Ты уже в клане ${user.clan}! Сначала: :выйти_клан${L}`)
      db.clans[name].members.push(sender); user.clan=name; save()
      return reply(`✅ Ты вступил в клан ${name}!\nЛюдей: ${db.clans[name].members.length} | Банк: ${db.clans[name].balance} ${VALUTA}${L}`)
    }
    if(['выйти_клан','выйти клан','покинуть_клан'].includes(text)){
      if(!user.clan) return reply(`❌ Ты не в клане!${L}`)
      const cName = user.clan; const clan = db.clans[cName]
      if(clan && clan.leader===sender && isClanListed(cName)) return reply(`❌ Твой клан выставлен на рынок. Сначала сними его: :рынок_снять${L}`)
      if(clan){ clan.members = clan.members.filter(x=>x!==sender); if(clan.leader===sender && clan.members.length>0) clan.leader=clan.members[0]; if(clan.members.length===0) delete db.clans[cName] }
      user.clan=null; save(); return reply(`✅ Ты вышел из клана ${cName}!${L}`)
    }
    if(cmd==='удалить_клан'){
      if(!user.clan || !db.clans[user.clan]) return reply(`❌ Ты не в клане!${L}`)
      const cName = user.clan, c = db.clans[cName]
      if(c.leader!==sender) return reply(`❌ Удалить клан может только его влд (лидер): ${nameOf(c.leader)}${L}`)
      if(isClanListed(cName)) return reply(`❌ Клан выставлен на рынок. Сначала сними его: :рынок_снять${L}`)
      if((args[1]||'').toLowerCase()!=='подтвердить') return reply(`⚠️ Удалить клан ${cName}? Это необратимо: клан исчезнет у всех ${c.members.length} участников, а банк клана (${c.balance} ${VALUTA}) поделится между ними поровну.\nЕсли уверен, напиши: :удалить_клан подтвердить${L}`)
      const share = c.members.length ? Math.floor(c.balance / c.members.length) : 0
      for(const id of c.members){ const mu = db.users[id]; if(mu){ mu.clan = null; mu.balance += share } }
      delete db.clans[cName]; save()
      return reply(`🗑 Клан ${cName} удалён.${share>0?`\n💰 Банк поделён: каждому участнику по ${share} ${VALUTA}`:''}${L}`)
    }
    if(text==='мой_клан'){
      if(!user.clan) return reply(`❌ Ты не в клане! Создай за 3000: :создать_клан Название или вступи: :вступить_клан Название${L}`)
      const c = db.clans[user.clan]; if(!c){ user.clan=null; save(); return reply(`❌ Твой клан больше не существует${L}`) }
      return reply(`👑 Клан: ${user.clan}\n💰 Банк клана: ${c.balance} ${VALUTA}\n👥 Людей: ${c.members.length}\n🪖 Войско: ${c.army||0} солдат\nЛидер: ${nameOf(c.leader)}${L}`)
    }
    if(text.startsWith('клан_банк_положить_') || cmd==='клан_банк_положить'){
      const sum = cmd==='клан_банк_положить' ? toInt(args[1]) : toInt(text.split('_').pop()); if(!sum) return reply(`❌ Укажи сумму больше 0: клан_:банк_положить_100${L}`)
      if(!user.clan || !db.clans[user.clan]) return reply(`❌ Ты не в клане${L}`)
      if(user.balance<sum) return reply(`❌ У тебя ${user.balance} ${VALUTA}${L}`)
      user.balance-=sum; db.clans[user.clan].balance+=sum; save()
      return reply(`✅ Положил ${sum} ${VALUTA} в банк клана ${user.clan}${L}`)
    }

    // ---------- ПРОМО ----------
    if(text.startsWith('создать_промо') || text.startsWith('промо_создать') || text.startsWith('промо создать')){
      if(!isOwner) return reply(`❌ Только влд!${L}`)
      let clean = text.replace('промо_создать','').replace('создать_промо','').replace('промо создать','').trim()
      let parts = clean.split(/\s+/)
      const pName = parts[0]; const pSum = toInt(parts[1]); const pLimit = toInt(parts[2]) || 1
      if(!pName||!pSum) return reply(`❌ Пиши: создать_:промо НАЗВАНИЕ СУММА КОЛ-ВО\nПример: создать_промо fly 500 10 — 10 использований по 500 ${VALUTA}\nЕсли не укажешь кол-во, будет 1 использование${L}`)
      db.promos[pName] = { amount:pSum, maxUses:pLimit, usesLeft:pLimit, usedBy:[] }; save()
      return reply(`✅ Промо создано!\nНазвание: ${pName}\nДает: ${pSum} ${VALUTA}\nКол-во использований: ${pLimit}\nАктивация: промо ${pName}\nПравило: один человек один раз один код!${L}`)
    }
    if(cmd==='промо'){
      const pName = (args[1]||'').toLowerCase(); if(!pName) return reply(`❌ Пиши: :промо НАЗВАНИЕ${L}`)
      const promo = db.promos[pName]
      if(!promo) return reply(`❌ Промо ${pName} не найдено! Баланс: ${user.balance} ${VALUTA}${L}`)
      if(promo.usedBy.includes(sender) || user.usedPromos.includes(pName)) return reply(`❌ Ты уже использовал промо ${pName}! Один человек один раз один код!${L}`)
      if(promo.usesLeft<=0) return reply(`❌ Промо ${pName} закончилось! Использовано ${promo.maxUses}/${promo.maxUses}${L}`)
      promo.usesLeft--; promo.usedBy.push(sender); user.balance+=promo.amount; user.usedPromos.push(pName); save()
      return reply(`🎁 Активировал ${pName}! +${promo.amount} ${VALUTA}!\nОсталось использований: ${promo.usesLeft}/${promo.maxUses}\nБаланс: ${user.balance} ${VALUTA}${L}`)
    }

    // ---------- МОДЕРКА ----------
    const botNotAdmin = e => reply(`❌ Не получилось (${e?.message || 'ошибка'}). Сделай БОТА админом группы и попробуй снова${L}`)
    if(text==='закрыть_чат'){
      if(!(await canMod())) return reply(NO_MOD)
      try { await sock.groupSettingUpdate(jid,'announcement') } catch(e){ return botNotAdmin(e) }
      return reply(`🔒 Чат закрыт — писать могут только админы${L}`)
    }
    if(text==='открыть_чат'){
      if(!(await canMod())) return reply(NO_MOD)
      try { await sock.groupSettingUpdate(jid,'not_announcement') } catch(e){ return botNotAdmin(e) }
      return reply(`🔓 Чат открыт${L}`)
    }
    if(cmd==='кик'){
      if(!(await canMod())) return reply(NO_MOD); if(!rpTarget) return reply(`❌ :кик @${L}`)
      if(isOwnerId(rpTarget)) return reply(`❌ Владельца кикать нельзя${L}`)
      try { await sock.groupParticipantsUpdate(jid,[rpTarget],'remove') } catch(e){ return botNotAdmin(e) }
      return reply(`👢 ${targetNum} кикнут${L}`)
    }
    if(cmd==='пред'){
      if(!(await canMod())) return reply(NO_MOD); if(!rpTarget) return reply(`❌ :пред @${L}`)
      if(isOwnerId(rpTarget)) return reply(`❌ Владельцу пред выдать нельзя${L}`)
      const u = getUser(rpTarget); u.warns=(u.warns||0)+1; save()
      if(u.warns>=3){
        u.warns=0; save()
        try { await sock.groupParticipantsUpdate(jid,[rpTarget],'remove') } catch(e){ return botNotAdmin(e) }
        return reply(`⚠️ ${targetNum} 3/3 и кикнут${L}`)
      }
      return reply(`⚠️ ${targetNum} пред ${u.warns}/3${L}`)
    }
    if(cmd==='выдать_модерку'){ if(!isOwner && !(await isAdmin())) return reply(`❌ Только влд или админ группы${L}`); if(!rpTarget) return reply(`❌ :выдать_модерку @${L}`); getUser(rpTarget).moder=true; save(); return reply(`🛡️ Выдал ${targetNum}${L}`) }
    if(cmd==='убрать_модерку'){ if(!isOwner && !(await isAdmin())) return reply(`❌ Только влд или админ группы${L}`); if(!rpTarget) return reply(`❌ :убрать_модерку @${L}`); getUser(rpTarget).moder=false; save(); return reply(`🛡️ Убрал ${targetNum}${L}`) }

    // ---------- ТТТ ----------
    if(cmd==='ттт_войти'){
      const g=ttt[jid]; if(!g||!g.lobby) return reply(`❌ Нет открытого лобби ТТТ${L}`)
      if(g.players.includes(sender)) return reply(`❌ Ты уже в лобби${L}`)
      g.players.push(sender); g.lobby=false; g.turn=0; g.board=Array(9).fill(null); save()
      return reply(`⭕ ТТТ СТАРТ!\n${nameOf(g.players[0])} ❌ vs ${nameOf(g.players[1])} ⭕\n\n${tttBoard(g.board)}\n\nХодит: ${nameOf(g.players[0])} — :ттт_ход 1-9${L}`)
    }
    const isTttMove = cmd==='ттт_ход' || (cmd==='ттт' && /^[1-9]$/.test(args[1]||''))
    if(isTttMove){
      const game = ttt[jid]; if(!game || game.lobby) return reply(`❌ Нет игры! :Создай: ттт или :ттт @юзер${L}`)
      if(!game.players.includes(sender)) return reply(`❌ Ты не в игре!${L}`)
      const currentPlayer = game.players[game.turn % 2]; if(sender!==currentPlayer) return reply(`❌ Не твой ход! Ходит: ${nameOf(currentPlayer)} ${game.turn%2===0?'❌':'⭕'}${L}`)
      const pos = parseInt(args[1]) - 1; if(isNaN(pos) || pos<0 || pos>8) return reply(`❌ Пиши: :ттт_ход 1-9\n\n${tttBoard(game.board)}${L}`)
      if(game.board[pos]) return reply(`❌ Клетка ${pos+1} уже занята там ${game.board[pos]==='X'?'❌':'⭕'}!\n\n${tttBoard(game.board)}${L}`)
      game.board[pos] = game.turn % 2 === 0 ? 'X' : 'O'; const symbol = game.board[pos]==='X'?'❌':'⭕'; game.turn++
      const win = tttWin(game.board)
      if(win){
        if(win==='draw') await reply(`⭕ НИЧЬЯ!\n\n${tttBoard(game.board)}${L}`)
        else {
          const winnerIdx = win==='X'?0:1; const winner = game.players[winnerIdx]; const loser = game.players[1-winnerIdx]
          const w = getUser(winner); w.ttt_wins++; w.wins++; getQuests(w).ttt++; const tGain = earn(w, REWARDS.ttt); getUser(loser).loses++; save()
          await reply(`🏆 ПОБЕДА!\n\n${tttBoard(game.board)}\n\nПобедил: ${nameOf(winner)} ${symbol}! Выиграл на клетке ${pos+1}! +${tGain} ${VALUTA}!${L}`)
        }
        delete ttt[jid]; return
      }
      return reply(`⭕ ТТТ ХОД! ${num} поставил ${symbol} на ${pos+1} (ряд ${Math.floor(pos/3)+1} слот ${pos%3+1})!\n\n${tttBoard(game.board)}\n\nХодит: ${nameOf(game.players[game.turn % 2])} ${game.turn % 2 ===0?'❌':'⭕'}${L}`)
    }
    if(cmd==='ттт' || cmd==='крестики' || cmd==='ттт_старт'){
      if(ttt[jid] && !ttt[jid].lobby) return reply(`❌ Уже идет игра! Доска:\n${tttBoard(ttt[jid].board)}\nХодит: ${nameOf(ttt[jid].players[ttt[jid].turn%2])}\n:ттт_ход 1-9${L}`)
      if(rpTarget){
        if(rpTarget===sender) return reply(`❌ С собой играть нельзя!${L}`)
        ttt[jid] = { players:[sender, rpTarget], board:Array(9).fill(null), turn:0, lobby:false }
        return reply(`⭕ ТТТ СТАРТ! Дуэль!\n${num} — ❌ vs ${targetNum} — ⭕\n\n${tttBoard(ttt[jid].board)}\n\nПоле по номерам:\n1️⃣=1 ряд 1 слот | 2️⃣=1 ряд 2 слот | 3️⃣=1 ряд 3 слот\n4️⃣=2 ряд 1 слот | 5️⃣=2 ряд 2 слот | 6️⃣=2 ряд 3 слот\n7️⃣=3 ряд 1 слот | 8️⃣=3 ряд 2 слот | 9️⃣=3 ряд 3 слот\n\nХодит: ${num} (❌) — пиши: ттт_ход 3${L}`)
      }
      const lobbyMsg = await sock.sendMessage(jid, { text: `⭕ ТТТ ЛОББИ СОЗДАНО!\n\nИгрок 1: ${num} — будет ❌\nИгрок 2: ждем... — будет ⭕\n\n👉 Чтобы присоединиться: :ттт_войти\nИли напиши: :ттт @юзер\n\nДоска:\n1️⃣ 2️⃣ 3️⃣\n4️⃣ 5️⃣ 6️⃣\n7️⃣ 8️⃣ 9️⃣${L}` })
      ttt[jid] = { players:[sender], board:Array(9).fill(null), turn:0, lobby:true, lobbyMsgId:lobbyMsg.key.id }; return
    }
    if(text==='ттт_стоп'){
      const g = ttt[jid]; if(!g) return reply(`❌ Нет игры ттт${L}`)
      if(!g.players.includes(sender) && !(await canMod())) return reply(`❌ Остановить может игрок, админ или модер${L}`)
      delete ttt[jid]; return reply(`🛑 ТТТ остановлен!${L}`)
    }

    // ---------- МИНИ-ИГРЫ ----------
    // МАТИС:
    //   :матис_легкий / :матис_сложный — начать игру
    //   :матис_число_ОТВЕТ — ответ на активную игру
    //   :стоп_матис — остановить свою игру
    // ВИСЕЛИЦА:
    //   :виселица — начать игру
    //   :виселица_буква_А — открыть букву
    //   :виселица_слово_АРБУЗ — угадать слово целиком
    //   :стоп_виселица — остановить свою игру

    const cleanGameArg = v => String(v || '').replace(/^[\[(]+|[\])]+$/g, '').trim().toLowerCase().replace(/ё/g,'е')
    const mathReward = 50
    const mathTimeout = 20 * 1000

    // Разбираем команды с подчёркиваниями, чтобы :матис_число_4 и
    // :виселица_буква_а работали как отдельные команды.
    const parts = body.split('_').map(x => x.trim()).filter(Boolean)
    const baseCmd = (parts[0] || '').toLowerCase()

    // ---------- МАТИС ----------
    if(baseCmd === 'стоп' && parts[1]?.toLowerCase() === 'матис'){
      const game = Object.entries(mathGames).find(([key,g]) => g.jid === jid && g.player === sender)
      if(!game) return reply(`❌ У тебя нет активной игры в матис.${L}`)
      const [key] = game
      clearTimeout(mathGames[key].timer)
      delete mathGames[key]
      return reply(`🛑 Матис остановлен. Правильный ответ уже не учитывается.${L}`)
    }

    if(baseCmd === 'матис'){
      const sub = (parts[1] || '').toLowerCase().replace('ё','е')
      const key = jid + ':' + sender
      const existing = mathGames[key]

      // Ответ: :матис_число_4 / :матис_число_(4)
      if(sub === 'число'){
        if(!existing) return reply(`❌ У тебя нет активной игры. Запусти: :матис_легкий или :матис_сложный${L}`)
        if(existing.player !== sender) return reply(`❌ Это не твоя игра.${L}`)
        const answerText = cleanGameArg(parts.slice(2).join('_'))
        const answer = Number(answerText.replace(',','.'))
        if(!Number.isFinite(answer)) return reply(`❌ Напиши ответ числом: :матис_число_4${L}`)
        if(answer !== existing.answer){
          return reply(`❌ Неверно. Попробуй ещё раз: :матис_число_твой_ответ
⏱ Осталось: ${Math.max(0, Math.ceil((existing.expiresAt-Date.now())/1000))} сек.${L}`)
        }
        clearTimeout(existing.timer)
        delete mathGames[key]
        const gain = earn(user, mathReward); save()
        return reply(`🏆 Правильно! ${existing.question} = ${existing.answer}
🧠 +${gain} ${VALUTA}!
Баланс: ${user.balance} ${VALUTA}${L}`)
      }

      // Поддержка :матис_легкий и :матис_сложный.
      if(sub === 'легкий' || sub === 'легкий' || sub === 'сложный'){
        if(existing) return reply(`❌ У тебя уже идёт матис:
🧠 ${existing.question}
Ответ: :матис_число_ответ${L}`)
        const hard = sub === 'сложный'
        let a, b, question, answer
        if(hard){
          a = Math.floor(Math.random()*40)+10
          b = Math.floor(Math.random()*20)+2
          const op = Math.random() < 0.5 ? '*' : '+'
          question = op === '*' ? `${a} × ${b}` : `${a}² + ${b}`
          answer = op === '*' ? a*b : a*a+b
        } else {
          a = Math.floor(Math.random()*30)+2
          b = Math.floor(Math.random()*20)+1
          const op = Math.random() < 0.5 ? '+' : '-'
          question = `${a} ${op} ${b}`
          answer = op === '+' ? a+b : a-b
        }
        const expiresAt = Date.now() + mathTimeout
        const game = { jid, player:sender, question, answer, expiresAt, timer:null }
        game.timer = setTimeout(async () => {
          if(mathGames[key] !== game) return
          delete mathGames[key]
          try { await dm(sender, `⏰ Время вышло!
🧠 Задача: ${question}
Правильный ответ: ${answer}${L}`) } catch(e) { console.error('math timeout:', e?.message || e) }
        }, mathTimeout)
        mathGames[key] = game
        return reply(`🧠 ${hard ? 'СЛОЖНЫЙ' : 'ЛЁГКИЙ'} МАТИС

${question} = ?

⏱ У тебя 20 секунд.
👉 Ответ: :матис_число_ответ
🛑 Остановить: :стоп_матис${L}`)
      }

      // Для удобства поддерживаем :матис_4 как ответ.
      const possibleAnswer = cleanGameArg(parts[1])
      if(existing && possibleAnswer && /^-?\d+(?:[.,]\d+)?$/.test(possibleAnswer)){
        const answer = Number(possibleAnswer.replace(',','.'))
        if(answer !== existing.answer) return reply(`❌ Неверно. Попробуй ещё раз: :матис_${possibleAnswer}${L}`)
        clearTimeout(existing.timer); delete mathGames[key]
        const gain = earn(user, mathReward); save()
        return reply(`🏆 Правильно! ${existing.question} = ${existing.answer}
🧠 +${gain} ${VALUTA}!
Баланс: ${user.balance} ${VALUTA}${L}`)
      }
    }

    // Старые варианты :матис легкий / :матис сложный также оставляем.
    if(cmd === 'матис' && (args[1]||'').toLowerCase().replace('ё','е') === 'легкий'){
      return reply(`👉 Запусти игру командой :матис_легкий${L}`)
    }
    if(cmd === 'матис' && (args[1]||'').toLowerCase().replace('ё','е') === 'сложный'){
      return reply(`👉 Запусти игру командой :матис_сложный${L}`)
    }

    // ---------- ВИСЕЛИЦА ----------
    if(baseCmd === 'стоп' && parts[1]?.toLowerCase() === 'виселица'){
      const game = hangmanGames[jid]
      if(!game) return reply(`❌ Виселица сейчас не идёт.${L}`)
      if(game.player !== sender) return reply(`❌ Остановить виселицу может только тот, кто её запустил.${L}`)
      delete hangmanGames[jid]
      return reply(`🛑 Виселица остановлена. Слово было: «${game.word}».${L}`)
    }

    if(baseCmd === 'виселица'){
      let game = hangmanGames[jid]
      const sub = (parts[1] || '').toLowerCase()
      const value = cleanGameArg(parts.slice(2).join('_'))

      // Старт новой игры.
      if(!game){
        const pool = WORDS.filter(w => w.length >= 5 && w.length <= 10)
        const word = pool[Math.floor(Math.random()*pool.length)] || 'победа'
        game = { word, guessed:[], wrong:0, maxWrong:6, player:sender, jid }
        hangmanGames[jid] = game
        const mask = word.split('').map(() => '⬜').join(' ')
        return reply(`🎯 ВИСЕЛИЦА

Слово: ${mask}
Букв: ${word.length}
Ошибок: 0/6

👉 Буква: :виселица_буква_а
👉 Слово: :виселица_слово_арбуз
🛑 Стоп: :стоп_виселица${L}`)
      }

      // Только игрок, который запустил игру, может делать ходы.
      if(game.player !== sender) return reply(`❌ Сейчас играет ${nameOf(game.player)}. Дождись окончания игры.${L}`)

      if(sub === 'буква'){
        if(!value || value.length !== 1 || !/^[а-я]$/.test(value)) return reply(`❌ Укажи одну русскую букву: :виселица_буква_а${L}`)
        if(game.guessed.includes(value)) return reply(`⚠️ Буква «${value}» уже была.${L}`)
        game.guessed.push(value)
        if(!game.word.includes(value)) game.wrong++
      } else if(sub === 'слово'){
        if(!value) return reply(`❌ Укажи слово: :виселица_слово_арбуз${L}`)
        if(value === game.word){
          const gain = earn(user, REWARDS.hangman); delete hangmanGames[jid]; save()
          return reply(`🏆 Ты угадал слово: «${game.word}»!
🧠 +${gain} ${VALUTA}!
Баланс: ${user.balance} ${VALUTA}${L}`)
        }
        game.wrong++
        if(game.wrong >= game.maxWrong){
          delete hangmanGames[jid]
          return reply(`💀 Ошибок слишком много.
Слово было: «${game.word}».${L}`)
        }
        return reply(`❌ Не угадал.
Ошибок: ${game.wrong}/${game.maxWrong}${L}`)
      } else {
        return reply(`🎯 Текущая игра:
${game.word.split('').map(ch => game.guessed.includes(ch) ? ch : '⬜').join(' ')}

👉 :виселица_буква_а
👉 :виселица_слово_слово
🛑 :стоп_виселица${L}`)
      }

      const mask = game.word.split('').map(ch => game.guessed.includes(ch) ? ch : '⬜').join(' ')
      if(game.word.split('').every(ch => game.guessed.includes(ch))){
        const gain = earn(user, REWARDS.hangman); delete hangmanGames[jid]; save()
        return reply(`🏆 Слово угадано: «${game.word}»!
🧠 +${gain} ${VALUTA}!
Баланс: ${user.balance} ${VALUTA}${L}`)
      }
      if(game.wrong >= game.maxWrong){
        delete hangmanGames[jid]
        return reply(`💀 Игра окончена.
Слово было: «${game.word}».${L}`)
      }
      return reply(`🎯 ${mask}
Ошибок: ${game.wrong}/${game.maxWrong}
${game.guessed.length ? 'Использованы: '+game.guessed.join(', ') : ''}

👉 :виселица_буква_а
👉 :виселица_слово_слово${L}`)
    }

    // ---------- МАФИЯ ----------
    if(text==='мафия_старт'){
      const old = mafia[jid]
      // забытое лобби старше 10 минут можно перезапустить
      if(old && !(old.phase==='lobby' && Date.now()-old.createdAt>10*60000)) return reply(`❌ Мафия уже идёт или собирается!\n👉 Войти: :мафия_войти\n▶️ Начать: :мафия_начать\n🛑 Отменить: :мафия_стоп${L}`)
      mafia[jid]={players:[sender],roles:{},alive:[],phase:'lobby',night:{},votes:{},day:1,creator:sender,createdAt:Date.now()}
      return reply(`🌃 МАФИЯ — НАБОР ИГРОКОВ\n👤 ${num} создал игру и уже в списке.\n\n👉 Войти: :мафия_войти\n▶️ Начать (нужно 4+ игроков): :мафия_начать\n🛑 Отменить: :мафия_стоп${L}`)
    }
    if(text==='мафия_войти'){
      const g = mafia[jid]; if(!g) return reply(`❌ Сначала создай игру: :мафия_старт${L}`)
      if(g.phase!=='lobby') return reply(`❌ Игра уже идёт${L}`)
      if(g.players.includes(sender)) return reply(`❌ Ты уже в игре${L}`)
      g.players.push(sender)
      return reply(`✅ ${num} вошёл! Игроков: ${g.players.length}\n${g.players.map((p,i)=>`${i+1}. ${nameOf(p)}`).join('\n')}\n\n${g.players.length>=4?'▶️ Можно начинать: :мафия_начать':'Нужно ещё '+(4-g.players.length)+' игрока(ов) до старта'}${L}`)
    }
    if(['мафия_начать','мафия_го','мафия_играть'].includes(text)){
      const g = mafia[jid]; if(!g) return reply(`❌ Сначала создай игру: :мафия_старт${L}`)
      if(g.phase!=='lobby') return reply(`❌ Игра уже идёт${L}`)
      if(!g.players.includes(sender) && !(await canMod())) return reply(`❌ Начать может игрок из лобби или админ${L}`)
      if(g.players.length<4) return reply(`❌ Нужно 4+ игроков, сейчас ${g.players.length}. Остальные пишут :мафия_войти${L}`)
      const mCount = Math.max(1, Math.floor(g.players.length/3))
      const roles = []; for(let i=0;i<mCount;i++) roles.push('мафия'); roles.push('доктор','шериф')
      while(roles.length<g.players.length) roles.push('мирный')
      roles.sort(()=>Math.random()-0.5)
      g.players.forEach((p,i)=>{ g.roles[p]=roles[i]; g.alive.push(p) })
      for(let p of g.players){ try { await dm(p, `🎭 Твоя роль: ${g.roles[p]}`) } catch(e){ console.error('Не смог написать в ЛС:', e?.message || e) } }
      g.phase='night'; await nightPrompt(g)
      return reply(`✅ ИГРА НАЧАЛАСЬ!\n👥 Игроки: ${g.players.map(nameOf).join(', ')}\n🎭 Мафии: ${mCount}, есть доктор и шериф.\n\n🌃 НОЧЬ 1. Роли отправлены в ЛС бота — ночные действия пишите ему в личку (по номеру из списка).\n🛑 Отменить игру: :мафия_стоп${L}`)
    }
    if(text==='мафия_стоп'){
      const g = mafia[jid]; if(!g) return reply(`❌ Мафия сейчас не идёт${L}`)
      const ok = g.creator===sender || (g.phase==='lobby' && g.players.includes(sender)) || (await canMod())
      if(!ok) return reply(`❌ Отменить может создатель игры, админ или модер${L}`)
      delete mafia[jid]; return reply(`🛑 Мафия отменена.${L}`)
    }
    if(cmd==='мафия_голос'){
      const g = mafia[jid]; if(!g || g.phase!=='day') return reply(`❌ Сейчас нет дневного голосования${L}`)
      if(!g.alive.includes(sender)) return reply(`❌ Мёртвые не голосуют${L}`)
      if(!rpTarget || !g.alive.includes(rpTarget)) return reply(`❌ ::мафия_голос @живой_игрок${L}`)
      g.votes[sender] = rpTarget
      const cnt = Object.keys(g.votes).length
      if(cnt < g.alive.length) return reply(`🗳 Голос принят ${cnt}/${g.alive.length}${L}`)
      const tally = {}; Object.values(g.votes).forEach(v=>tally[v]=(tally[v]||0)+1)
      const sorted = Object.entries(tally).sort((a,b)=>b[1]-a[1])
      let out
      if(sorted.length>1 && sorted[0][1]===sorted[1][1]) out = `🗳 Ничья в голосовании — никого не казнили`
      else { const dead = sorted[0][0]; g.alive = g.alive.filter(p=>p!==dead); out = `🗳 Казнён ${nameOf(dead)} (${g.roles[dead]})` }
      g.phase='night'; g.day++; g.night={}; g.votes={}
      await reply(`${out}\nНАСТУПАЕТ НОЧЬ ${g.day}${L}`)
      if(!(await checkWin(jid))) await nightPrompt(g)
      return
    }
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if(type!=='notify') return // не обрабатываем старую историю
    for(const msg of messages){
      try { await handle(msg) } catch(e){ console.error('Ошибка обработки:', e) }
    }
  })
}
const bootDb = async () => { if (ghEnabled && !hadLocalData) await ghPull() } // после деплоя без диска — достаём базу из GitHub
bootDb().catch(e => console.error(e)).then(() => ensureWordList()).catch(()=>{}).finally(()=>{
  startBot({ dir: SESSIONS_DIR + '/main', isMain: true, dead: false }).catch(e => console.error('Ошибка запуска:', e))
  bootSubBots().catch(e => console.error(e))
})
