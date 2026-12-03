export function register(runtime, telegram) {
  runtime.on('ready', () => console.log('bot ready'));
  runtime.onUpdate(async update => {
    const message = update.message;
    if (!message?.chat?.id) return;
    const text = message.text || '';
    const reply = text === '/start'
      ? 'Hello from Lazygram.'
      : text === '/help'
        ? 'Send text to receive an echo.'
        : `Echo: ${text}`;
    await telegram.call('sendMessage', { chat_id: message.chat.id, text: reply });
  });
}

export async function start(overrides = {}) {
  const config = lazygram.loadConfig(overrides);
  if (!config.token) throw new Error('Set TELEGRAM_BOT_TOKEN or telegram token configuration');
  const schema = await lazygram.fetchSchema();
  const telegram = new lazygram.TelegramClient(config.token, { schema });
  const runtime = new lazygram.BotRuntime({ ...config, telegram });
  register(runtime, telegram);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => runtime.stop().then(() => process.exit(0)));
  }
  await runtime.start();
  console.log(`ll-js listening on http://${config.host}:${config.port}`);
  return runtime;
}
