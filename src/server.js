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

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function notifyTelegram(telegramId, htmlText, buttonText = 'Open EscrowX') {
  if (!telegramId || !BOT_TOKEN) return;
  try {
    const payload = {
      chat_id: String(telegramId),
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    if (WEBAPP_URL && WEBAPP_URL.startsWith('https://')) {
      payload.reply_markup = {
        inline_keyboard: [[{ text: buttonText, web_app: { url: WEBAPP_URL } }]],
      };
    }
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error('Telegram notify error:', err.message);
  }
}

async function notifyUserById(userId, htmlText, buttonText = 'Open Trade Room') {
  if (!userId) return;
  const { rows } = await query(`SELECT telegram_id FROM users WHERE id = $1`, [userId]).catch(() => ({ rows: [] }));
  if (rows[0]?.telegram_id) {
    await notifyTelegram(rows[0].telegram_id, htmlText, buttonText);
  }
}

function notifyAdmins(htmlText, buttonText = 'Open Arbiter Panel') {
  for (const adminTgId of ADMIN_IDS) {
    notifyTelegram(adminTgId, htmlText, buttonText);
  }
}

// Strictly allowed deposit wallets & supported coins
const DEPOSIT_WALLETS = {
  USDT_TRC20: {
    id: 'USDT_TRC20',
    coin: 'USDT',
    network: 'TRON (TRC20)',
    address: 'TJAQXhpn9Cnoan7oFQk616vB5hJYzAMBWr',
  },
  USDT_ERC20: {
    id: 'USDT_ERC20',
    coin: 'USDT',
    network: 'Ethereum (ERC20)',
    address: '0x4cc351ff40c6490431d975c0b572b163bfb54817',
  },
  SOL: {
    id: 'SOL',
    coin: 'SOL',
    network: 'Solana',
    address: 'e3QFBZ83aETTmU2eFxvCYybyjW8dFMFzqGFSBsjsaMr',
  },
  BTC: {
    id: 'BTC',
    coin: 'BTC',
    network: 'Bitcoin',
    address: '1K7jJNvEB2tGfg1nKE8BM1NRezFzs2RGea',
  },
};

const app = express();
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin: WEBAPP_URL || false }));
app.use(express.json({ limit: '2mb' }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

async function runMigrations() {
  await query(`
  ALTER TABLE offers DROP CONSTRAINT IF EXISTS offers_chain_check;
  ALTER TABLE offers ADD CONSTRAINT offers_chain_check CHECK (chain IN ('evm', 'tron', 'solana', 'bitcoin'));
  ALTER TABLE trades DROP CONSTRAINT IF EXISTS trades_chain_check;
  ALTER TABLE trades ADD CONSTRAINT trades_chain_check CHECK (chain IN ('evm', 'tron', 'solana', 'bitcoin'));
  ALTER TABLE users ADD COLUMN IF NOT EXISTS zero_fee_passes INT NOT NULL DEFAULT 0;
  ALTER TABLE offers ADD COLUMN IF NOT EXISTS payment_qr TEXT;
  ALTER TABLE offers ADD COLUMN IF NOT EXISTS upi_id TEXT;
  ALTER TABLE offers ADD COLUMN IF NOT EXISTS giftcard_brand TEXT;
  ALTER TABLE offers ADD COLUMN IF NOT EXISTS giftcard_country TEXT;
  ALTER TABLE offers ADD COLUMN IF NOT EXISTS offer_side TEXT NOT NULL DEFAULT 'sell' CHECK (offer_side IN ('sell', 'buy'));
  ALTER TABLE offers ADD COLUMN IF NOT EXISTS payment_details TEXT;
  ALTER TABLE offers ADD COLUMN IF NOT EXISTS sender_country TEXT;
  ALTER TABLE offers ADD COLUMN IF NOT EXISTS receiver_country TEXT;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS payment_qr TEXT;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS upi_id TEXT;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS giftcard_brand TEXT;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS giftcard_country TEXT;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS payment_details TEXT;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS sender_country TEXT;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS receiver_country TEXT;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS giftcard_proof JSONB;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS buyer_payment_done BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS seller_payment_done BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS fee_percent NUMERIC(6, 3) NOT NULL DEFAULT 0.5;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS fee_amount NUMERIC(38, 8) NOT NULL DEFAULT 0;
  ALTER TABLE trades ADD COLUMN IF NOT EXISTS net_amount NUMERIC(38, 8);

  CREATE TABLE IF NOT EXISTS platform_settings (
    id INT PRIMARY KEY DEFAULT 1,
    fee_percent NUMERIC(6, 3) NOT NULL DEFAULT 0.5 CHECK (fee_percent >= 0 AND fee_percent <= 20),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  INSERT INTO platform_settings (id, fee_percent) VALUES (1, 0.5) ON CONFLICT (id) DO NOTHING;

  CREATE TABLE IF NOT EXISTS wallets (
    user_id BIGINT PRIMARY KEY REFERENCES users(id),
    usdt_balance NUMERIC(38, 6) NOT NULL DEFAULT 0,
    sol_balance NUMERIC(38, 6) NOT NULL DEFAULT 0,
    btc_balance NUMERIC(38, 8) NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS deposits (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id),
    asset_key TEXT NOT NULL,
    coin TEXT NOT NULL,
    network TEXT NOT NULL,
    deposit_address TEXT NOT NULL,
    amount NUMERIC(38, 8) NOT NULL CHECK (amount > 0),
    tx_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'credited', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS withdrawals (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id),
    asset_key TEXT NOT NULL,
    coin TEXT NOT NULL,
    network TEXT NOT NULL,
    to_address TEXT NOT NULL,
    amount NUMERIC(38, 8) NOT NULL CHECK (amount > 0),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'rejected')),
    tx_hash TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  `);
}

app.get('/health', (_req, res) => res.json({ ok: true }));

async function getPlatformFeePercent(dbClient = null) {
  const runner = dbClient ? (q, p) => dbClient.query(q, p) : query;
  const { rows } = await runner(`SELECT fee_percent FROM platform_settings WHERE id = 1`);
  return Number(rows[0]?.fee_percent ?? 0.5);
}

// ---------- auth ----------
async function auth(req, res, next) {
  const header = req.get('authorization') || '';
  const initData = header.startsWith('tma ') ? header.slice(4) : '';
  const tgUser = verifyInitData(initData, BOT_TOKEN);
  if (!tgUser) return res.status(401).json({ error: 'invalid_auth' });

  const { rows } = await query(
    `INSERT INTO users (telegram_id, username, first_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (telegram_id) DO UPDATE SET username = EXCLUDED.username, first_name = EXCLUDED.first_name
     RETURNING id, telegram_id, username, first_name, is_banned, zero_fee_passes`,
    [tgUser.id, tgUser.username ?? null, tgUser.first_name ?? null]
  );
  const user = rows[0];
  if (user.is_banned) return res.status(403).json({ error: 'banned' });

  await query(`INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [user.id]);

  req.user = user;
  req.isAdmin = ADMIN_IDS.has(String(user.telegram_id));
  next();
}

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const requireAdmin = (req, res, next) => (req.isAdmin ? next() : res.status(403).json({ error: 'admin_only' }));

const ALLOWED_TOKENS = ['USDT', 'SOL', 'BTC'];
const CHAINS = ['evm', 'tron', 'solana', 'bitcoin'];
const PAYMENT_TYPES = ['fiat', 'giftcard', 'crypto'];
const isPosNum = (v) => typeof v === 'number' ? Number.isFinite(v) && v > 0 : typeof v === 'string' && /^\d+(\.\d{1,8})?$/.test(v) && Number(v) > 0;
const isText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isValidQr = (v) => v == null || (typeof v === 'string' && v.startsWith('data:image/') && v.length <= 1_500_000);

// Public downloadable QR image endpoint (allows Telegram WebApp.downloadFile & browser save)
app.get('/api/trades/:id/qr.jpg', wrap(async (req, res) => {
  const { rows } = await query(`SELECT payment_qr FROM trades WHERE id = $1`, [req.params.id]);
  const qr = rows[0]?.payment_qr;
  if (!qr || !qr.startsWith('data:image/')) return res.status(404).send('QR not found');
  const match = qr.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) return res.status(400).send('Invalid QR data');
  const buf = Buffer.from(match[2], 'base64');
  res.setHeader('Content-Type', match[1]);
  res.setHeader('Content-Disposition', `attachment; filename="escrowx-trade-${req.params.id}-qr.jpg"`);
  res.send(buf);
}));

const api = express.Router();
api.use(wrap(auth));

api.get('/me', wrap(async (req, res) => {
  const feePercent = await getPlatformFeePercent();
  res.json({ user: req.user, isAdmin: req.isAdmin, feePercent });
}));

api.get('/settings/fee', wrap(async (_req, res) => {
  const feePercent = await getPlatformFeePercent();
  res.json({ fee_percent: feePercent });
}));

api.post('/rewards/claim-zero-fee', wrap(async (req, res) => {
  const { rows } = await query(
    `UPDATE users SET zero_fee_passes = LEAST(zero_fee_passes + 1, 5)
      WHERE id = $1
      RETURNING zero_fee_passes`,
    [req.user.id]
  );
  res.json({ ok: true, zero_fee_passes: rows[0]?.zero_fee_passes ?? 1 });
}));

// ---------- user wallet & deposits ----------
api.get('/wallet', wrap(async (req, res) => {
  const { rows } = await query(`SELECT * FROM wallets WHERE user_id = $1`, [req.user.id]);
  const depRows = await query(
    `SELECT * FROM deposits WHERE user_id = $1 ORDER BY created_at DESC LIMIT 25`,
    [req.user.id]
  );
  const wdRows = await query(
    `SELECT * FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 25`,
    [req.user.id]
  );
  res.json({
    wallet: rows[0],
    supported_deposits: Object.values(DEPOSIT_WALLETS),
    deposits: depRows.rows,
    withdrawals: wdRows.rows,
  });
}));

api.post('/wallet/withdraw', wrap(async (req, res) => {
  const { asset_key, amount, to_address } = req.body || {};
  const asset = DEPOSIT_WALLETS[asset_key];
  if (!asset) return res.status(400).json({ error: 'unsupported_coin_or_network' });
  if (!isPosNum(amount)) return res.status(400).json({ error: 'invalid_amount' });
  if (!isText(to_address, 140)) return res.status(400).json({ error: 'destination_address_required' });

  const amt = Number(amount);
  const col = asset.coin === 'USDT' ? 'usdt_balance' : asset.coin === 'SOL' ? 'sol_balance' : 'btc_balance';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: wRows } = await client.query(`SELECT * FROM wallets WHERE user_id = $1 FOR UPDATE`, [req.user.id]);
    const bal = Number(wRows[0]?.[col] || 0);
    if (bal < amt) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `insufficient_${asset.coin.toLowerCase()}_balance` });
    }
    await client.query(
      `UPDATE wallets SET ${col} = ${col} - $1, updated_at = now() WHERE user_id = $2`,
      [amt, req.user.id]
    );
    const { rows } = await client.query(
      `INSERT INTO withdrawals (user_id, asset_key, coin, network, to_address, amount)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [req.user.id, asset.id, asset.coin, asset.network, to_address.trim(), amt]
    );
    await client.query('COMMIT');
    notifyAdmins(
      `💸 <b>New Withdrawal Request #${rows[0].id}</b>\n` +
      `User: @${escapeHtml(req.user.username || req.user.first_name || req.user.id)}\n` +
      `Amount: <b>${Number(rows[0].amount)} ${escapeHtml(rows[0].coin)}</b> (${escapeHtml(rows[0].network)})\n` +
      `Address: <code>${escapeHtml(rows[0].to_address)}</code>`
    );
    res.status(201).json({ withdrawal: rows[0] });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

api.post('/wallet/deposit', wrap(async (req, res) => {
  const { asset_key, amount, tx_hash } = req.body || {};
  const asset = DEPOSIT_WALLETS[asset_key];
  if (!asset) return res.status(400).json({ error: 'unsupported_coin_or_network' });
  if (!isPosNum(amount)) return res.status(400).json({ error: 'invalid_amount' });
  if (!isText(tx_hash, 140)) return res.status(400).json({ error: 'tx_hash_required' });

  const { rows } = await query(
    `INSERT INTO deposits (user_id, asset_key, coin, network, deposit_address, amount, tx_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [req.user.id, asset.id, asset.coin, asset.network, asset.address, amount, tx_hash.trim()]
  );
  notifyAdmins(
    `📥 <b>New Deposit Proof #${rows[0].id}</b>\n` +
    `User: @${escapeHtml(req.user.username || req.user.first_name || req.user.id)}\n` +
    `Amount: <b>${Number(rows[0].amount)} ${escapeHtml(rows[0].coin)}</b> (${escapeHtml(rows[0].network)})\n` +
    `TXID: <code>${escapeHtml(rows[0].tx_hash)}</code>`
  );
  res.status(201).json({ deposit: rows[0] });
}));

// ---------- offers ----------
api.get('/offers', wrap(async (req, res) => {
  const { chain, payment_type, currency, side } = req.query;
  const cleanCurr = typeof currency === 'string' && currency.trim().length > 0 ? currency.trim().toUpperCase() : null;
  const cleanSide = ['sell', 'buy'].includes(side) ? side : null;
  const { rows } = await query(
    `SELECT o.id, o.seller_id, COALESCE(o.offer_side, 'sell') AS offer_side, o.chain, o.token, o.amount,
            o.payment_type, o.payment_method, o.price, o.price_currency, o.terms, o.upi_id,
            o.giftcard_brand, o.giftcard_country, o.payment_details, o.sender_country, o.receiver_country,
            (o.payment_qr IS NOT NULL) AS has_qr, o.created_at, u.username AS seller_username
       FROM offers o JOIN users u ON u.id = o.seller_id
      WHERE o.status = 'open'
        AND ($1::text IS NULL OR o.chain = $1)
        AND ($2::text IS NULL OR o.payment_type = $2)
        AND ($3::text IS NULL OR o.price_currency = $3)
        AND ($4::text IS NULL OR COALESCE(o.offer_side, 'sell') = $4)
      ORDER BY o.created_at DESC LIMIT 50`,
    [CHAINS.includes(chain) ? chain : null, PAYMENT_TYPES.includes(payment_type) ? payment_type : null, cleanCurr, cleanSide]
  );
  res.json({ offers: rows });
}));

api.post('/offers', wrap(async (req, res) => {
  const b = req.body || {};
  const token = typeof b.token === 'string' ? b.token.trim().toUpperCase() : '';
  if (!ALLOWED_TOKENS.includes(token)) {
    return res.status(400).json({ error: 'only_USDT_SOL_BTC_allowed' });
  }
  if (!CHAINS.includes(b.chain) || !PAYMENT_TYPES.includes(b.payment_type)
      || !isText(b.payment_method, 60) || !isText(b.price_currency, 8)
      || !isPosNum(b.amount) || !isPosNum(b.price) || (b.terms != null && !isText(b.terms, 500))
      || !isValidQr(b.payment_qr)) {
    return res.status(400).json({ error: 'invalid_offer' });
  }
  if (b.payment_type === 'giftcard') {
    if (!isText(b.giftcard_brand, 60) || !isText(b.giftcard_country, 30)) {
      return res.status(400).json({ error: 'giftcard_brand_and_country_required' });
    }
  }
  const offerSide = b.offer_side === 'buy' ? 'buy' : 'sell';
  const upiId = isText(b.upi_id, 120) ? b.upi_id.trim() : null;
  const paymentDetails = isText(b.payment_details, 600) ? b.payment_details.trim() : null;
  const senderCountry = isText(b.sender_country, 60) ? b.sender_country.trim() : null;
  const receiverCountry = isText(b.receiver_country, 60) ? b.receiver_country.trim() : null;
  const gcBrand = b.payment_type === 'giftcard' && isText(b.giftcard_brand, 60) ? b.giftcard_brand.trim() : null;
  const gcCountry = b.payment_type === 'giftcard' && isText(b.giftcard_country, 30) ? b.giftcard_country.trim().toUpperCase() : null;
  try {
    const { rows } = await query(
      `INSERT INTO offers (seller_id, offer_side, chain, token, amount, payment_type, payment_method, price, price_currency, terms, payment_qr, upi_id, giftcard_brand, giftcard_country, payment_details, sender_country, receiver_country)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [req.user.id, offerSide, b.chain, token, b.amount, b.payment_type, b.payment_method.trim(),
       b.price, b.price_currency.toUpperCase(), b.terms?.trim() ?? null, b.payment_qr ?? null, upiId, gcBrand, gcCountry, paymentDetails, senderCountry, receiverCountry]
    );
    return res.status(201).json({ offer: rows[0] });
  } catch (dbErr) {
    if (dbErr.code === '42703') {
      await runMigrations();
      const { rows } = await query(
        `INSERT INTO offers (seller_id, offer_side, chain, token, amount, payment_type, payment_method, price, price_currency, terms, payment_qr, upi_id, giftcard_brand, giftcard_country, payment_details, sender_country, receiver_country)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
        [req.user.id, offerSide, b.chain, token, b.amount, b.payment_type, b.payment_method.trim(),
         b.price, b.price_currency.toUpperCase(), b.terms?.trim() ?? null, b.payment_qr ?? null, upiId, gcBrand, gcCountry, paymentDetails, senderCountry, receiverCountry]
      );
      return res.status(201).json({ offer: rows[0] });
    }
    throw dbErr;
  }
}));

api.post('/offers/:id/accept', wrap(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM offers WHERE id = $1 FOR UPDATE`, [req.params.id]);
    const offer = rows[0];
    if (!offer || offer.status !== 'open') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'offer_unavailable' }); }
    if (offer.seller_id === req.user.id) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'own_offer' }); }

    const isBuyAd = offer.offer_side === 'buy';
    const tradeSellerId = isBuyAd ? req.user.id : offer.seller_id;
    const tradeBuyerId = isBuyAd ? offer.seller_id : req.user.id;

    let feePercent = await getPlatformFeePercent(client);
    const { rows: passRows } = await client.query(
      `SELECT zero_fee_passes FROM users WHERE id = $1 FOR UPDATE`,
      [req.user.id]
    );
    if ((passRows[0]?.zero_fee_passes || 0) > 0) {
      await client.query(`UPDATE users SET zero_fee_passes = zero_fee_passes - 1 WHERE id = $1`, [req.user.id]);
      feePercent = 0;
    }
    const grossAmt = Number(offer.amount);
    const feeAmount = Number(((grossAmt * feePercent) / 100).toFixed(8));
    const netAmount = Number((grossAmt - feeAmount).toFixed(8));

    const initialDetails = offer.payment_details
      ? `[${isBuyAd ? 'Buyer Ad' : 'Seller Ad'}]: ${offer.payment_details}`
      : null;

    await client.query(`UPDATE offers SET status = 'in_trade' WHERE id = $1`, [offer.id]);
    const t = await client.query(
      `INSERT INTO trades (offer_id, seller_id, buyer_id, chain, token, amount, fee_percent, fee_amount, net_amount, payment_qr, upi_id, giftcard_brand, giftcard_country, payment_details, sender_country, receiver_country)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [offer.id, tradeSellerId, tradeBuyerId, offer.chain, offer.token, offer.amount, feePercent, feeAmount, netAmount, offer.payment_qr ?? null, offer.upi_id ?? null, offer.giftcard_brand ?? null, offer.giftcard_country ?? null, initialDetails, offer.sender_country ?? null, offer.receiver_country ?? null]
    );
    await client.query('COMMIT');
    const matcherName = escapeHtml(req.user.username ? `@${req.user.username}` : (req.user.first_name || `UID #${req.user.id}`));
    notifyUserById(
      offer.seller_id,
      `🤝 <b>New P2P Order #${t.rows[0].id}!</b>\n` +
      `${matcherName} matched your ${isBuyAd ? 'Buy' : 'Sell'} Ad for <b>${Number(offer.amount)} ${escapeHtml(offer.token)}</b> (${escapeHtml(offer.chain.toUpperCase())}).\n` +
      `Open the Trade Room to share/verify payment details.`
    );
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
    `SELECT id, offer_id, seller_id, buyer_id, chain, token, amount, fee_percent, fee_amount, net_amount, status,
            buyer_payment_done, seller_payment_done, created_at, (payment_qr IS NOT NULL) AS has_qr
       FROM trades WHERE seller_id = $1 OR buyer_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [req.user.id]
  );
  res.json({ trades: rows });
}));

api.get('/trades/:id', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (trade) res.json({ trade });
}));

api.post('/trades/:id/payment-details', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  const isSeller = trade.seller_id === req.user.id;
  const isBuyer = trade.buyer_id === req.user.id;
  if (!isSeller && !isBuyer) return res.status(403).json({ error: 'not_party' });

  const details = req.body?.payment_details;
  if (!isText(details, 600)) return res.status(400).json({ error: 'invalid_payment_details' });

  const roleLabel = isSeller ? 'Seller' : 'Buyer';
  const stamped = `[${roleLabel}]: ${details.trim()}`;
  const combined = trade.payment_details
    ? `${trade.payment_details}\n${stamped}`.slice(-1200)
    : stamped;

  const { rows } = await query(
    `UPDATE trades SET payment_details = $1 WHERE id = $2 RETURNING *`,
    [combined, trade.id]
  );
  await query(
    `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1, $2, $3)`,
    [trade.id, req.user.id, `🌍 ${roleLabel} shared International Payment Details:\n${details.trim()}`]
  );
  const recipientId = isSeller ? trade.buyer_id : trade.seller_id;
  notifyUserById(
    recipientId,
    `🌍 <b>${roleLabel} Shared Payment Details (Order #${trade.id})</b>\n` +
    `<code>${escapeHtml(details.trim())}</code>`
  );
  res.json({ trade: rows[0] });
}));

