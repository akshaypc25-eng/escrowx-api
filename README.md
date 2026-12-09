# Telegram Escrow Mini App - Build Plan

## Architecture
- **Telegram Bot** (grammY): entry point, notifications, opens the Mini App via a WebApp button.
- **Mini App** (React + Vite + `@telegram-apps/sdk`): create/browse offers, trade room, chat, evidence upload, wallet connect.
- **API** (Node + Express/Fastify + PostgreSQL + Redis): validates Telegram `initData` (HMAC) on every request, offers, trades, disputes, chat, notifications.
- **Escrow contract** (`Escrow.sol`, EVM, e.g. USDT on Polygon/BSC/Base): holds funds; seller locks, buyer marks paid, seller releases, arbiter resolves disputes.
- **Indexer worker**: listens to contract events, syncs trade status into the DB.
- **Admin panel**: arbiters review disputes, evidence, user bans.

## Multi-chain (ERC20 + TRC20)
- TRON runs Solidity on the TVM, so the same `Escrow.sol` deploys to both: EVM chains (Hardhat/Foundry) and TRON (TronBox, Nile testnet first).
- Deploy one contract instance per chain; the DB stores `chain` + `contract_address` on every trade.
- TRON addresses are base58 (`T...`); convert with TronWeb. Never mix formats in the DB - store hex and display per chain.
- TRC20 USDT does not return a bool on `transfer`; `SafeERC20` already handles this.
- TRON fees are paid in energy/TRX: have users stake or keep TRX, or sponsor energy from a fee wallet.
- Indexer: use ethers.js for EVM events and TronWeb / TronGrid for TRON events.

## Trade flow
1. Seller posts offer (asset, rate, payment method: bank/UPI, gift card type, or crypto).
2. Buyer accepts -> seller locks tokens with `createDeal`.
3. Buyer pays off-chain (or sends crypto/gift card code) and taps "I paid" -> `markPaid`.
4. Seller verifies and taps "Release" -> `release`. Otherwise either side taps "Dispute".
5. Arbiter reviews evidence and calls `resolve`.

## Crypto <-> Crypto
Use a second escrow leg (buyer locks too) or a swap-style contract; v1 can reuse this flow with the buyer's asset sent on-chain and verified by the indexer.

## Gift cards (highest risk)
- Card codes are easily redeemed or cloned after sharing. Require: card photo + receipt, seller-side verification window, trade limits for new users, reputation tiers, and arbiter review.
- Never store raw codes in plain text; encrypt at rest and delete after trade closes.

## Telegram security basics
- Verify `initData` signature server-side using the bot token; reject if `auth_date` is stale.
- Never trust `user.id` sent by the client without that verification.
- Rate-limit, log all actions, use 2FA/multisig for the admin and fee wallets.

## Must-do before launch
- Smart contract audit and testnet run (Foundry/Hardhat tests).
- Legal review: escrow/money transmission, KYC/AML, sanctions screening, and rules on gift card trading in your target countries.
- Dispute policy and terms of service, shown in the app.

## Build order
1. Contract + tests (Foundry) on testnet
2. API + DB schema + Telegram auth
3. Bot + Mini App screens (offers, trade room)
4. Indexer + notifications
5. Disputes + admin panel
6. Audit, limits, soft launch
