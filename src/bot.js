import 'dotenv/config';
import { Bot, InlineKeyboard } from 'grammy';

const { BOT_TOKEN, WEBAPP_URL } = process.env;
if (!BOT_TOKEN) throw new Error('BOT_TOKEN missing in .env');
if (!WEBAPP_URL) throw new Error('WEBAPP_URL missing in .env');

const bot = new Bot(BOT_TOKEN);

const openApp = () => new InlineKeyboard().webApp('Open EscrowX', WEBAPP_URL);

bot.command('start', (ctx) =>
  ctx.reply(
    'Welcome to EscrowX - secure P2P escrow for crypto, fiat and gift cards.\n\n' +
      'Funds are locked in a smart contract until both sides are happy. Tap below to start.',
    { reply_markup: openApp() }
  )
);

bot.command('help', (ctx) =>
  ctx.reply(
    'How it works:\n1. Seller posts an offer\n2. Buyer accepts, seller locks funds in escrow\n' +
      '3. Buyer pays and taps "I paid"\n4. Seller confirms and funds are released\n\n' +
      'Problem? Open the trade and tap Dispute. Never trade outside the app.',
    { reply_markup: openApp() }
  )
);

bot.catch((err) => console.error('Bot error:', err.error));
bot.start({ onStart: (me) => console.log(`Bot @${me.username} running`) });