api.post('/trades/:id/upi', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (trade.seller_id !== req.user.id) return res.status(403).json({ error: 'seller_only' });
  const upi = req.body?.upi_id;
  if (!isText(upi, 120)) return res.status(400).json({ error: 'invalid_upi_id' });

  const { rows } = await query(
    `UPDATE trades SET upi_id = $1 WHERE id = $2 RETURNING *`,
    [upi.trim(), trade.id]
  );
  await query(
    `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1, $2, $3)`,
    [trade.id, req.user.id, `💳 Seller updated UPI ID for receiving INR: ${upi.trim()}`]
  );
  notifyUserById(
    trade.buyer_id,
    `💳 <b>Seller Shared UPI ID (Order #${trade.id})</b>\n` +
    `UPI: <code>${escapeHtml(upi.trim())}</code>\n` +
    `Complete your INR payment and tap <b>Payment Done</b>.`
  );
  res.json({ trade: rows[0] });
}));

api.post('/trades/:id/giftcard-proof', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (trade.buyer_id !== req.user.id) return res.status(403).json({ error: 'buyer_only' });
  if (['released', 'cancelled', 'refunded'].includes(trade.status)) {
    return res.status(409).json({ error: 'trade_already_closed' });
  }
  const { card_code, card_photo, receipt_photo, note } = req.body || {};
  if (!isText(card_code, 160)) return res.status(400).json({ error: 'giftcard_code_required' });
  if (!card_photo || !isValidQr(card_photo)) return res.status(400).json({ error: 'valid_card_photo_required' });
  if (!receipt_photo || !isValidQr(receipt_photo)) return res.status(400).json({ error: 'valid_receipt_photo_required' });

  const proofPayload = {
    card_code: card_code.trim(),
    card_photo,
    receipt_photo,
    note: isText(note, 300) ? note.trim() : null,
    submitted_at: new Date().toISOString(),
  };

  const { rows } = await query(
    `UPDATE trades SET giftcard_proof = $1::jsonb WHERE id = $2 RETURNING *`,
    [JSON.stringify(proofPayload), trade.id]
  );
  await query(
    `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1, $2, $3)`,
    [trade.id, req.user.id, '🎁 Buyer submitted Gift Card Proof (Card Photo + Purchase Receipt + Code). Seller: please redeem & verify before tapping Payment Done.']
  );
  notifyUserById(
    trade.seller_id,
    `🎁 <b>Gift Card Proof Submitted (Order #${trade.id})</b>\n` +
    `The buyer uploaded the <b>Card Photo, Purchase Receipt &amp; Code</b> for ${escapeHtml(trade.giftcard_brand || 'Gift Card')}.\n` +
    `Verify and redeem the card before tapping <b>Payment Done</b>.`
  );
  res.json({ trade: rows[0] });
}));

