import { answerCallback, deleteMessage, downloadTelegramFile, editText, sendText, sendTyping } from './telegram.js';
import { createCompletion, getModels } from './regcloud.js';
import { extractDocumentText, FILE_LIMIT_BYTES } from './files.js';
import { estimateCostRub, formatModelPrice, formatRub } from './pricing.js';
import { executeGithubRequest, formatRepositoryList, getGithubConnectionStatus, GITHUB_AGENT_INSTRUCTIONS, isRepositoryListRequest, listAuthenticatedUserRepositories, parseGithubToolCall } from './github.js';

const MENU = { inline_keyboard: [
  [{ text: '🆕 Новый диалог', callback_data: 'new' }, { text: '🗂 Мои диалоги', callback_data: 'history:0' }],
  [{ text: '🤖 Модель', callback_data: 'models:0' }, { text: '📊 Статистика', callback_data: 'usage' }],
  [{ text: '📎 Файлы', callback_data: 'filehelp' }, { text: '⚙️ Настройки', callback_data: 'settings' }]
] };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const userId = id => String(id);
const allowed = (env, id) => String(env.ALLOWED_USER_IDS || '').split(',').map(x => x.trim()).filter(Boolean).includes(userId(id));
function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a || '')), y = new TextEncoder().encode(String(b || ''));
  if (x.length !== y.length) return false;
  let diff = 0; for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
