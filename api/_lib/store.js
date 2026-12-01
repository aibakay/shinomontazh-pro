// Хранилище CRM. Два режима:
//  • DATABASE_URL задан — PostgreSQL (российский хостинг, управляемая база). Таблицы создаются сами.
//  • иначе, если сайт запущен не на Vercel, — файл .data/crm.json (для разработки и проверки).
// На Vercel без DATABASE_URL хранилища нет: CRM отвечает «база не подключена».
// Каждая запись хранится как JSON-документ: коллекция + номер + данные.
const fs = require('fs');
const path = require('path');

function kind() {
  if (process.env.DATABASE_URL) return 'pg';
  if (process.env.CRM_DATA_FILE || !process.env.VERCEL) return 'file';
  return null;
}
function available() { return kind() !== null; }

// ---- PostgreSQL
let pool = null, ready = null;
function pg() {
  if (!pool) {
    const { Pool } = require('pg');
    const ssl = process.env.DATABASE_CA ? { ca: process.env.DATABASE_CA }
      : process.env.DATABASE_SSL === 'off' ? false : { rejectUnauthorized: false };
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: ssl, max: 3 });
  }
  return pool;
}
function pgReady() {
  if (!ready) {
    ready = pg().query(
      'create table if not exists crm_docs (coll text not null, id bigint not null, data jsonb not null, updated_at timestamptz not null default now(), primary key (coll, id));' +
      "create unique index if not exists crm_active_bay on crm_docs ((data->>'bay')) where coll='bookings' and (data->>'bay') in ('1','2','3');" +
      'create table if not exists crm_seq (coll text primary key, n bigint not null);'
    ).catch(function (e) { ready = null; throw e; });
  }
  return ready;
}

