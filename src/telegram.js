const API_BASE = 'https://api.telegram.org';

export async function telegramCall(token, method, payload = {}) {
  let response;
  try {
    response = await fetch(`${API_BASE}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error('Telegram API не ответил за 12 секунд. Попробуй повторить действие.');
    }
    throw error;
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Telegram вернул некорректный ответ (${response.status}).`);
  }

  if (!response.ok || !data.ok) {
    const description = String(data?.description || `HTTP ${response.status}`).slice(0, 300);
    throw new Error(`Telegram API: ${description}`);
  }
  return data.result;
}


function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

export function markdownToTelegramHtml(markdown) {
  let text = String(markdown ?? '');
  const protectedParts = [];
  const protect = html => {
    const token = '\u0000TG_PART_' + protectedParts.length + '\u0000';
    protectedParts.push([token, html]);
    return token;
  };

  // Protect code blocks and inline code before escaping and applying emphasis.
  text = text.replace(/\x60{3}(?:[a-zA-Z0-9_+-]+)?[ \t]*\n([\s\S]*?)(?:\n\x60{3}|\x60{3}|$)/g,
    (_match, code) => protect('<pre>' + escapeHtml(code) + '</pre>'));
  text = text.replace(/\x60([^\x60\n]+)\x60/g,
    (_match, code) => protect('<code>' + escapeHtml(code) + '</code>'));

  // Telegram HTML has no table element. Convert Markdown tables into
  // compact, mobile-friendly labeled rows before applying inline formatting.
  text = text.replace(/(?:^|\\n)([ \\t]*\\|[^\\n]*\\|[ \\t]*\\n)([ \\t]*\\|[ \\t]*:?-{3,}:?[ \\t]*(?:\\|[ \\t]*:?-{3,}:?[ \\t]*)+\\|?[ \\t]*\\n)((?:[ \\t]*\\|[^\\n]*\\|?[ \\t]*(?:\\n|$))+)/g,
    (match, headerLine, _separatorLine, bodyLines) => {
      const cells = line => line.trim().replace(/^\\|/, '').replace(/\\|$/, '').split('|').map(cell => cell.trim());
      const headers = cells(headerLine);
      const rows = bodyLines.trimEnd().split('\\n').filter(line => line.includes('|')).map(cells);
      if (headers.length < 2 || !rows.length) return match;
      const rendered = rows.map(row => {
        const label = row[0] || 'Строка';
        const details = headers.slice(1).map((header, index) => {
          const value = row[index + 1] || '—';
          return '• **' + header + ':** ' + value;
        }).join('\\n');
        return '**' + label + '**' + (details ? '\\n' + details : '');
      });
      return '\\n' + rendered.join('\\n\\n') + '\\n';
    });

  // Only allow ordinary web and mail links in Markdown link syntax.
  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
    if (!/^(https?:\/\/|mailto:|tel:)/i.test(href)) return match;
    return protect('<a href="' + escapeAttribute(href) + '">' + escapeHtml(label) + '</a>');
  });

  text = escapeHtml(text);
  text = text.replace(/^#{1,6}[ \t]+(.+)$/gm, '<b>$1</b>');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  text = text.replace(/__([^_\n]+)__/g, '<b>$1</b>');
  text = text.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  text = text.replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, '$1<i>$2</i>');
  text = text.replace(/(^|[\s([{])_([^_\n]+)_(?=$|[\s)\]},.!?;:])/gm, '$1<i>$2</i>');
  text = text.replace(/^(?:---+|___+|\*\*\*+)$/gm, '━━━━━━━━━━━━━━━━');
  text = text.replace(/^\s*[-+*][ \t]+\[ \][ \t]*/gm, '☐ ');
  text = text.replace(/^\s*[-+*][ \t]+\[[xX]\][ \t]*/gm, '☑ ');
  text = text.replace(/^\s*[-+*][ \t]+/gm, '• ');
  text = text.replace(/^&gt;[ \t]?/gm, '› ');

  for (const [token, html] of protectedParts) {
    text = text.split(token).join(html);
  }
  return text;
}

