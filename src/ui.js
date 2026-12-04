export function versionedReplyMarkup(markup, revision) {
  const source = markup && typeof markup === 'object' ? markup : {};
  const rows = Array.isArray(source.inline_keyboard) ? source.inline_keyboard : [];
  return { ...source, inline_keyboard: rows.map(row => (Array.isArray(row) ? row : []).map(button => {
    if (!button || typeof button.callback_data !== 'string') return button;
    const callback_data = 'u:' + revision + ':' + button.callback_data;
    if (new TextEncoder().encode(callback_data).length > 64) throw new RangeError('Telegram callback_data exceeds 64 bytes.');
    return { ...button, callback_data };
  })) };
}
export function parseVersionedCallback(value) {
  const match = String(value || '').match(/^u:(\\d+):([\\s\\S]+)$/);
  if (!match) return null;
  const revision = Number(match[1]);
  return Number.isSafeInteger(revision) ? { revision, data: match[2] } : null;
}
export function isCurrentUiCallback({ callbackData, messageId, chatId, user }) {
  const parsed = parseVersionedCallback(callbackData);
  return Boolean(parsed && user && parsed.revision === Number(user.ui_revision || 0)
    && String(messageId || '') === String(user.ui_message_id || '')
    && String(chatId || '') === String(user.ui_chat_id || ''));
}