api.post('/trades/:id/qr', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (trade.seller_id !== req.user.id) return res.status(403).json({ error: 'seller_only' });
  const qr = req.body?.payment_qr;
  if (!qr || !isValidQr(qr)) return res.status(400).json({ error: 'invalid_qr_image' });

  const { rows } = await query(
    `UPDATE trades SET payment_qr = $1 WHERE id = $2 RETURNING *`,
    [qr, trade.id]
  );
  await query(
    `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1, $2, $3)`,
    [trade.id, req.user.id, '📷 Seller uploaded Payment QR code for receiving INR.']
  );
  notifyUserById(
    trade.buyer_id,
    `📷 <b>Seller Uploaded INR Payment QR (Order #${trade.id})</b>\n` +
    `Open the Trade Room to scan/download the QR and pay.`
  );
  res.json({ trade: rows[0] });
}));

api.post('/trades/:id/fund', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (trade.seller_id !== req.user.id) return res.status(403).json({ error: 'seller_only' });
  if (trade.status !== 'pending_funding') return res.status(409).json({ error: 'bad_status' });

  const { rows } = await query(
    `UPDATE trades SET status = 'funded' WHERE id = $1 RETURNING *`,
    [trade.id]
  );
  await query(
    `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1, $2, $3)`,
    [trade.id, req.user.id, '✅ Seller locked funds in escrow.']
  );
  res.json({ trade: rows[0] });
}));

