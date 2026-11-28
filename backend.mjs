import crypto from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import multer from 'multer';
import nodemailer from 'nodemailer';

const initialNodeEnvironment = process.env.NODE_ENV;
dotenv.config({ override: initialNodeEnvironment !== 'production' && initialNodeEnvironment !== 'test' });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDirectory = path.resolve(__dirname, process.env.DB_PATH ? path.dirname(process.env.DB_PATH) : 'data');
const databasePath = path.resolve(__dirname, process.env.DB_PATH || 'data/site.sqlite');
const uploadDirectory = path.join(dataDirectory, 'uploads');
const appOrigin = new URL(process.env.APP_ORIGIN || 'http://localhost:3000').origin;
const isProduction = process.env.NODE_ENV === 'production';
const sessionCookieName = isProduction ? '__Host-egirl-session' : 'egirl-session';
const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const verificationLifetimeMs = 24 * 60 * 60 * 1000;
const scrypt = promisify(crypto.scrypt);
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
const ADMIN_ACCESS_CODE = process.env.ADMIN_ACCESS_CODE || '';
const adminCodeSalt = crypto.randomBytes(16);
const adminCodeHash = ADMIN_ACCESS_CODE ? crypto.scryptSync(ADMIN_ACCESS_CODE, adminCodeSalt, 64) : null;

if (isProduction && (!appOrigin.startsWith('https://') || !ADMIN_EMAIL || !ADMIN_USERNAME || !ADMIN_ACCESS_CODE)) {
  throw new Error('Production requires an HTTPS APP_ORIGIN, ADMIN_EMAIL, ADMIN_USERNAME and ADMIN_ACCESS_CODE.');
}

if (isProduction && (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASSWORD || !process.env.SMTP_FROM)) {
  throw new Error('Production requires SMTP_HOST, SMTP_USER, SMTP_PASSWORD and SMTP_FROM.');
}

fs.mkdirSync(dataDirectory, { recursive: true });
fs.mkdirSync(uploadDirectory, { recursive: true });

