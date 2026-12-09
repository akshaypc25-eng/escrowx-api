import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { pool, query } from './db.js';
import { verifyInitData } from './telegramAuth.js';

const { BOT_TOKEN, WEBAPP_URL, PORT = 3000 } = process.env;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN missing in .env');

const ADMIN_IDS = new Set(
  (process.env.ADMIN_TELEGRAM_IDS || '').split(',').map((s) => s.trim()).filter(Boolean)
);

const app = express();
app.set('trust proxy', 1); // Render/Railway sit behind a proxy
app.use(helmet());
app.use(cors({ origin: WEBAPP_URL || false }));
app.use(express.json({ limit: '50kb' }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

app.get('/health', (_req, res) => res.json({ ok: true }));

// ---------- auth: every /api request must carry verified Telegram initData ----------
async function auth(req, res, next) {
  const header = req.get('authorization') || '';
  const initData = header.startsWith('tma ') ? header.slice(4) : '';
  const tgUser = verifyInitData(initData, BOT_TOKEN);
  if (!tgUser) return res.status(401).json({ error: 'invalid_auth' });

  const { rows } = await query(
    `INSERT INTO users (telegram_id, username, first_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (telegram_id) DO UPDATE SET username = EXCLUDED.username, first_name = EXCLUDED.first_name
     RETURNING id, telegram_id, username, first_name, is_banned`,
    [tgUser.id, tgUser.username ?? null, tgUser.first_name ?? null]
  );
  const user = rows[0];
  if (user.is_banned) return res.status(403).json({ error: 'banned' });
  req.user = user;
  req.isAdmin = ADMIN_IDS.has(String(user.telegram_id));
  next();
}

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const requireAdmin = (req, res, next) => (req.isAdmin ? next() : res.status(403).json({ error: 'admin_only' }));

const CHAINS = ['evm', 'tron'];
const PAYMENT_TYPES = ['fiat', 'giftcard', 'crypto'];
const isPosNum = (v) => typeof v === 'number' ? Number.isFinite(v) && v > 0 : typeof v === 'string' && /^\d+(\.\d{1,6})?$/.test(v) && Number(v) > 0;
const isText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

const api = express.Router();
api.use(wrap(auth));

api.get('/me', (req, res) => res.json({ user: req.user, isAdmin: req.isAdmin }));

// ---------- offers ----------
api.get('/offers', wrap(async (req, res) => {
  const { chain, payment_type } = req.query;
  const { rows } = await query(
    `SELECT o.id, o.chain, o.token, o.amount, o.payment_type, o.payment_method, o.price,
            o.price_currency, o.terms, o.created_at, u.username AS seller_username
       FROM offers o JOIN users u ON u.id = o.seller_id
      WHERE o.status = 'open'
        AND ($1::text IS NULL OR o.chain = $1)
        AND ($2::text IS NULL OR o.payment_type = $2)
      ORDER BY o.created_at DESC LIMIT 50`,
    [CHAINS.includes(chain) ? chain : null, PAYMENT_TYPES.includes(payment_type) ? payment_type : null]
  );
  res.json({ offers: rows });
}));

api.post('/offers', wrap(async (req, res) => {
  const b = req.body || {};
  if (!CHAINS.includes(b.chain) || !PAYMENT_TYPES.includes(b.payment_type)
      || !isText(b.token, 12) || !isText(b.payment_method, 60) || !isText(b.price_currency, 8)
      || !isPosNum(b.amount) || !isPosNum(b.price) || (b.terms != null && !isText(b.terms, 500))) {
    return res.status(400).json({ error: 'invalid_offer' });
  }
  const { rows } = await query(
    `INSERT INTO offers (seller_id, chain, token, amount, payment_type, payment_method, price, price_currency, terms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [req.user.id, b.chain, b.token.toUpperCase(), b.amount, b.payment_type, b.payment_method.trim(),
     b.price, b.price_currency.toUpperCase(), b.terms?.trim() ?? null]
  );
  res.status(201).json({ offer: rows[0] });
}));

// Buyer accepts an offer -> trade is created; seller then locks funds on-chain.
api.post('/offers/:id/accept', wrap(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM offers WHERE id = $1 FOR UPDATE`, [req.params.id]);
    const offer = rows[0];
    if (!offer || offer.status !== 'open') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'offer_unavailable' }); }
    if (offer.seller_id === req.user.id) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'own_offer' }); }

    await client.query(`UPDATE offers SET status = 'in_trade' WHERE id = $1`, [offer.id]);
    const t = await client.query(
      `INSERT INTO trades (offer_id, seller_id, buyer_id, chain, token, amount)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [offer.id, offer.seller_id, req.user.id, offer.chain, offer.token, offer.amount]
    );
    await client.query('COMMIT');
    res.status(201).json({ trade: t.rows[0] });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

// ---------- trades ----------
async function loadTrade(req, res) {
  const { rows } = await query(`SELECT * FROM trades WHERE id = $1`, [req.params.id]);
  const trade = rows[0];
  const isParty = trade && (trade.seller_id === req.user.id || trade.buyer_id === req.user.id);
  if (!trade || (!isParty && !req.isAdmin)) { res.status(404).json({ error: 'not_found' }); return null; }
  return trade;
}

api.get('/trades', wrap(async (req, res) => {
  const { rows } = await query(
    `SELECT * FROM trades WHERE seller_id = $1 OR buyer_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [req.user.id]
  );
  res.json({ trades: rows });
}));