// "Payment Done" for BOTH parties (Buyer marks fiat sent; Seller marks payment received/done).
// Once BOTH parties tap "Payment Done", the trade automatically completes ('released').
api.post('/trades/:id/payment-done', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (['released', 'cancelled', 'refunded'].includes(trade.status)) {
    return res.status(409).json({ error: 'trade_already_closed' });
  }

  const isSeller = trade.seller_id === req.user.id;
  const isBuyer = trade.buyer_id === req.user.id;
  if (!isSeller && !isBuyer) return res.status(403).json({ error: 'not_party' });

  if (isBuyer && trade.giftcard_brand && !trade.giftcard_proof) {
    return res.status(400).json({ error: 'submit_giftcard_photo_receipt_and_code_first' });
  }

  const buyerDone = isBuyer ? true : Boolean(trade.buyer_payment_done);
  const sellerDone = isSeller ? true : Boolean(trade.seller_payment_done);
  const bothDone = buyerDone && sellerDone;

  const nextStatus = bothDone ? 'released' : (isBuyer && trade.status === 'funded' ? 'paid' : trade.status);

  const { rows } = await query(
    `UPDATE trades
        SET buyer_payment_done = $1,
            seller_payment_done = $2,
            status = $3
      WHERE id = $4
      RETURNING *`,
    [buyerDone, sellerDone, nextStatus, trade.id]
  );

  if (bothDone) {
    await query(`UPDATE offers SET status = 'closed' WHERE id = $1`, [trade.offer_id]);
    if (trade.giftcard_proof) {
      await query(
        `UPDATE trades SET giftcard_proof = '{"wiped":true}'::jsonb WHERE id = $1`,
        [trade.id]
      );
    }
    const feeAmt = Number(trade.fee_amount || 0);
    if (feeAmt > 0 && ADMIN_IDS.size > 0) {
      const firstAdminTgId = [...ADMIN_IDS][0];
      const col = trade.token === 'USDT' ? 'usdt_balance' : trade.token === 'SOL' ? 'sol_balance' : 'btc_balance';
      await query(
        `UPDATE wallets SET ${col} = ${col} + $1, updated_at = now()
          WHERE user_id = (SELECT id FROM users WHERE telegram_id = $2 LIMIT 1)`,
        [feeAmt, firstAdminTgId]
      ).catch(() => {});
    }
    await query(
      `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1, $2, $3)`,
      [trade.id, req.user.id, `🎉 ${isSeller ? 'Seller' : 'Buyer'} tapped "Payment Done". Both parties confirmed — Trade Completed & Funds Released! (Platform Fee: ${Number(trade.fee_amount || 0)} ${trade.token})`]
    );
    const doneBanner =
      `🎉 <b>Order #${trade.id} Completed!</b>\n` +
      `Both parties confirmed payment for <b>${Number(trade.amount)} ${escapeHtml(trade.token)}</b>.\n` +
      `Net Release: <b>${Number(trade.net_amount ?? trade.amount)} ${escapeHtml(trade.token)}</b>`;
    notifyUserById(trade.buyer_id, doneBanner, 'View Orders');
    notifyUserById(trade.seller_id, doneBanner, 'View Orders');
  } else {
    await query(
      `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1, $2, $3)`,
      [trade.id, req.user.id, `✅ ${isSeller ? 'Seller' : 'Buyer'} tapped "Payment Done". Waiting for counterparty confirmation.`]
    );
    const otherUserId = isSeller ? trade.buyer_id : trade.seller_id;
    notifyUserById(
      otherUserId,
      `✅ <b>${isSeller ? 'Seller' : 'Buyer'} Confirmed Payment Done (Order #${trade.id})</b>\n` +
      `Please verify and tap <b>Payment Done</b> in the Trade Room to complete the trade.`
    );
  }

  res.json({ trade: rows[0] });
}));