async function getUser(env, id) {
  return env.DB.prepare('INSERT INTO users (telegram_user_id) VALUES (?) ON CONFLICT(telegram_user_id) DO UPDATE SET telegram_user_id = excluded.telegram_user_id RETURNING *')
    .bind(userId(id)).first();
}
async function createChat(env, user) {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO conversations (id, telegram_user_id, title, model_id) VALUES (?, ?, ?, ?)')
    .bind(id, user.telegram_user_id, 'Новый диалог', user.selected_model || null).run();
  await env.DB.prepare('UPDATE users SET active_conversation_id = ? WHERE telegram_user_id = ?')
    .bind(id, user.telegram_user_id).run();
}
async function activeChat(env, user) {
  if (user.active_conversation_id) {
    const chat = await env.DB.prepare('SELECT * FROM conversations WHERE id = ? AND telegram_user_id = ?')
      .bind(user.active_conversation_id, user.telegram_user_id).first();
    if (chat) return chat;
  }
  await createChat(env, user);
  return env.DB.prepare('SELECT * FROM conversations WHERE id = (SELECT active_conversation_id FROM users WHERE telegram_user_id = ?)')
    .bind(user.telegram_user_id).first();
}
async function sendMenu(env, chat, user) {
  await sendText(env.TELEGRAM_BOT_TOKEN, chat,
    'Привет! Я REG.AI — бот для работы с моделями REG.RU AI.\n\nТекущая модель: ' + (user.selected_model || 'не выбрана') +
    '\n\nНапиши сообщение, чтобы начать диалог. Настройки — в меню ниже.', { reply_markup: MENU });
}
async function showModels(env, chat, page = 0, previousMessageId = null) {
  const models = await getModels(env.REGCLOUD_API_KEY), size = 8;
  const pages = Math.max(1, Math.ceil(models.length / size)), p = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  const start = p * size;
  const rows = models.slice(start, start + size).map((m, i) => [{ text: (String(m.name || m.id) + ' · ' + (formatModelPrice(m).replace(' за 1 млн токенов', ''))).slice(0, 60), callback_data: 'model:' + (start + i) }]);
  const nav = [];
  if (p > 0) nav.push({ text: '⬅️', callback_data: 'models:' + (p - 1) });
  if (p < pages - 1) nav.push({ text: '➡️', callback_data: 'models:' + (p + 1) });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '↩️ Меню', callback_data: 'menu' }]);
  const pageText = 'Доступные модели REG.RU · страница ' + (p + 1) + '/' + pages;
  const pageOptions = { reply_markup: { inline_keyboard: rows } };
  if (previousMessageId) {
    try {
      await editText(env.TELEGRAM_BOT_TOKEN, chat, previousMessageId, pageText, pageOptions);
      return;
    } catch (error) {
      const detail = String(error?.message || error);
      if (/message is not modified/i.test(detail)) return;
      console.warn('Could not edit previous model page; replacing it:', detail);
    }
    const sent = await sendText(env.TELEGRAM_BOT_TOKEN, chat, pageText, pageOptions);
    await deleteMessage(env.TELEGRAM_BOT_TOKEN, chat, previousMessageId).catch(error =>
      console.warn('Could not delete previous model page:', error?.message || error)
    );
    return sent;
  }
  return sendText(env.TELEGRAM_BOT_TOKEN, chat, pageText, pageOptions);
}
async function showUsage(env, chat, user) {
  const input = Number(user.prompt_tokens || 0), output = Number(user.completion_tokens || 0);
  const text = '💳 Статистика бота\n\nЗапросов: ' + Number(user.request_count || 0) +
    '\nВходящие токены: ' + input + '\nИсходящие токены: ' + output + '\nВсего токенов: ' + (input + output) +
    '\nПримерные расходы: ' + formatRub(user.estimated_cost_rub || 0) + '\n\nРасходы рассчитаны по тарифам из каталога REG.RU и фактическим токенам ответов. Это оценка, а не данные биллинга или денежный остаток.';
  await sendText(env.TELEGRAM_BOT_TOKEN, chat, text, { reply_markup: { inline_keyboard: [
    [{ text: 'Открыть REG.RU AI Models', url: 'https://cloud.reg.ru/panel/ai-models' }],
    [{ text: '↩️ Меню', callback_data: 'menu' }]
  ] } });
}
async function showHistory(env, chat, user, page = 0) {
  const size = 7, currentPage = Math.max(0, Number(page) || 0), offset = currentPage * size;
  const result = await env.DB.prepare('SELECT id, title FROM conversations WHERE telegram_user_id = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?')
    .bind(user.telegram_user_id, size + 1, offset).all();
  const conversations = (result.results || []).slice(0, size);
  const rows = conversations.map(c => [
    { text: (c.id === user.active_conversation_id ? '🟢 ' : '💬 ') + String(c.title || 'Диалог').slice(0, 38), callback_data: 'open:' + c.id },
    { text: '🗑', callback_data: 'delete:' + c.id }
  ]);
  const nav = [];
  if (currentPage > 0) nav.push({ text: '⬅️ Назад', callback_data: 'history:' + (currentPage - 1) });
  if ((result.results || []).length > size) nav.push({ text: 'Дальше ➡️', callback_data: 'history:' + (currentPage + 1) });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '🆕 Новый диалог', callback_data: 'new' }, { text: '↩️ Меню', callback_data: 'menu' }]);
  const heading = conversations.length
    ? '🗂 Твои диалоги\nНажми на название, чтобы открыть. 🗑 — удалить.'
    : '🗂 Сохранённых диалогов пока нет.';
  await sendText(env.TELEGRAM_BOT_TOKEN, chat, heading, { reply_markup: { inline_keyboard: rows } });
}
async function confirmDeleteConversation(env, chat, user, conversationId) {
  const conversation = await env.DB.prepare('SELECT id, title FROM conversations WHERE id = ? AND telegram_user_id = ?')
    .bind(conversationId, user.telegram_user_id).first();
  if (!conversation) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Этот диалог уже не найден.', { reply_markup: MENU });
  await sendText(env.TELEGRAM_BOT_TOKEN, chat,
    'Удалить диалог «' + String(conversation.title || 'Диалог').slice(0, 120) + '»?\nПереписка будет удалена без возможности восстановления.',
    { reply_markup: { inline_keyboard: [
      [{ text: '🗑 Да, удалить', callback_data: 'deleteconfirm:' + conversation.id }],
      [{ text: '↩️ Отмена', callback_data: 'history:0' }]
    ] } });
}
async function deleteConversation(env, chat, user, conversationId) {
  const existing = await env.DB.prepare('SELECT id FROM conversations WHERE id = ? AND telegram_user_id = ?')
    .bind(conversationId, user.telegram_user_id).first();
  if (!existing) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Диалог уже удалён или не найден.', { reply_markup: MENU });
  const replacement = await env.DB.prepare('SELECT id FROM conversations WHERE telegram_user_id = ? AND id != ? ORDER BY updated_at DESC LIMIT 1')
    .bind(user.telegram_user_id, conversationId).first();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM conversations WHERE id = ? AND telegram_user_id = ?').bind(conversationId, user.telegram_user_id),
    env.DB.prepare('UPDATE users SET active_conversation_id = ? WHERE telegram_user_id = ? AND active_conversation_id = ?')
      .bind(replacement?.id || null, user.telegram_user_id, conversationId)
  ]);
  await sendText(env.TELEGRAM_BOT_TOKEN, chat, '🗑 Диалог удалён.', { reply_markup: MENU });
  const refreshed = {
    ...user,
    active_conversation_id: user.active_conversation_id === conversationId
      ? (replacement?.id || null)
      : user.active_conversation_id
  };
  return showHistory(env, chat, refreshed, 0);
}
async function showSettings(env, chat, user) {
  await sendText(env.TELEGRAM_BOT_TOKEN, chat,
    '⚙️ Настройки\n\nСистемная инструкция: ' + (user.system_prompt ? 'задана' : 'не задана') +
    '\nИзменить её можно командой /prompt текст.',
    { reply_markup: { inline_keyboard: [
      [{ text: '🐙 Проверить GitHub', callback_data: 'githubstatus' }],
      [{ text: '📝 Посмотреть инструкцию', callback_data: 'promptshow' }],
      [{ text: '♻️ Сбросить инструкцию', callback_data: 'promptresetask' }],
      [{ text: '↩️ Главное меню', callback_data: 'menu' }]
    ] } });
}
async function withProgressHeartbeat(operation, onProgress, label, intervalMs = 12000) {
  const startedAt = Date.now();
  const pending = Promise.resolve().then(operation).then(
    value => ({ ok: true, value }),
    error => ({ ok: false, error })
  );

  while (true) {
    let timer;
    const tick = new Promise(resolve => {
      timer = setTimeout(() => resolve({ type: 'tick' }), intervalMs);
    });
    const outcome = await Promise.race([
      pending.then(result => ({ type: 'done', result })),
      tick
    ]);
    clearTimeout(timer);

    if (outcome.type === 'done') {
      if (!outcome.result.ok) throw outcome.result.error;
      return outcome.result.value;
    }

    const elapsed = Math.floor((Date.now() - startedAt) / 1000);
    await onProgress('⏳ ' + label + ' — прошло ' + elapsed + ' сек.');
  }
}

