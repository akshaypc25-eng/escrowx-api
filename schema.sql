-- Run once in your Neon/Supabase SQL editor.
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  telegram_id BIGINT UNIQUE NOT NULL,
  username TEXT,
  first_name TEXT,
  is_banned BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS offers (
  id BIGSERIAL PRIMARY KEY,
  seller_id BIGINT NOT NULL REFERENCES users(id),
  chain TEXT NOT NULL CHECK (chain IN ('evm', 'tron')),
  token TEXT NOT NULL,                       -- e.g. USDT
  amount NUMERIC(38, 6) NOT NULL CHECK (amount > 0),
  payment_type TEXT NOT NULL CHECK (payment_type IN ('fiat', 'giftcard', 'crypto')),
  payment_method TEXT NOT NULL,              -- e.g. UPI, Amazon gift card, BTC
  price NUMERIC(38, 6) NOT NULL CHECK (price > 0),
  price_currency TEXT NOT NULL,              -- e.g. INR, USD
  terms TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_trade', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trades (
  id BIGSERIAL PRIMARY KEY,
  offer_id BIGINT NOT NULL REFERENCES offers(id),
  seller_id BIGINT NOT NULL REFERENCES users(id),
  buyer_id BIGINT NOT NULL REFERENCES users(id),
  chain TEXT NOT NULL,
  contract_address TEXT,
  onchain_deal_id BIGINT,
  token TEXT NOT NULL,
  amount NUMERIC(38, 6) NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_funding'
    CHECK (status IN ('pending_funding','funded','paid','released','refunded','disputed','resolved','cancelled')),
  pay_deadline TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS disputes (
  id BIGSERIAL PRIMARY KEY,
  trade_id BIGINT NOT NULL REFERENCES trades(id),
  opened_by BIGINT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY,
  trade_id BIGINT NOT NULL REFERENCES trades(id),
  sender_id BIGINT NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_offers_open ON offers(status, chain, payment_type);
CREATE INDEX IF NOT EXISTS idx_trades_users ON trades(seller_id, buyer_id);
CREATE INDEX IF NOT EXISTS idx_messages_trade ON messages(trade_id, created_at);