// "Payment Not Received" for BOTH parties -> immediately flags dispute & alerts arbiter
api.post('/trades/:id/payment-not-received', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (['released', 'cancelled', 'refunded'].includes(trade.status)) {
    return res.status(409).json({ error: 'trade_already_closed' });
  }

  const isSeller = trade.seller_id === req.user.id;
  const isBuyer = trade.buyer_id === req.user.id;
  if (!isSeller && !isBuyer) return res.status(403).json({ error: 'not_party' });

  const customNote = isText(req.body?.reason, 800) ? ` — ${req.body.reason.trim()}` : '';
  const reason = `Payment Not Received reported by ${isSeller ? 'Seller' : 'Buyer'}${customNote}`;

  const { rows } = await query(
    `UPDATE trades SET status = 'disputed' WHERE id = $1 RETURNING *`,
    [trade.id]
  );
  await query(
    `INSERT INTO disputes (trade_id, opened_by, reason) VALUES ($1, $2, $3)`,
    [trade.id, req.user.id, reason]
  );
  await query(
    `INSERT INTO messages (trade_id, sender_id, body) VALUES ($1, $2, $3)`,
    [trade.id, req.user.id, `🚨 ${isSeller ? 'Seller' : 'Buyer'} tapped "Payment Not Received". Trade frozen & sent to Admin Arbiter.`]
  );
  const otherPartyId = isSeller ? trade.buyer_id : trade.seller_id;
  notifyUserById(
    otherPartyId,
    `🚨 <b>Dispute Opened on Order #${trade.id}</b>\n` +
    `${isSeller ? 'Seller' : 'Buyer'} reported <b>Payment Not Received</b>. The trade is frozen for Arbiter review.`
  );
  notifyAdmins(
    `🚨 <b>New Dispute on Order #${trade.id}</b>\n` +
    `Asset: <b>${Number(trade.amount)} ${escapeHtml(trade.token)}</b>\n` +
    `Reason: ${escapeHtml(reason)}`
  );

  res.json({ trade: rows[0] });
}));