const database = new DatabaseSync(databasePath);
database.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    email_verified_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS verification_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS site_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS users_username_case_insensitive ON users(lower(username));
`);

if (ADMIN_EMAIL) {
  database.prepare("UPDATE users SET role = CASE WHEN lower(email) = ? THEN 'admin' ELSE 'user' END").run(ADMIN_EMAIL);
}

const DEFAULT_CATALOG = {
  egirls: {
    egirl11: { firstName: 'Елена', lastName: 'Дилдо', city: 'Москва', age: 36, price: 99, oldPrice: 999, perks: ['Дерзкий характер без фильтров', 'Общение с огоньком и провокациями', 'Никаких скучных разговоров'] },
    egirl12: { firstName: 'Анастасия', lastName: 'Брагина', city: 'Санкт-Петербург', age: 22, price: 99, oldPrice: 999, perks: ['Яркая энергия без тормозов', 'Общение с настроением и юмором', 'Всегда есть что обсудить'] },
    egirl13: { firstName: 'Игорь', lastName: 'Синяк', city: 'Казань', age: 33, price: 99, oldPrice: 999, perks: ['Эпатаж без границ', 'Общение с перчинкой и сарказмом', 'Скучно точно не будет'] },
    egirl14: { firstName: 'Мама', lastName: 'Огра', city: 'Минск', age: 52, price: 99, oldPrice: 999, perks: ['Материнская забота с характером', 'Тёплые разговоры по душам', 'Поддержка с огрским размахом'] },
    egirl15: { firstName: 'Эмма', lastName: 'Майерс', city: 'Нижний Новгород', age: 24, price: 99, oldPrice: 999, perks: ['Милая улыбка с ноткой безумия', 'Лёгкое общение и искренний смех', 'Позитив даже в самый странный день'] },
    egirl16: { firstName: 'Уэнсдей', lastName: 'Аддамс', city: 'Екатеринбург', age: 24, price: 99, oldPrice: 999, perks: ['Мрачный вайб без лишних эмоций', 'Саркастичные разговоры после полуночи', 'Поддержка без сантиментов'] },
    'egirl-booked': { firstName: 'VIP-Сопровождение', lastName: '', city: 'Москва', age: 22, price: 99, oldPrice: 999, perks: ['Персональное общение', 'Совместные катки', 'Полный вечерний формат'] }
  },
  votes: { 25: 249, 24: 181, 22: 128 },
  images: {}
};

const EGIRL_NUMBERS = {
  egirl11: 11,
  egirl12: 12,
  egirl13: 13,
  egirl14: 14,
  egirl15: 15,
  egirl16: 16,
  'egirl-booked': 22
};
const EGIRL_IDS = Object.keys(EGIRL_NUMBERS);

function getCatalog() {
  const row = database.prepare('SELECT setting_value FROM site_settings WHERE setting_key = ?').get('catalog');
  if (!row) return structuredClone(DEFAULT_CATALOG);
  try {
    return JSON.parse(row.setting_value);
  } catch (error) {
    console.error('Stored site settings are invalid JSON:', error);
    throw new Error('Stored site settings are invalid.');
  }
}

function saveCatalog(catalog) {
  database.prepare(`
    INSERT INTO site_settings (setting_key, setting_value, updated_at)
    VALUES ('catalog', ?, ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at
  `).run(JSON.stringify(catalog), Date.now());
}

function validateCatalog(input) {
  if (!input || typeof input !== 'object' || !input.egirls || typeof input.egirls !== 'object' || !input.votes || typeof input.votes !== 'object') {
    return { error: 'Проверьте данные настроек.' };
  }

  const submittedIds = Object.keys(input.egirls).sort();
  if (submittedIds.join(',') !== [...EGIRL_IDS].sort().join(',')) return { error: 'Список карточек не совпадает с приложением.' };

  const egirls = {};
  for (const id of EGIRL_IDS) {
    const item = input.egirls[id];
    if (!item || typeof item !== 'object') return { error: 'Не удалось прочитать данные карточки.' };
    const firstName = typeof item.firstName === 'string' ? item.firstName.trim() : '';
    const lastName = typeof item.lastName === 'string' ? item.lastName.trim() : '';
    const city = typeof item.city === 'string' ? item.city.trim() : '';
    if (!firstName || firstName.length > 50 || lastName.length > 50 || !city || city.length > 60) {
      return { error: 'Проверьте имя, фамилию и город (до 50/50/60 символов).' };
    }

    const { age, price, oldPrice } = item;
    if (!Number.isInteger(age) || age < 18 || age > 99 ||
        !Number.isInteger(price) || price < 0 || price > 1000000 ||
        !Number.isInteger(oldPrice) || oldPrice < 0 || oldPrice > 1000000) {
      return { error: 'Проверьте возраст (18–99) и цены (0–1 000 000).' };
    }

    if (!Array.isArray(item.perks) || item.perks.length < 1 || item.perks.length > 5 ||
        item.perks.some(perk => typeof perk !== 'string' || !perk.trim() || perk.trim().length > 180)) {
      return { error: 'У каждой карточки должно быть от 1 до 5 пунктов описания.' };
    }

    egirls[id] = {
      firstName,
      lastName,
      city,
      age,
      price,
      oldPrice,
      perks: item.perks.map(perk => perk.trim())
    };
  }

  const votes = {};
  for (const option of ['25', '24', '22']) {
    const value = input.votes[option];
    if (!Number.isSafeInteger(value) || value < 0 || value > 1000000000) return { error: 'Проверьте значения голосов.' };
    votes[option] = value;
  }

  return { catalog: { egirls, votes, images: getCatalog().images || {} } };
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function makeHash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function verifyAdminAccessCode(value) {
  if (!adminCodeHash || typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 256) return false;
  const candidate = crypto.scryptSync(value, adminCodeSalt, adminCodeHash.length);
  return crypto.timingSafeEqual(candidate, adminCodeHash);
}

function cookieOptions(maxAge, request) {
  const forwardedProto = String(request?.get?.('x-forwarded-proto') || '').split(',')[0].trim();
  return {
    httpOnly: true,
    secure: isProduction || forwardedProto === 'https' || Boolean(request?.secure),
    sameSite: 'strict',
    path: '/',
    maxAge
  };
}

function getCookie(request, name) {
  const prefix = `${name}=`;
  const part = (request.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(prefix));
  return part ? part.slice(prefix.length) : '';
}

function requireSameOrigin(request, response, next) {
  const originHeader = request.get('origin');
  let originUrl = null;
  try {
    originUrl = originHeader ? new URL(originHeader) : null;
  } catch {
    originUrl = null;
  }
  const host = request.get('host');
  const allowed = originUrl && (originUrl.origin === appOrigin || (host && originUrl.host === host));
  if (!allowed) return response.status(403).json({ error: 'Запрос отклонён. Обновите страницу и попробуйте снова.' });
  next();
}

function findAuthenticatedUser(request) {
  const token = getCookie(request, sessionCookieName);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;

  const row = database.prepare(`
    SELECT users.id, users.email, users.username, users.role, users.email_verified_at, sessions.expires_at
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ?
  `).get(makeHash(token));

  if (!row || row.expires_at <= Date.now() || !row.email_verified_at) {
    if (row) database.prepare('DELETE FROM sessions WHERE token_hash = ?').run(makeHash(token));
    return null;
  }

  return row;
}

function requireUser(request, response, next) {
  const user = findAuthenticatedUser(request);
  if (!user) {
    response.clearCookie(sessionCookieName, cookieOptions(0, request));
    return response.status(401).json({ error: 'Войдите в аккаунт.' });
  }
  request.user = user;
  next();
}

function requireAdmin(request, response, next) {
  if (!request.user || request.user.role !== 'admin' || request.user.email.toLowerCase() !== ADMIN_EMAIL) {
    return response.status(403).json({ error: 'Доступ только для администратора.' });
  }
  next();
}

function createMailer() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASSWORD || !process.env.SMTP_FROM) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    requireTLS: process.env.SMTP_SECURE !== 'true' && process.env.SMTP_REQUIRE_TLS !== 'false',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
  });
}

const mailer = createMailer();

async function sendVerificationEmail(email, code, verificationUrl) {
  if (!mailer) throw new Error('Почтовый сервер не настроен.');
  await mailer.sendMail({
    from: process.env.SMTP_FROM,
    to: email,
    subject: 'Подтвердите почту EGIRLZ',
    text: `Подтвердите почту по ссылке: ${verificationUrl}\n\nЕсли ссылка не открывается, резервный код подтверждения: ${code}\nСсылка и код действуют 24 часа. Никому не сообщайте их.`,
    html: `<p>Нажмите, чтобы подтвердить почту:</p><p><a href="${verificationUrl}">Подтвердить почту</a></p><p>Если ссылка не открывается, резервный код подтверждения:</p><p style="font-size:32px;font-weight:bold;letter-spacing:8px">${code}</p><p>Ссылка и код действуют 24 часа. Никому не сообщайте их.</p>`
  });
}

async function createAndSendVerification(userId, email) {
  if (!mailer) throw new Error('Почтовый сервер не настроен.');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const salt = crypto.randomBytes(16);
  const codeHash = crypto.scryptSync(code, salt, 64).toString('hex');
  const linkToken = crypto.randomBytes(32).toString('hex');
  const linkHash = crypto.createHash('sha256').update(linkToken).digest('hex');
  const expiresAt = Date.now() + verificationLifetimeMs;

  database.prepare('DELETE FROM verification_tokens WHERE user_id = ?').run(userId);
  const insertToken = database.prepare('INSERT INTO verification_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)');
  insertToken.run(`${salt.toString('hex')}:${codeHash}`, userId, expiresAt);
  insertToken.run(`link:${linkHash}`, userId, expiresAt);

  const verificationUrl = new URL('/api/auth/verify-link', appOrigin);
  verificationUrl.searchParams.set('token', linkToken);
  await sendVerificationEmail(email, code, verificationUrl.toString());
}

function verificationEmailError(error) {
  console.error('Verification email delivery failed:', error.code || error.responseCode || error.message);
  if (error.code === 'EAUTH' || error.responseCode === 535) {
    return 'Google отклонил SMTP-авторизацию. Проверьте адрес Gmail в SMTP_USER и SMTP_FROM, включите двухэтапную аутентификацию и укажите пароль приложения Google в SMTP_PASSWORD файла .env. Не используйте обычный пароль аккаунта.';
  }
  return 'Не удалось отправить письмо. Проверьте подключение и настройки SMTP на сервере.';
}

function sendVerificationLinkResult(response, status, verified) {
  const heading = verified ? 'Почта подтверждена' : 'Ссылка недействительна или устарела';
  const message = verified
    ? 'Вернитесь в приложение и войдите в аккаунт.'
    : 'Запросите новое письмо для подтверждения и откройте ссылку из него.';
  response.status(status).type('html').set('Cache-Control', 'no-store').send(
    `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title><body style="font-family:Segoe UI,sans-serif;background:#100e0c;color:#f6efe6;min-height:100vh;display:grid;place-items:center"><main style="max-width:520px;padding:32px;border:1px solid #ffffff22;border-radius:20px;background:#1a1613"><h1>${heading}</h1><p>${message}</p></main></body></html>`
  );
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: isProduction ? [] : null
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(express.json({ limit: '32kb' }));

const registerLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
const verifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });

app.get('/api/site-settings', (request, response, next) => {
  try {
    response.json(getCatalog());
  } catch (error) {
    next(error);
  }
});

app.get('/api/auth/status', (request, response) => {
  response.json({ registrationEnabled: Boolean(mailer) });
});

app.post('/api/auth/register', registerLimiter, requireSameOrigin, async (request, response, next) => {
  try {
    const email = normalizeEmail(request.body.email);
    const username = typeof request.body.username === 'string' ? request.body.username.trim() : '';
    const password = typeof request.body.password === 'string' ? request.body.password : '';

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
      return response.status(400).json({ error: 'Введите корректный адрес электронной почты.' });
    }
    if (!/^[\p{L}\p{N}_.-]{3,32}$/u.test(username)) {
      return response.status(400).json({ error: 'Логин: от 3 до 32 символов, буквы, цифры, точка, дефис или подчёркивание.' });
    }
    if (email === ADMIN_EMAIL && ADMIN_USERNAME && username.toLowerCase() !== ADMIN_USERNAME.toLowerCase()) {
      return response.status(400).json({ error: 'Для аккаунта администратора используйте настроенный логин.' });
    }
    if (password.length < 12 || Buffer.byteLength(password, 'utf8') > 1024) {
      return response.status(400).json({ error: 'Пароль должен содержать не менее 12 символов.' });
    }
    if (!mailer) return response.status(503).json({ error: 'Регистрация временно недоступна: администратор ещё не настроил отправку почты.' });

    let user = database.prepare('SELECT id, username, password_salt, password_hash, email_verified_at FROM users WHERE email = ?').get(email);
    if (!user) {
      const usernameTaken = database.prepare('SELECT 1 FROM users WHERE lower(username) = lower(?)').get(username);
      if (usernameTaken) return response.status(409).json({ error: 'Этот логин уже занят.' });

      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = (await scrypt(password, salt, 64)).toString('hex');
      const id = crypto.randomUUID();
      const role = email === ADMIN_EMAIL ? 'admin' : 'user';
      database.prepare(`
        INSERT INTO users (id, email, username, password_salt, password_hash, role, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, email, username, salt, passwordHash, role, Date.now());
      user = { id, email_verified_at: null };
    } else if (user.email_verified_at) {
      return response.status(202).json({ message: 'Если аккаунт можно зарегистрировать, на указанный адрес отправлена ссылка подтверждения.' });
    } else {
      const existingPasswordHash = await scrypt(password, user.password_salt, 64);
      const storedPasswordHash = Buffer.from(user.password_hash, 'hex');
      if (user.username.toLowerCase() !== username.toLowerCase() ||
          existingPasswordHash.length !== storedPasswordHash.length ||
          !crypto.timingSafeEqual(existingPasswordHash, storedPasswordHash)) {
        return response.status(409).json({ error: 'Для этой почты уже начата регистрация. Укажите исходные логин и пароль, чтобы отправить код повторно.' });
      }
    }

    try {
      await createAndSendVerification(user.id, email);
    } catch (error) {
      return response.status(503).json({ error: verificationEmailError(error) });
    }
    response.status(202).json({ message: 'Письмо со ссылкой и резервным кодом отправлено. Проверьте входящие и папку «Спам».' });
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/verify', verifyLimiter, requireSameOrigin, (request, response, next) => {
  try {
    const email = normalizeEmail(request.body.email);
    const code = typeof request.body.code === 'string' ? request.body.code.trim() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !/^\d{6}$/.test(code)) {
      return response.status(400).json({ error: 'Введите почту и шестизначный код из письма.' });
    }
    const user = database.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (!user) return response.status(400).json({ error: 'Код неверный или срок его действия истёк.' });

    const rows = database.prepare('SELECT token_hash, expires_at FROM verification_tokens WHERE user_id = ?').all(user.id);
    const row = rows.find(item => {
      if (item.expires_at <= Date.now()) return false;
      const [saltHex, expectedHex] = item.token_hash.split(':');
      return /^[a-f0-9]{32}$/.test(saltHex || '') && /^[a-f0-9]{128}$/.test(expectedHex || '');
    });
    if (!row) {
      if (rows.length) database.prepare('DELETE FROM verification_tokens WHERE user_id = ?').run(user.id);
      return response.status(400).json({ error: 'Код неверный или срок его действия истёк.' });
    }
    const [saltHex, expectedHex] = row.token_hash.split(':');
    const candidate = crypto.scryptSync(code, Buffer.from(saltHex, 'hex'), 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (!crypto.timingSafeEqual(candidate, expected)) {
      return response.status(400).json({ error: 'Код неверный или срок его действия истёк.' });
    }

    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare('UPDATE users SET email_verified_at = ? WHERE id = ?').run(Date.now(), user.id);
      database.prepare('DELETE FROM verification_tokens WHERE user_id = ?').run(user.id);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    response.json({ message: 'Почта подтверждена. Теперь можно войти.' });
  } catch (error) {
    next(error);
  }
});

