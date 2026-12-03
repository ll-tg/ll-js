export function register(bot) {
  bot.route('/start', 'Hello from Lazygram.');
  bot.route('/help', 'Send text to receive an echo.');
  bot.route('text', ctx => ctx.reply(`Echo: ${ctx.text}`));
}