api.get('/trades/:id', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (trade) res.json({ trade });
}));

api.get('/trades/:id/messages', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  const { rows } = await query(
    `SELECT m.id, m.sender_id, m.body, m.created_at FROM messages m WHERE m.trade_id = $1 ORDER BY m.created_at ASC LIMIT 500`,
    [trade.id]
  );
  res.json({ messages: rows });
}));

api.post('/trades/:id/messages', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (!isText(req.body?.body, 2000)) return res.status(400).json({ error: 'invalid_message' });
  const { rows } = await query(
    `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1,$2,$3) RETURNING id, sender_id, body, created_at`,
    [trade.id, req.user.id, req.body.body.trim()]
  );
  res.status(201).json({ message: rows[0] });
}));

api.post('/trades/:id/dispute', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (trade.seller_id !== req.user.id && trade.buyer_id !== req.user.id) return res.status(403).json({ error: 'not_party' });
  if (!isText(req.body?.reason, 1000)) return res.status(400).json({ error: 'reason_required' });
  if (!['funded', 'paid'].includes(trade.status)) return res.status(409).json({ error: 'bad_status' });

  const { rows } = await query(
    `INSERT INTO disputes (trade_id, opened_by, reason) VALUES ($1,$2,$3) RETURNING *`,
    [trade.id, req.user.id, req.body.reason.trim()]
  );
  // Status moves to 'disputed' once the on-chain dispute() event is indexed.
  res.status(201).json({ dispute: rows[0] });
}));

// ---------- admin / arbiter ----------
api.get('/admin/disputes', requireAdmin, wrap(async (_req, res) => {
  const { rows } = await query(
    `SELECT d.*, t.chain, t.token, t.amount, t.onchain_deal_id, t.contract_address
       FROM disputes d JOIN trades t ON t.id = d.trade_id
      WHERE d.status = 'open' ORDER BY d.created_at ASC LIMIT 100`
  );
  res.json({ disputes: rows });
}));

api.post('/admin/disputes/:id/ban/:userId', requireAdmin, wrap(async (req, res) => {
  await query(`UPDATE users SET is_banned = TRUE WHERE id = $1`, [req.params.userId]);
  res.json({ ok: true });
}));

app.use('/api', api);

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'server_error' });
});

app.listen(PORT, () => console.log(`EscrowX API listening on :${PORT}`));