app.get('/api/auth/verify-link', verifyLimiter, (request, response, next) => {
  try {
    const token = typeof request.query.token === 'string' ? request.query.token : '';
    if (!/^[a-f0-9]{64}$/.test(token)) {
      return sendVerificationLinkResult(response, 400, false);
    }

    const linkHash = `link:${crypto.createHash('sha256').update(token).digest('hex')}`;
    const row = database.prepare('SELECT user_id, expires_at FROM verification_tokens WHERE token_hash = ?').get(linkHash);
    if (!row || row.expires_at <= Date.now()) {
      if (row) database.prepare('DELETE FROM verification_tokens WHERE user_id = ?').run(row.user_id);
      return sendVerificationLinkResult(response, 400, false);
    }

    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare('UPDATE users SET email_verified_at = ? WHERE id = ?').run(Date.now(), row.user_id);
      database.prepare('DELETE FROM verification_tokens WHERE user_id = ?').run(row.user_id);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    sendVerificationLinkResult(response, 200, true);
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/login', loginLimiter, requireSameOrigin, async (request, response, next) => {
  try {
    const identifier = typeof request.body.identifier === 'string' ? request.body.identifier.trim() : '';
    const password = typeof request.body.password === 'string' ? request.body.password : '';
    if (!identifier || !password || Buffer.byteLength(password, 'utf8') > 1024) {
      return response.status(400).json({ error: 'Введите логин или почту и пароль.' });
    }

    const user = database.prepare('SELECT * FROM users WHERE lower(email) = lower(?) OR lower(username) = lower(?)').get(identifier, identifier);
    if (!user) return response.status(401).json({ error: 'Неверный логин или пароль.' });

    const candidate = await scrypt(password, user.password_salt, 64);
    const expected = Buffer.from(user.password_hash, 'hex');
    if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
      return response.status(401).json({ error: 'Неверный логин или пароль.' });
    }
    if (!user.email_verified_at) {
      try {
        await createAndSendVerification(user.id, user.email);
      } catch (error) {
        return response.status(503).json({ error: verificationEmailError(error) });
      }
      return response.status(403).json({
        error: 'Почта ещё не подтверждена. Мы отправили новое письмо со ссылкой для подтверждения.',
        verificationRequired: true
      });
    }
    if (user.role === 'admin' && user.email.toLowerCase() === ADMIN_EMAIL && !verifyAdminAccessCode(request.body.adminCode)) {
      return response.status(401).json({ error: 'Неверный дополнительный код администратора.' });
    }

    const sessionToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + sessionLifetimeMs;
    database.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
      makeHash(sessionToken), user.id, expiresAt
    );
    response.cookie(sessionCookieName, sessionToken, cookieOptions(sessionLifetimeMs, request));
    response.json({
      user: { username: user.username, email: user.email, isAdmin: user.role === 'admin' && user.email.toLowerCase() === ADMIN_EMAIL }
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/auth/me', requireUser, (request, response) => {
  response.json({
    user: {
      username: request.user.username,
      email: request.user.email,
      isAdmin: request.user.role === 'admin' && request.user.email.toLowerCase() === ADMIN_EMAIL
    }
  });
});

app.post('/api/auth/logout', requireSameOrigin, (request, response) => {
  const token = getCookie(request, sessionCookieName);
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    database.prepare('DELETE FROM sessions WHERE token_hash = ?').run(makeHash(token));
  }
  response.clearCookie(sessionCookieName, cookieOptions(0, request));
  response.json({ message: 'Вы вышли из аккаунта.' });
});

app.get('/api/admin/site-settings', requireUser, requireAdmin, (request, response, next) => {
  try {
    response.json(getCatalog());
  } catch (error) {
    next(error);
  }
});

app.put('/api/admin/site-settings', requireSameOrigin, requireUser, requireAdmin, (request, response, next) => {
  try {
    const result = validateCatalog(request.body);
    if (result.error) return response.status(400).json({ error: result.error });
    saveCatalog(result.catalog);
    response.json({ message: 'Настройки сохранены.', catalog: result.catalog });
  } catch (error) {
    next(error);
  }
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024, files: 1 },
  fileFilter(request, file, callback) {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      return callback(new Error('Можно загружать только JPG, PNG или WebP.'));
    }
    callback(null, true);
  }
});