// Keep legacy /pay and /release aliases compatible
api.post('/trades/:id/pay', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (trade.buyer_id !== req.user.id) return res.status(403).json({ error: 'buyer_only' });
  const bothDone = Boolean(trade.seller_payment_done);
  const { rows } = await query(
    `UPDATE trades SET buyer_payment_done = TRUE, status = $1 WHERE id = $2 RETURNING *`,
    [bothDone ? 'released' : 'paid', trade.id]
  );
  res.json({ trade: rows[0] });
}));

api.post('/trades/:id/release', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (trade.seller_id !== req.user.id) return res.status(403).json({ error: 'seller_only' });
  const { rows } = await query(
    `UPDATE trades SET seller_payment_done = TRUE, status = 'released' WHERE id = $1 RETURNING *`,
    [trade.id]
  );
  await query(`UPDATE offers SET status = 'closed' WHERE id = $1`, [trade.offer_id]);
  res.json({ trade: rows[0] });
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
  const recipientId = trade.seller_id === req.user.id ? trade.buyer_id : trade.seller_id;
  const senderLabel = escapeHtml(req.user.username ? `@${req.user.username}` : (req.user.first_name || `UID #${req.user.id}`));
  notifyUserById(
    recipientId,
    `💬 <b>New Message on Order #${trade.id}</b> from ${senderLabel}:\n` +
    `<i>"${escapeHtml(req.body.body.trim().slice(0, 220))}"</i>`
  );
  res.status(201).json({ message: rows[0] });
}));