function splitTelegramHtml(html, limit = 3900) {
  const tokens = String(html ?? '').match(/<[^>]+>|&(?:amp|lt|gt|quot|#39|#\d+|#x[0-9a-f]+);|[^<&]+|[<&]/gi) || [];
  const chunks = [];
  let chunk = '';
  let visibleLength = 0;
  const stack = [];
  const reopen = () => stack.map(tag => tag.open).join('');
  const close = () => stack.slice().reverse().map(tag => tag.close).join('');
  const flush = () => {
    if (!chunk) return;
    chunks.push(chunk + close());
    chunk = reopen();
    visibleLength = 0;
  };
  for (const token of tokens) {
    if (token.startsWith('</')) {
      const name = token.slice(2, -1).toLowerCase();
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === name) { stack.length = i; break; }
      }
      chunk += token;
    } else if (token.startsWith('<')) {
      const match = token.match(/^<([a-z]+)(?:\s[^>]*)?>$/i);
      chunk += token;
      if (match && !token.endsWith('/>')) {
        const name = match[1].toLowerCase();
        stack.push({ name, open: token, close: '</' + name + '>' });
      }
    } else {
      const units = token.startsWith('&') && token.endsWith(';') ? [token] : Array.from(token);
      for (const unit of units) {
        if (visibleLength >= limit) flush();
        chunk += unit;
        visibleLength += unit.startsWith('&') && unit.endsWith(';') ? 1 : unit.length;
      }
    }
  }
  if (chunk) chunks.push(chunk + close());
  return chunks.length ? chunks : [''];
}

export async function sendText(token, chatId, text, extra = {}) {
  const chunks = splitTelegramHtml(markdownToTelegramHtml(text));
  let result;
  for (let i = 0; i < chunks.length; i += 1) {
    result = await telegramCall(token, 'sendMessage', {
      chat_id: chatId,
      text: chunks[i],
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(i === chunks.length - 1 ? extra : {}),
    });
  }
  return result;
}

export async function editText(token, chatId, messageId, text, extra = {}) {
  return telegramCall(token, 'editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text: markdownToTelegramHtml(text),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...extra,
  });
}

export async function sendTyping(token, chatId) {
  return telegramCall(token, 'sendChatAction', { chat_id: chatId, action: 'typing' });
}

export async function deleteMessage(token, chatId, messageId) {
  return telegramCall(token, 'deleteMessage', { chat_id: chatId, message_id: messageId });
}

export async function answerCallback(token, callbackQueryId, text) {
  return telegramCall(token, 'answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    ...(text ? { text: String(text).slice(0, 180) } : {}),
  });
}

export async function downloadTelegramFile(token, fileId, maxBytes) {
  const file = await telegramCall(token, 'getFile', { file_id: fileId });
  if (!file?.file_path) throw new Error('Telegram не вернул путь к файлу.');
  if (Number(file.file_size || 0) > maxBytes) {
    throw new Error(`Файл превышает лимит ${Math.floor(maxBytes / 1024 / 1024)} МБ.`);
  }

  let response;
  try {
    response = await fetch(`${API_BASE}/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(20000) });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error('Telegram не успел передать файл за 20 секунд. Попробуй отправить его ещё раз.');
    }
    throw error;
  }
  if (!response.ok) throw new Error(`Не удалось скачать файл из Telegram (${response.status}).`);
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error(`Файл превышает лимит ${Math.floor(maxBytes / 1024 / 1024)} МБ.`);
  }
  return { bytes: new Uint8Array(buffer), file };
}


export async function editReplyMarkup(token, chatId, messageId, replyMarkup = { inline_keyboard: [] }) {
  return telegramCall(token, 'editMessageReplyMarkup', {
    chat_id: chatId, message_id: messageId, reply_markup: replyMarkup
  });
}

export async function replaceUiMessage(token, chatId, previousMessageId, text, extra = {}) {
  const previousId = previousMessageId ? Number(previousMessageId) : null;
  if (previousId) {
    try {
      const edited = await editText(token, chatId, previousId, text, extra);
      return { message: edited, messageId: edited?.message_id || previousId, replaced: false };
    } catch (error) {
      const detail = String(error?.message || error);
      if (/message is not modified/i.test(detail)) return {
        message: { message_id: previousId }, messageId: previousId, replaced: false, unchanged: true
      };
      if (!/message to edit not found|message can(?:not|'t) be edited|message identifier is not specified/i.test(detail)) throw error;
    }
  }
  const sent = await sendText(token, chatId, text, extra);
  if (previousId) {
    try { await deleteMessage(token, chatId, previousId); }
    catch { await editReplyMarkup(token, chatId, previousId, { inline_keyboard: [] }).catch(() => {}); }
  }
  return { message: sent, messageId: sent?.message_id || null, replaced: true };
}
