import { action, BotRuntime, keyboard, mediaGroup, sequence } from 'lazygram';

// The CLI loads this module, calls register(), and owns runtime startup.
export function register(bot, telegram) {
  bot.route('/start', 'Welcome');
  bot.route('/help', 'Use /start to begin.', 'HTML', 'mute');
  bot.route('/send', 'Choose', ['Yes:yes', 'No:no'], 'HTML');
  bot.route('/location', 16.8409, 96.1735); // latitude, then longitude
  bot.route('/photo', 'Photo caption', './assets/photo.jpg'); // caption first; path is under configured fileRoot
  bot.route('/document', 'Manual caption', './assets/manual.pdf');
  bot.route('/poll', 'Tea?', ['Green', 'Black']);
  bot.route('/album', [
    'photo:https://example.com/a.jpg',
    'video:BAACAg...',
  ]);
  bot.route('/reply', 'Reply to the triggering message');
  bot.route('/forward');
  bot.route('/copy');
  bot.route('/edit', 'Updated text', 'inline-message-id');

  bot.route('text', ctx => ctx.reply(`You wrote: ${ctx.text}`));
  bot.route('ping', 'pong');
  bot.route('callback_query', 'Received', 'alert');
  bot.route('inline_query', []);
  bot.route('poll_answer:poll-1', ctx => console.log('Poll answer:', ctx.value.option_ids));

  bot.onEvent('shipping_query', async ctx => telegram.answerShippingQuery({
    shipping_query_id: ctx.value.id,
    ok: false,
    error_message: 'Shipping is unavailable.',
  }));

  bot.command('menu', async ctx => {
    await ctx.send('Choose an option', { reply_markup: keyboard(['Yes:yes', 'No:no']) });
    await ctx.sendPoll('Tea?', ['Green', 'Black']);
  });

  bot.command('media', async ctx => {
    // The context helper retains its established media-first signature;
    // shortest routes above use canonical caption-first ordering.
    await ctx.sendPhoto('https://example.com/photo.jpg', 'A photo');
    await ctx.sendDocument('BAACAg...', 'Existing Telegram file');
    await ctx.sendLocation(16.8409, 96.1735);
  });

  bot.command('quiet-pin', ctx => ctx.send('Pinned quietly', {
    parse_mode: 'HTML', disable_notification: true, pin: true,
  }));

  bot.command('ordered', async ctx => sequence(ctx.api,
    action('sendMessage', { chat_id: ctx.chat.id, text: 'One' }),
    action('sendLocation', { chat_id: ctx.chat.id, latitude: 16.84, longitude: 96.17 }),
    action('sendMediaGroup', { chat_id: ctx.chat.id, media: mediaGroup([
      { type: 'photo', media: 'https://example.com/a.jpg' },
      { type: 'video', media: 'BAACAg...' },
    ]) }),
  ));
}

export function createBot(options) { return new BotRuntime(options); }