async function completeWithAgent(env, model, messages, onProgress = async () => {}) {
  let promptTokens = 0, completionTokens = 0;
  const maxToolCalls = 16;
  const deadline = Date.now() + 360000;

  const complete = async (maxTokens, label) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('Агент превысил лимит выполнения в 6 минут. Раздели задачу на несколько более коротких шагов.');
    }
    return withProgressHeartbeat(
      () => createCompletion(env.REGCLOUD_API_KEY, {
        model, messages, maxTokens, timeoutMs: Math.min(60000, remaining)
      }),
      onProgress,
      label
    );
  };

  for (let step = 0; step <= maxToolCalls; step += 1) {
    await onProgress(step === 0 ? '🧠 Модель анализирует запрос...' : '🧠 Анализирую результаты и продолжаю работу...');
    const result = await complete(1800, 'Модель REG.RU формирует следующий шаг');
    promptTokens += result.usage.promptTokens;
    completionTokens += result.usage.completionTokens;
    const call = parseGithubToolCall(result.answer);
    if (!call) return { answer: result.answer, usage: { promptTokens, completionTokens } };

    if (step === maxToolCalls) {
      messages.push({ role: 'assistant', content: result.answer });
      messages.push({ role: 'user', content: 'Достигнут лимит из 16 последовательных вызовов GitHub API. Подведи итог по уже полученным результатам, не начинай новые операции.' });
      const final = await complete(1500, 'Модель подводит итог');
      promptTokens += final.usage.promptTokens;
      completionTokens += final.usage.completionTokens;
      return { answer: final.answer, usage: { promptTokens, completionTokens } };
    }

    messages.push({ role: 'assistant', content: result.answer });
    const toolMethod = String(call.method || 'GET').toUpperCase();
    const toolPath = String(call.path || '').slice(0, 140);
    await onProgress('🐙 GitHub: ' + toolMethod + ' ' + toolPath);

    let toolResult;
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Превышен общий лимит выполнения агента в 6 минут.');
      toolResult = await withProgressHeartbeat(
        () => executeGithubRequest(env.GITHUB_TOKEN, call),
        onProgress,
        'GitHub API выполняет запрос'
      );
    } catch (error) {
      toolResult = JSON.stringify({ error: String(error?.message || error) });
    }

    messages.push({ role: 'user', content: '[Результат выполнения GitHub API-запроса. Проанализируй результат и продолжай задачу, если нужны следующие действия.]\n' + toolResult });
    await onProgress('🧠 Получил результат GitHub. Проверяю данные...');
  }
  throw new Error('Не удалось завершить агентный цикл.');
}