// ---- файл (запись по очереди, через временный файл)
let queue = Promise.resolve();
function filePath() { return process.env.CRM_DATA_FILE || path.join(process.cwd(), '.data', 'crm.json'); }
function readDb() {
  try { return JSON.parse(fs.readFileSync(filePath(), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return { seq: {}, docs: {} }; throw e; }
}
function writeDb(db) {
  const p = filePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p + '.tmp', JSON.stringify(db));
  fs.renameSync(p + '.tmp', p);
}
function withDb(fn) {
  const run = queue.then(function () { const db = readDb(); const out = fn(db); writeDb(db); return out; });
  queue = run.catch(function () {});
  return run;
}

function strip(data) { const o = Object.assign({}, data); delete o.id; return o; }

async function list(coll) {
  if (kind() === 'pg') {
    await pgReady();
    const r = await pg().query('select id, data from crm_docs where coll = $1 order by id', [coll]);
    return r.rows.map(function (x) { return Object.assign({}, x.data, { id: Number(x.id) }); });
  }
  await queue;
  const db = readDb();
  return Object.values(db.docs[coll] || {});
}

async function insert(coll, data) {
  if (kind() === 'pg') {
    await pgReady();
    const n = await pg().query('insert into crm_seq (coll, n) values ($1, 1) on conflict (coll) do update set n = crm_seq.n + 1 returning n', [coll]);
    const id = Number(n.rows[0].n);
    await pg().query('insert into crm_docs (coll, id, data) values ($1, $2, $3)', [coll, id, strip(data)]);
    return Object.assign(strip(data), { id: id });
  }
  return withDb(function (db) {
    db.seq[coll] = (db.seq[coll] || 0) + 1;
    const id = db.seq[coll];
    db.docs[coll] = db.docs[coll] || {};
    db.docs[coll][id] = Object.assign(strip(data), { id: id });
    return db.docs[coll][id];
  });
}

// Полная замена данных записи. Возвращает null, если записи нет.
async function update(coll, id, data) {
  if (coll === 'bookings') {
    const clean = strip(data);
    delete clean.bay;
    delete clean.bayUntil;
    if (kind() === 'pg') {
      await pgReady();
      const r = await pg().query(`update crm_docs set data = $2::jsonb ||
        case when data ? 'bay' then jsonb_strip_nulls(jsonb_build_object('bay', data->'bay', 'bayUntil', data->'bayUntil', 'status', 'Приехал'::text)) else '{}'::jsonb end,
        updated_at = now() where coll = 'bookings' and id = $1 returning data`, [id, clean]);
      return r.rowCount ? Object.assign({}, r.rows[0].data, { id }) : null;
    }
    return withDb(db => {
      const old = (db.docs.bookings || {})[id];
      if (!old) return null;
      if (old.bayUntil) clean.bayUntil = old.bayUntil;
      if (old.bay) Object.assign(clean, { bay: old.bay, status: 'Приехал' });
      return db.docs.bookings[id] = Object.assign(clean, { id });
    });
  }
  if (kind() === 'pg') {
    await pgReady();
    const r = await pg().query('update crm_docs set data = $3, updated_at = now() where coll = $1 and id = $2', [coll, id, strip(data)]);
    return r.rowCount ? Object.assign(strip(data), { id: id }) : null;
  }
  return withDb(function (db) {
    if (!db.docs[coll] || !db.docs[coll][id]) return null;
    db.docs[coll][id] = Object.assign(strip(data), { id: id });
    return db.docs[coll][id];
  });
}

// 23:00 в Симферополе — 20:00 UTC, независимо от часового пояса сервера.
function nextBayReset(now = Date.now()) {
  const day = 86400000, todayAt20 = Math.floor(now / day) * day + 20 * 3600000;
  return now < todayAt20 ? todayAt20 : todayAt20 + day;
}

async function clearBay(id, bay, until) {
  if (kind() === 'pg') {
    await pgReady();
    const r = await pg().query(`update crm_docs set data = (data - 'bayUntil') || '{"bay":-1,"status":"Приехал"}'::jsonb, updated_at = now()
      where coll = 'bookings' and id = $1 and data->>'bay' = $2 and coalesce(data->>'bayUntil','') = $3`, [id, String(bay), until]);
    return !!r.rowCount;
  }
  return withDb(db => {
    const b = (db.docs.bookings || {})[id];
    if (!b || b.bay !== bay || (b.bayUntil || '') !== until) return false;
    b.bay = -1;
    b.status = 'Приехал';
    delete b.bayUntil;
    return true;
  });
}

async function clearExpiredBays(now = Date.now()) {
  const iso = new Date(now).toISOString();
  const lastResetDay = new Date(nextBayReset(now) - 86400000).toISOString().slice(0, 10);
  if (kind() === 'pg') {
    await pgReady();
    await pg().query(`update crm_docs set data = data - 'bay' - 'bayUntil', updated_at = now()
      where coll = 'bookings' and data->>'bay' in ('1','2','3') and
      (case when data ? 'bayUntil' then data->>'bayUntil' <= $1 else coalesce(data->>'date','') <= $2 end)`, [iso, lastResetDay]);
    return;
  }
  await withDb(db => {
    for (const b of Object.values(db.docs.bookings || {})) {
      if (b.bay > 0 && (b.bayUntil ? b.bayUntil <= iso : (b.date || '') <= lastResetDay)) {
        delete b.bay;
        delete b.bayUntil;
      }
    }
  });
}

// Положительный bay занимает пост, -1 означает завершённую работу.
async function changeBay(id, bay, date) {
  if (kind() === 'pg') {
    await pgReady();
    const condition = bay === -1 ? "(data->>'bay') in ('1','2','3','-1')" :
      "data->>'date' = $3 and data->>'status' in ('Приехал','Записан') and (not (data ? 'bay') or data->>'bay' = ($2::integer)::text)";
    const until = bay === -1 ? "'{}'::jsonb" : "jsonb_build_object('bayUntil', coalesce(data->>'bayUntil', $4::text))";
    const args = bay === -1 ? [id, bay] : [id, bay, date, new Date(nextBayReset()).toISOString()];
    try {
      const r = await pg().query(`update crm_docs set data = (data - 'bayUntil') || ${until} || jsonb_build_object('bay', $2::integer,
        'status', 'Приехал'::text), updated_at = now() where coll = 'bookings' and id = $1 and (${condition}) returning data`, args);
      return r.rowCount ? Object.assign({}, r.rows[0].data, { id }) : null;
    } catch (e) {
      if (e.code === '23505' && e.constraint === 'crm_active_bay') return null;
      throw e;
    }
  }
  return withDb(db => {
    const all = db.docs.bookings || {}, b = all[id];
    if (!b) return null;
    if (bay === -1) {
      if (!b.bay) return null;
    } else {
      if (b.date !== date || !['Приехал', 'Записан'].includes(b.status) || (b.bay && b.bay !== bay)) return null;
      if (Object.values(all).some(x => x.id !== id && x.bay === bay)) return null;
    }
    if (bay === -1) delete b.bayUntil;
    else if (!b.bayUntil) b.bayUntil = new Date(nextBayReset()).toISOString();
    return Object.assign(b, { status: 'Приехал', bay });
  });
}

async function remove(coll, id) {
  if (kind() === 'pg') {
    await pgReady();
    const r = await pg().query('delete from crm_docs where coll = $1 and id = $2', [coll, id]);
    return r.rowCount > 0;
  }
  return withDb(function (db) {
    if (!db.docs[coll] || !db.docs[coll][id]) return false;
    delete db.docs[coll][id];
    return true;
  });
}

// Перенос базы: заменяет всю коллекцию записями с их прежними номерами (для переезда с ПК в облако)
async function replaceAll(coll, docs, seq) {
  if (kind() === 'pg') {
    await pgReady();
    const c = await pg().connect();
    try {
      await c.query('begin');
      await c.query('delete from crm_docs where coll = $1', [coll]);
      for (const d of docs) await c.query('insert into crm_docs (coll, id, data) values ($1, $2, $3)', [coll, d.id, strip(d)]);
      await c.query('insert into crm_seq (coll, n) values ($1, $2) on conflict (coll) do update set n = $2', [coll, seq]);
      await c.query('commit');
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
    return;
  }
  return withDb(function (db) {
    db.docs[coll] = {};
    for (const d of docs) db.docs[coll][d.id] = Object.assign(strip(d), { id: d.id });
    db.seq[coll] = seq;
  });
}

// Журнал: все записи коллекций с именами от from до to включительно (по алфавиту), одним запросом
async function listRange(from, to) {
  if (kind() === 'pg') {
    await pgReady();
    const r = await pg().query('select coll, id, data from crm_docs where coll >= $1 and coll <= $2 order by coll, id', [from, to]);
    return r.rows.map(function (x) { return Object.assign({}, x.data, { id: Number(x.id) }); });
  }
  await queue;
  const db = readDb(), res = [];
  Object.keys(db.docs).forEach(function (c) { if (c >= from && c <= to) Object.values(db.docs[c]).forEach(function (d) { res.push(d); }); });
  return res;
}
// Журнал: удалить целиком коллекции с именами от from (включительно) до below (не включая)
async function removeBelow(from, below) {
  if (kind() === 'pg') {
    await pgReady();
    await pg().query('delete from crm_docs where coll >= $1 and coll < $2', [from, below]);
    await pg().query('delete from crm_seq where coll >= $1 and coll < $2', [from, below]);
    return;
  }
  await queue;
  const has = Object.keys(readDb().docs).some(function (c) { return c >= from && c < below; });
  if (!has) return;
  return withDb(function (db) {
    Object.keys(db.docs).forEach(function (c) { if (c >= from && c < below) { delete db.docs[c]; delete db.seq[c]; } });
  });
}

module.exports = { clearBay, clearExpiredBays, nextBayReset, changeBay, listRange: listRange, removeBelow: removeBelow, kind: kind, available: available, list: list, insert: insert, update: update, remove: remove, replaceAll: replaceAll };