api.post('/trades/:id/dispute', wrap(async (req, res) => {
  const trade = await loadTrade(req, res);
  if (!trade) return;
  if (trade.seller_id !== req.user.id && trade.buyer_id !== req.user.id) return res.status(403).json({ error: 'not_party' });
  if (!isText(req.body?.reason, 1000)) return res.status(400).json({ error: 'reason_required' });
  if (!['pending_funding', 'funded', 'paid'].includes(trade.status)) return res.status(409).json({ error: 'bad_status' });

  const { rows } = await query(
    `INSERT INTO disputes (trade_id, opened_by, reason) VALUES ($1,$2,$3) RETURNING *`,
    [trade.id, req.user.id, req.body.reason.trim()]
  );
  await query(`UPDATE trades SET status = 'disputed' WHERE id = $1`, [trade.id]);
  res.status(201).json({ dispute: rows[0] });
}));

// ---------- admin / arbiter ----------
api.post('/admin/settings/fee', requireAdmin, wrap(async (req, res) => {
  const pct = Number(req.body?.fee_percent);
  if (!Number.isFinite(pct) || pct < 0 || pct > 20) {
    return res.status(400).json({ error: 'fee_must_be_between_0_and_20' });
  }
  const cleanPct = Number(pct.toFixed(3));
  await query(
    `INSERT INTO platform_settings (id, fee_percent, updated_at)
     VALUES (1, $1, now())
     ON CONFLICT (id) DO UPDATE SET fee_percent = EXCLUDED.fee_percent, updated_at = now()`,
    [cleanPct]
  );
  res.json({ fee_percent: cleanPct });
}));