async function handleCallback(env, cb) {
  const chat = cb.message && cb.message.chat && cb.message.chat.id, id = cb.from && cb.from.id;
  await answerCallback(env.TELEGRAM_BOT_TOKEN, cb.id, allowed(env, id) ? '' : 'Нет доступа');
  if (!chat || !allowed(env, id)) return;
  const user = await getUser(env, id), data = String(cb.data || '');
  if (data === 'menu') return sendMenu(env, chat, user);
  if (data === 'settings') return showSettings(env, chat, user);
  if (data === 'githubstatus') {
    try {
      const status = await getGithubConnectionStatus(env.GITHUB_TOKEN);
      const scopes = status.scopes ? status.scopes.split(',').map(x => x.trim()).join(', ') : 'список OAuth scopes не применяется или не передан';
      const limit = status.rateLimitRemaining ? '\nОстаток API-лимита: ' + status.rateLimitRemaining : '';
      return sendText(env.TELEGRAM_BOT_TOKEN, chat, '🐙 GitHub подключён\nАккаунт: @' + status.login + '\nТип токена: ' + status.tokenType + '\nРазрешения: ' + scopes + limit, { reply_markup: MENU });
    } catch (error) {
      return sendText(env.TELEGRAM_BOT_TOKEN, chat, '🐙 Не удалось подключиться к GitHub: ' + String(error?.message || error).slice(0, 1400), { reply_markup: MENU });
    }
  }
  if (data === 'promptshow') return sendText(env.TELEGRAM_BOT_TOKEN, chat, '📝 Системная инструкция\n\n' + (user.system_prompt || '(не задана)'), { reply_markup: MENU });
  if (data === 'promptresetask') return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Сбросить системную инструкцию?', { reply_markup: { inline_keyboard: [[{ text: '♻️ Да, сбросить', callback_data: 'promptresetconfirm' }], [{ text: '↩️ Отмена', callback_data: 'settings' }]] } });
  if (data === 'promptresetconfirm') { await env.DB.prepare("UPDATE users SET system_prompt = '' WHERE telegram_user_id = ?").bind(user.telegram_user_id).run(); return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Системная инструкция сброшена.', { reply_markup: MENU }); }
  if (data === 'usage') return showUsage(env, chat, user);
  if (data === 'new') { await createChat(env, user); return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Создал новый диалог. Пиши сообщение.', { reply_markup: MENU }); }
  if (data === 'filehelp') return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Прикрепи документ к сообщению. Поддерживаются PDF с текстовым слоем, DOCX, TXT, Markdown, CSV, JSON и файлы исходного кода. Лимит: 10 МБ; PDF — до 80 страниц; извлечённый текст — до 30 000 символов. Сканированные PDF без OCR не распознаются.', { reply_markup: MENU });
  if (data.startsWith('models:')) return showModels(env, chat, Number(data.split(':')[1]), cb.message?.message_id || null);
  if (data.startsWith('model:')) {
    const model = (await getModels(env.REGCLOUD_API_KEY))[Number(data.split(':')[1])];
    if (!model) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Модель не найдена. Открой список ещё раз.');
    await env.DB.prepare('UPDATE users SET selected_model = ? WHERE telegram_user_id = ?').bind(model.id, user.telegram_user_id).run();
    if (user.active_conversation_id) await env.DB.prepare('UPDATE conversations SET model_id = ? WHERE id = ? AND telegram_user_id = ?')
      .bind(model.id, user.active_conversation_id, user.telegram_user_id).run();
    return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Выбрана модель:\n' + (model.name || model.id) + '\n' + model.id + '\n' + formatModelPrice(model) + '\n\nСтоимость каждого ответа будет оцениваться по фактическому числу токенов.', { reply_markup: MENU });
  }
  if (data.startsWith('history:')) return showHistory(env, chat, user, Number(data.split(':')[1]));
  if (data.startsWith('deleteconfirm:')) return deleteConversation(env, chat, user, data.slice('deleteconfirm:'.length));
  if (data.startsWith('delete:')) return confirmDeleteConversation(env, chat, user, data.slice('delete:'.length));
  if (data.startsWith('open:')) {
    const idToOpen = data.slice(5);
    const c = await env.DB.prepare('SELECT * FROM conversations WHERE id = ? AND telegram_user_id = ?').bind(idToOpen, user.telegram_user_id).first();
    if (!c) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Диалог не найден.');
    await env.DB.prepare('UPDATE users SET active_conversation_id = ? WHERE telegram_user_id = ?').bind(idToOpen, user.telegram_user_id).run();
    return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Продолжаем «' + c.title + '». Модель: ' + (c.model_id || user.selected_model || 'не выбрана') + '.', { reply_markup: MENU });
  }
}
async function getMessageContent(env, msg) {
  let text = String(msg.text || msg.caption || '').trim();
  if (msg.document) {
    const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, msg.document.file_id, FILE_LIMIT_BYTES);
    const doc = await extractDocumentText(msg.document.file_name || 'file', msg.document.mime_type, file.bytes);
    text += '\n\n[Файл: ' + (msg.document.file_name || 'без имени') + '; ' + doc.details + ']\n' + doc.text;
  }
  if (msg.photo && msg.photo.length) throw new Error('Изображения пока не поддерживаются. Отправь документ или текстовый файл.');
  return text.trim();
}
async function replyToUser(env, user, chat, msg) {
  let statusMessage = null;
  let answerSent = false;
  let lastStatus = '';

  const setStatus = async (text, extra = {}) => {
    const value = String(text || '').slice(0, 3500);
    if (!value || value === lastStatus) return;
    lastStatus = value;
    if (!statusMessage) {
      statusMessage = await sendText(env.TELEGRAM_BOT_TOKEN, chat, value, extra);
    } else {
      await editText(env.TELEGRAM_BOT_TOKEN, chat, statusMessage.message_id, value, extra);
    }
  };

  const reportProgress = async (text) => {
    try {
      await setStatus(text);
      await sendTyping(env.TELEGRAM_BOT_TOKEN, chat).catch(() => {});
    } catch (error) {
      console.warn('Telegram progress update failed:', error?.message || error);
    }
  };

  try {
    await reportProgress('⏳ Запрос принят. Подготавливаю контекст...');
    const content = await getMessageContent(env, msg);
    if (!content) {
      await setStatus('⚠️ В сообщении не найден текст для обработки.', { reply_markup: MENU });
      return;
    }
    const repositoryListMode = isRepositoryListRequest(content);
    if (!repositoryListMode && !user.selected_model) {
      await setStatus('⚠️ Сначала выбери модель в меню «Модель».', { reply_markup: MENU });
      return;
    }

    const conversation = await activeChat(env, user);
    await env.DB.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
      .bind(conversation.id, 'user', content).run();

    let answer;
    if (repositoryListMode) {
      if (!env.GITHUB_TOKEN) throw new Error('GitHub-интеграция не настроена: отсутствует Secret GITHUB_TOKEN.');
      const repositoryResult = await listAuthenticatedUserRepositories(env.GITHUB_TOKEN, {
        maxPages: 10,
        onPage: page => reportProgress('🐙 GitHub: загружаю страницу ' + page + ' списка репозиториев...')
      });
      await reportProgress('📊 Сортирую репозитории по последнему обновлению...');
      answer = {
        answer: formatRepositoryList(repositoryResult),
        usage: { promptTokens: 0, completionTokens: 0 },
        model: 'GitHub REST API'
      };
    } else {
      const result = await env.DB.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 24')
        .bind(conversation.id).all();

      const messages = [];
      if (user.system_prompt) messages.push({ role: 'system', content: user.system_prompt });
      messages.push({
        role: 'system',
        content: GITHUB_AGENT_INSTRUCTIONS + (env.GITHUB_TOKEN
          ? '\nGitHub-интеграция включена.'
          : '\nGitHub-интеграция пока не настроена: Secret GITHUB_TOKEN отсутствует.')
      });
      for (const row of (result.results || []).reverse()) {
        messages.push({ role: row.role, content: row.content });
      }

      await reportProgress('🧠 Отправляю запрос выбранной модели...');
      answer = await completeWithAgent(
        env,
        conversation.model_id || user.selected_model,
        messages,
        reportProgress
      );
    }

    const billedModelId = answer.model === 'GitHub REST API' ? null : (conversation.model_id || user.selected_model);
    const modelCatalogue = billedModelId ? await getModels(env.REGCLOUD_API_KEY) : [];
    const billedModel = modelCatalogue.find(model => model.id === billedModelId) || billedModelId;
    const estimatedCost = billedModelId ? estimateCostRub(billedModel, answer.usage.promptTokens, answer.usage.completionTokens) : 0;
    await env.DB.prepare('INSERT INTO messages (conversation_id, role, content, prompt_tokens, completion_tokens, estimated_cost_rub) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(conversation.id, 'assistant', answer.answer, answer.usage.promptTokens, answer.usage.completionTokens, estimatedCost || 0).run();
    await env.DB.prepare('UPDATE users SET prompt_tokens = prompt_tokens + ?, completion_tokens = completion_tokens + ?, request_count = request_count + 1, estimated_cost_rub = estimated_cost_rub + ? WHERE telegram_user_id = ?')
      .bind(answer.usage.promptTokens, answer.usage.completionTokens, estimatedCost || 0, user.telegram_user_id).run();

    const title = content.replace(/\s+/g, ' ').slice(0, 64) || 'Новый диалог';
    await env.DB.prepare('UPDATE conversations SET title = CASE WHEN title = ? THEN ? ELSE title END, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .bind('Новый диалог', title, conversation.id).run();

    await sendText(env.TELEGRAM_BOT_TOKEN, chat, answer.answer + '\n\n— ' + (answer.model || conversation.model_id || user.selected_model || 'REG.RU AI') +
      '\nТокены: ' + answer.usage.promptTokens + ' / ' + answer.usage.completionTokens +
      '\nПримерная стоимость: ' + (estimatedCost === null ? 'тариф модели не найден' : formatRub(estimatedCost)), { reply_markup: MENU });
    answerSent = true;
    await setStatus('✅ Готово. Ответ отправлен.', { reply_markup: MENU })
      .catch(error => console.warn('Telegram completion status update failed:', error?.message || error));
  } catch (error) {
    if (answerSent) return;
    const detail = String(error?.message || error || 'Неизвестная ошибка').slice(0, 1800);
    console.error('Agent request failed:', error?.stack || detail);
    const failure = '❌ Не удалось обработать запрос.\n\n' + detail;
    try {
      await setStatus(failure, { reply_markup: MENU });
    } catch {
      await sendText(env.TELEGRAM_BOT_TOKEN, chat, failure, { reply_markup: MENU });
    }
  }
}
async function handleMessage(env, msg) {
  const chat = msg.chat && msg.chat.id, id = msg.from && msg.from.id;
  if (!chat || !id || !msg.chat || msg.chat.type !== 'private') return;
  const raw = String(msg.text || '').trim(), command = raw.match(/^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?/i);
  const cmd = command ? command[1].toLowerCase() : '';
  if (cmd === 'id') return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Твой Telegram ID: ' + id + '\n\nДобавь его в Worker Secret ALLOWED_USER_IDS.');
  if (!allowed(env, id)) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Нет доступа. Сначала /id, затем добавь свой ID в ALLOWED_USER_IDS в Cloudflare.');
  const user = await getUser(env, id);
  if (['start', 'menu', 'help'].includes(cmd)) return sendMenu(env, chat, user);
  const normalizedText = raw.toLowerCase().replace(/ё/g, 'е').replace(/[.!?…]+$/g, '').replace(/\s+/g, ' ').trim();
  if (cmd === 'new' || ['новый диалог', 'начать новый диалог', 'создать новый диалог', 'начни новый диалог'].includes(normalizedText)) {
    await createChat(env, user);
    return sendText(env.TELEGRAM_BOT_TOKEN, chat, '🆕 Новый диалог создан. Контекст предыдущего диалога не используется. Пиши сообщение.', { reply_markup: MENU });
  }
  if (cmd === 'models' || cmd === 'model') return showModels(env, chat);
  if (cmd === 'usage' || cmd === 'balance') return showUsage(env, chat, user);
  if (cmd === 'history') return showHistory(env, chat, user);
  if (cmd === 'settings') return showSettings(env, chat, user);
  if (cmd === 'github') {
    try {
      const status = await getGithubConnectionStatus(env.GITHUB_TOKEN);
      const scopes = status.scopes ? status.scopes.split(',').map(x => x.trim()).join(', ') : 'список OAuth scopes не применяется или не передан';
      const limit = status.rateLimitRemaining ? '\nОстаток API-лимита: ' + status.rateLimitRemaining : '';
      return sendText(env.TELEGRAM_BOT_TOKEN, chat, '🐙 GitHub подключён\nАккаунт: @' + status.login + '\nТип токена: ' + status.tokenType + '\nРазрешения: ' + scopes + limit, { reply_markup: MENU });
    } catch (error) {
      return sendText(env.TELEGRAM_BOT_TOKEN, chat, '🐙 Не удалось подключиться к GitHub: ' + String(error?.message || error).slice(0, 1400), { reply_markup: MENU });
    }
  }
  if (cmd === 'prompt') {
    const prompt = raw.replace(/^\/prompt\s*/i, '').trim();
    if (!prompt) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Задать системную инструкцию: /prompt текст\nСбросить: /resetprompt\n\nСейчас: ' + (user.system_prompt || '(не задана)'));
    if (prompt.length > 3000) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Максимальная длина инструкции — 3000 символов.');
    await env.DB.prepare('UPDATE users SET system_prompt = ? WHERE telegram_user_id = ?').bind(prompt, user.telegram_user_id).run();
    return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Системная инструкция сохранена.');
  }
  if (cmd === 'resetprompt') {
    await env.DB.prepare("UPDATE users SET system_prompt = '' WHERE telegram_user_id = ?").bind(user.telegram_user_id).run();
    return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Системная инструкция сброшена.');
  }
  return replyToUser(env, user, chat, msg);
}
async function processQueuedUpdate(env, update) {
  const updateId = Number(update?.update_id);
  if (!Number.isSafeInteger(updateId)) throw new Error('В очереди получено обновление без корректного update_id.');

  const existing = await env.DB.prepare('SELECT status FROM processed_updates WHERE update_id = ?')
    .bind(updateId).first();
  if (existing?.status === 'completed') return 'duplicate';

  await env.DB.prepare("INSERT INTO processed_updates (update_id, status) VALUES (?, 'processing') ON CONFLICT(update_id) DO UPDATE SET status = 'processing'")
    .bind(updateId).run();

  try {
    if (update.callback_query) await handleCallback(env, update.callback_query);
    else if (update.message) await handleMessage(env, update.message);
    await env.DB.prepare("UPDATE processed_updates SET status = 'completed' WHERE update_id = ?")
      .bind(updateId).run();
    return 'processed';
  } catch (error) {
    await env.DB.prepare('DELETE FROM processed_updates WHERE update_id = ?').bind(updateId).run().catch(() => {});
    throw error;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/') return json({ service: 'REG.RU AI Telegram Bot', status: 'ok' });
    if (request.method === 'GET' && url.pathname === '/health') {
      try { await env.DB.prepare('SELECT 1').first(); return json({ status: 'ok', database: true }); }
      catch { return json({ status: 'error', database: false }, 503); }
    }
    if (request.method !== 'POST' || url.pathname !== '/telegram') return json({ error: 'Not found' }, 404);
    const supplied = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (!env.TELEGRAM_WEBHOOK_SECRET || !safeEqual(supplied, env.TELEGRAM_WEBHOOK_SECRET)) return json({ error: 'Forbidden' }, 403);
    if (!env.TELEGRAM_BOT_TOKEN || !env.REGCLOUD_API_KEY || !env.DB) return json({ error: 'Worker not configured' }, 503);
    let update;
    try { update = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
    if (!Number.isInteger(update && update.update_id)) return json({ error: 'Invalid update' }, 400);
    try {
      if (!env.BOT_UPDATES || typeof env.BOT_UPDATES.send !== 'function') {
        console.error('Webhook queue binding BOT_UPDATES is missing.');
        return json({ error: 'Update queue is not configured' }, 503);
      }
      await env.BOT_UPDATES.send(update);
      return json({ ok: true, queued: true });
    } catch (error) {
      console.error('Webhook queue publish failed:', error?.stack || error);
      return json({ error: 'Could not queue update' }, 503);
    }
  },

  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        await processQueuedUpdate(env, message.body);
        message.ack();
      } catch (error) {
        console.error('Queue update processing failed:', error?.stack || error);
        const update = message.body || {};
        const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
        if (Number(message.attempts || 0) >= 5 && chatId && env.TELEGRAM_BOT_TOKEN) {
          await sendText(env.TELEGRAM_BOT_TOKEN, chatId,
            '⚠️ Не удалось обработать обновление после нескольких попыток. Попробуй отправить сообщение ещё раз.',
            { reply_markup: MENU }).catch(() => {});
        }
        message.retry({ delaySeconds: Math.min(60, Math.max(10, Number(message.attempts || 1) * 10)) });
      }
    }
  }
};