function detectImageExtension(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'jpg';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return '';
}

app.post('/api/admin/images/:id', requireSameOrigin, requireUser, requireAdmin, imageUpload.single('image'), async (request, response, next) => {
  try {
    const id = request.params.id;
    if (!Object.prototype.hasOwnProperty.call(EGIRL_NUMBERS, id) || !request.file) {
      return response.status(400).json({ error: 'Выберите изображение для существующей карточки.' });
    }
    const extension = detectImageExtension(request.file.buffer);
    if (!extension) return response.status(400).json({ error: 'Содержимое файла не похоже на JPG, PNG или WebP.' });

    const number = EGIRL_NUMBERS[id];
    const filename = `image${number}.${extension}`;
    await fsp.writeFile(path.join(uploadDirectory, filename), request.file.buffer);
    const catalog = getCatalog();
    catalog.images = catalog.images || {};
    catalog.images[number] = `/uploads/${filename}`;
    saveCatalog(catalog);
    response.json({ message: 'Фото сохранено.', image: catalog.images[number] });
  } catch (error) {
    next(error);
  }
});

app.get('/uploads/:filename', (request, response, next) => {
  const match = /^image(11|12|13|14|15|16|22)\.(jpg|png|webp)$/.exec(request.params.filename);
  if (!match) return response.sendStatus(404);
  const imageNumber = Number(match[1]);
  const catalog = getCatalog();
  const requestedPath = `/uploads/${request.params.filename}`;
  if (!Object.values(catalog.images || {}).includes(requestedPath)) return response.sendStatus(404);
  response.sendFile(path.join(uploadDirectory, request.params.filename), error => {
    if (error) next(error);
  });
});

app.use((request, response) => {
  if (request.path.startsWith('/api/')) return response.status(404).json({ error: 'Маршрут не найден.' });
  response.sendStatus(404);
});

app.use((error, request, response, next) => {
  if (response.headersSent) return next(error);
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return response.status(413).json({ error: 'Размер изображения не должен превышать 1 МБ.' });
  }
  if (error.message === 'Можно загружать только JPG, PNG или WebP.') {
    return response.status(400).json({ error: error.message });
  }
  console.error('Request failed:', error);
  response.status(500).json({ error: 'Внутренняя ошибка сервера.' });
});

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`Application backend listening on port ${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => {
      database.close();
      process.exit(0);
    });
  });
}