api.get('/admin/disputes', requireAdmin, wrap(async (_req, res) => {
  const { rows } = await query(
    `SELECT d.*, t.chain, t.token, t.amount, t.onchain_deal_id, t.contract_address
       FROM disputes d JOIN trades t ON t.id = d.trade_id
      WHERE d.status = 'open' ORDER BY d.created_at ASC LIMIT 100`
  );
  const depRows = await query(
    `SELECT dp.*, u.username FROM deposits dp JOIN users u ON u.id = dp.user_id
      WHERE dp.status = 'pending' ORDER BY dp.created_at ASC LIMIT 100`
  );
  const feeStats = await query(
    `SELECT token, COALESCE(SUM(fee_amount), 0) AS total_fees, COUNT(*) AS completed_trades
       FROM trades WHERE status = 'released' GROUP BY token`
  );
  const wdRows = await query(
    `SELECT w.*, u.username FROM withdrawals w JOIN users u ON u.id = w.user_id
      WHERE w.status = 'pending' ORDER BY w.created_at ASC LIMIT 100`
  );
  const currentFee = await getPlatformFeePercent();
  res.json({
    disputes: rows,
    pending_deposits: depRows.rows,
    pending_withdrawals: wdRows.rows,
    fee_percent: currentFee,
    fee_revenue: feeStats.rows,
  });
}));

api.post('/admin/withdrawals/:id/approve', requireAdmin, wrap(async (req, res) => {
  const txHash = isText(req.body?.tx_hash, 140) ? req.body.tx_hash.trim() : null;
  const { rows } = await query(
    `UPDATE withdrawals SET status = 'paid', tx_hash = $1 WHERE id = $2 AND status = 'pending' RETURNING *`,
    [txHash, req.params.id]
  );
  if (!rows[0]) return res.status(409).json({ error: 'withdrawal_unavailable' });
  notifyUserById(
    rows[0].user_id,
    `✅ <b>Withdrawal Paid (#${rows[0].id})</b>\n` +
    `Sent <b>${Number(rows[0].amount)} ${escapeHtml(rows[0].coin)}</b> (${escapeHtml(rows[0].network)}) to <code>${escapeHtml(rows[0].to_address)}</code>` +
    (txHash ? `\nTXID: <code>${escapeHtml(txHash)}</code>` : ''),
    'Open Wallet'
  );
  res.json({ ok: true, withdrawal: rows[0] });
}));

api.post('/admin/withdrawals/:id/reject', requireAdmin, wrap(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE`, [req.params.id]);
    const wd = rows[0];
    if (!wd || wd.status !== 'pending') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'withdrawal_unavailable' }); }
    const col = wd.coin === 'USDT' ? 'usdt_balance' : wd.coin === 'SOL' ? 'sol_balance' : 'btc_balance';
    await client.query(`UPDATE withdrawals SET status = 'rejected' WHERE id = $1`, [wd.id]);
    await client.query(
      `UPDATE wallets SET ${col} = ${col} + $1, updated_at = now() WHERE user_id = $2`,
      [wd.amount, wd.user_id]
    );
    await client.query('COMMIT');
    notifyUserById(
      wd.user_id,
      `⚠️ <b>Withdrawal Rejected &amp; Refunded (#${wd.id})</b>\n` +
      `<b>${Number(wd.amount)} ${escapeHtml(wd.coin)}</b> has been refunded back to your EscrowX wallet.`,
      'Open Wallet'
    );
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

api.post('/admin/deposits/:id/approve', requireAdmin, wrap(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM deposits WHERE id = $1 FOR UPDATE`, [req.params.id]);
    const dep = rows[0];
    if (!dep || dep.status !== 'pending') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'deposit_unavailable' }); }

    const col = dep.coin === 'USDT' ? 'usdt_balance' : dep.coin === 'SOL' ? 'sol_balance' : 'btc_balance';
    await client.query(`UPDATE deposits SET status = 'credited' WHERE id = $1`, [dep.id]);
    await client.query(
      `UPDATE wallets SET ${col} = ${col} + $1, updated_at = now() WHERE user_id = $2`,
      [dep.amount, dep.user_id]
    );
    await client.query('COMMIT');
    notifyUserById(
      dep.user_id,
      `💰 <b>Deposit Credited (#${dep.id})</b>\n` +
      `<b>+${Number(dep.amount)} ${escapeHtml(dep.coin)}</b> (${escapeHtml(dep.network)}) has been added to your EscrowX balance!`,
      'Open Wallet'
    );
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

api.post('/admin/disputes/:id/ban/:userId', requireAdmin, wrap(async (req, res) => {
  await query(`UPDATE users SET is_banned = TRUE WHERE id = $1`, [req.params.userId]);
  res.json({ ok: true });
}));

app.use('/api', api);

app.use((err, _req, res, _next) => {
  console.error('API Error:', err);
  res.status(500).json({ error: err.message || 'server_error' });
});

runMigrations()
  .then(() => {
    app.listen(PORT, () => console.log(`EscrowX API listening on :${PORT}`));
  })
  .catch((e) => {
    console.error('Migration error on startup:', e);
    app.listen(PORT, () => console.log(`EscrowX API listening on :${PORT}`));
  });
