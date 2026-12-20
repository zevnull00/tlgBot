import { answerCallback, deleteMessage, downloadTelegramFile, editText, editReplyMarkup, replaceUiMessage, sendText, sendTyping } from './telegram.js';
import { createCompletion, getModels } from './llm.js';
import { buildChatContext } from './chat-context.js';
import { getConfig } from './config.js';
import { routeIntent } from './router.js';
import { estimateMessagesTokens, packRepositoryFiles } from './token-budget.js';
import { extractDocumentText, FILE_LIMIT_BYTES } from './files.js';
import { estimateCostRub, formatModelPrice, formatRub } from './pricing.js';
import { buildStageSystemPrompt, getActiveSystemPrompt, isAgentSystemPromptDocument, normalizeSystemPrompt } from './system-prompt.js';
import { versionedReplyMarkup, parseVersionedCallback } from './ui.js';
import { executeGithubIndexRepository, executeGithubReadFiles, formatRepositoryList, getGithubConnectionStatus, listAuthenticatedUserRepositories } from './github.js';

const MENU = { inline_keyboard: [
  [{ text: '🆕 Новый диалог', callback_data: 'new' }, { text: '🗂 Мои диалоги', callback_data: 'history:0' }],
  [{ text: '🤖 Модель', callback_data: 'models:0' }, { text: '📊 Статистика', callback_data: 'usage' }],
  [{ text: '📎 Файлы', callback_data: 'filehelp' }, { text: '⚙️ Настройки', callback_data: 'settings' }],
  [{ text: '🔄 Restart', callback_data: 'restart' }]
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
async function createChat(env, user, workspace = {}) {
  const id = crypto.randomUUID();
  const workspaceType = workspace.type === 'github' ? 'github' : 'chat';
  const repository = workspaceType === 'github' ? String(workspace.repository || '') : '';
  const ref = workspaceType === 'github' ? String(workspace.ref || 'main') : 'main';
  await env.DB.prepare('INSERT INTO conversations (id, telegram_user_id, title, model_id, workspace_type, github_repository, github_ref) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, user.telegram_user_id, 'Новый диалог', user.selected_model || null, workspaceType, repository || null, ref).run();
  await env.DB.prepare('UPDATE users SET active_conversation_id = ? WHERE telegram_user_id = ?')
    .bind(id, user.telegram_user_id).run();
  user.active_conversation_id = id;
  return id;
}

async function presentUi(env, chat, user, text, extra = {}) {
  const revision = Number(user.ui_revision || 0) + 1;
  const previousId = user.ui_message_id && String(user.ui_chat_id || '') === String(chat) ? Number(user.ui_message_id) : null;
  const options = { ...extra, reply_markup: versionedReplyMarkup(extra.reply_markup || { inline_keyboard: [] }, revision) };
  await env.DB.prepare('UPDATE users SET ui_revision = ? WHERE telegram_user_id = ?').bind(revision, user.telegram_user_id).run();
  user.ui_revision = revision;
  const result = await replaceUiMessage(env.TELEGRAM_BOT_TOKEN, chat, previousId, text, options);
  const messageId = result?.messageId || result?.message?.message_id || previousId;
  if (!messageId) throw new Error('Telegram не вернул идентификатор интерфейсного сообщения.');
  await env.DB.prepare('UPDATE users SET ui_message_id = ?, ui_chat_id = ? WHERE telegram_user_id = ?')
    .bind(messageId, String(chat), user.telegram_user_id).run();
  user.ui_message_id = messageId; user.ui_chat_id = String(chat);
  return result?.message || result;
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
  // /start and /menu must recover the UI even if Telegram chat history was cleared
  // and the previously stored interface message no longer exists.
  await env.DB.prepare('UPDATE users SET ui_message_id = NULL, ui_chat_id = NULL WHERE telegram_user_id = ?')
    .bind(user.telegram_user_id).run();
  user.ui_message_id = null;
  user.ui_chat_id = null;
  return presentUi(env, chat, user, 'Привет! Я REG.AI — бот для работы с моделями REG.RU AI.\n\nТекущая модель: ' +
    (user.selected_model || 'не выбрана') + '\n\nНапиши сообщение, чтобы начать диалог. Настройки — в меню ниже.',
    { reply_markup: MENU });
}
async function showModels(env, chat, user, page = 0) {
  const models = await getModels(env.REGCLOUD_API_KEY), size = 8;
  const pages = Math.max(1, Math.ceil(models.length / size)), p = Math.min(Math.max(0, Number(page) || 0), pages - 1), start = p * size;
  const rows = models.slice(start, start + size).map((m, i) => [{ text: (String(m.name || m.id) + ' · ' + formatModelPrice(m).replace(' за 1 млн токенов', '')).slice(0, 60), callback_data: 'model:' + (start + i) }]);
  const nav = [];
  if (p > 0) nav.push({ text: '⬅️', callback_data: 'models:' + (p - 1) });
  if (p < pages - 1) nav.push({ text: '➡️', callback_data: 'models:' + (p + 1) });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '↩️ Меню', callback_data: 'menu' }]);
  return presentUi(env, chat, user, 'Доступные модели REG.RU · страница ' + (p + 1) + '/' + pages, { reply_markup: { inline_keyboard: rows } });
}
async function showUsage(env, chat, user) {
  const input = Number(user.prompt_tokens || 0), output = Number(user.completion_tokens || 0);
  const text = '💳 Статистика бота\n\nЗапросов: ' + Number(user.request_count || 0) +
    '\nВходящие токены: ' + input + '\nИсходящие токены: ' + output + '\nВсего токенов: ' + (input + output) +
    '\nПримерные расходы: ' + formatRub(user.estimated_cost_rub || 0) + '\n\nЭто оценка по тарифам и токенам, не данные биллинга.';
  return presentUi(env, chat, user, text, { reply_markup: { inline_keyboard: [
    [{ text: 'Открыть REG.RU AI Models', url: 'https://cloud.reg.ru/panel/ai-models' }],
    [{ text: '↩️ Меню', callback_data: 'menu' }]
  ] } });
}
async function showHistory(env, chat, user, page = 0) {
  const size = 7, currentPage = Math.max(0, Number(page) || 0), offset = currentPage * size;
  const result = await env.DB.prepare('SELECT id, title, workspace_type, github_repository, github_ref FROM conversations WHERE telegram_user_id = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?').bind(user.telegram_user_id, size + 1, offset).all();
  const conversations = (result.results || []).slice(0, size);
  const rows = conversations.map(c => [
    { text: (c.id === user.active_conversation_id ? '🟢 ' : '💬 ') + (c.workspace_type === 'github' ? '🐙 ' : '') + String(c.title || 'Диалог').slice(0, 34), callback_data: 'open:' + c.id },
    { text: '🗑', callback_data: 'delete:' + c.id }
  ]);
  const nav = [];
  if (currentPage > 0) nav.push({ text: '⬅️ Назад', callback_data: 'history:' + (currentPage - 1) });
  if ((result.results || []).length > size) nav.push({ text: 'Дальше ➡️', callback_data: 'history:' + (currentPage + 1) });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '🆕 Новый диалог', callback_data: 'new' }, { text: '↩️ Меню', callback_data: 'menu' }]);
  return presentUi(env, chat, user, conversations.length ? '🗂 Твои диалоги\nНажми на название, чтобы открыть. 🗑 — удалить.' : '🗂 Сохранённых диалогов пока нет.', { reply_markup: { inline_keyboard: rows } });
}
async function showNewConversation(env, chat, user) {
  return presentUi(env, chat, user, '🆕 Новый диалог\n\nВыбери рабочее пространство. Репозиторий будет закреплён за диалогом и автоматически использоваться в запросах.',
    { reply_markup: { inline_keyboard: [
      [{ text: '🐙 Существующий репозиторий', callback_data: 'new:github' }],
      [{ text: '➕ Создать репозиторий', callback_data: 'new:create' }],
      [{ text: '💬 Обычный диалог', callback_data: 'new:chat' }],
      [{ text: '↩️ Меню', callback_data: 'menu' }]
    ] } });
}
async function showRepositoryPicker(env, chat, user, page = 0) {
  const result = await listAuthenticatedUserRepositories(env.GITHUB_TOKEN, { maxPages: 10 });
  const repositories = result.repositories || [];
  const size = 6, pages = Math.max(1, Math.ceil(repositories.length / size));
  const current = Math.max(0, Math.min(Number(page) || 0, pages - 1));
  const rows = repositories.slice(current * size, (current + 1) * size).map((repository, index) => [{
    text: (repository.name + (repository.description ? ' · ' + repository.description : '')).slice(0, 60),
    callback_data: 'repo:pick:' + (current * size + index)
  }]);
  const nav = [];
  if (current > 0) nav.push({ text: '⬅️', callback_data: 'repo:page:' + (current - 1) });
  if (current < pages - 1) nav.push({ text: '➡️', callback_data: 'repo:page:' + (current + 1) });
  if (nav.length) rows.push(nav);
  rows.push([{ text: '➕ Создать новый', callback_data: 'new:create' }]);
  rows.push([{ text: '↩️ Назад', callback_data: 'new' }]);
  return presentUi(env, chat, user, '🐙 Выбери репозиторий · ' + repositories.length + ' доступно\nСтраница ' + (current + 1) + '/' + pages,
    { reply_markup: { inline_keyboard: rows } });
}
async function askNewRepositoryDetails(env, chat, user) {
  await env.DB.prepare("UPDATE users SET pending_action = 'github_repo_draft' WHERE telegram_user_id = ?").bind(user.telegram_user_id).run();
  user.pending_action = 'github_repo_draft';
  return presentUi(env, chat, user,
    '➕ Создание GitHub-репозитория\n\nОтправь одной строкой:\nназвание | описание (необязательно)\n\nНапример: sensor-dashboard | Панель мониторинга датчиков\n\nРепозиторий будет приватным, с README и основной веткой main. Перед созданием я покажу подтверждение. Отмена: /cancel',
    { reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'new' }]] } });
}
async function confirmNewRepository(env, chat, user, draft) {
  const payload = JSON.parse(draft);
  const safeName = String(payload.name || '').trim();
  const safeDescription = String(payload.description || '').trim();
  return presentUi(env, chat, user,
    'Проверь параметры нового репозитория:\n\nНазвание: ' + safeName + '\nОписание: ' + (safeDescription || 'не указано') + '\nВидимость: приватный\nREADME: да\nВетка: main',
    { reply_markup: { inline_keyboard: [
      [{ text: '✅ Создать репозиторий', callback_data: 'repo:create:confirm' }],
      [{ text: '❌ Отмена', callback_data: 'new' }]
    ] } });
}
async function confirmDeleteConversation(env, chat, user, conversationId) {
  const conversation = await env.DB.prepare('SELECT id, title FROM conversations WHERE id = ? AND telegram_user_id = ?').bind(conversationId, user.telegram_user_id).first();
  if (!conversation) return presentUi(env, chat, user, 'Этот диалог уже не найден.', { reply_markup: MENU });
  return presentUi(env, chat, user, 'Удалить диалог «' + String(conversation.title || 'Диалог').slice(0, 120) + '»?\nПереписка будет удалена без возможности восстановления.', { reply_markup: { inline_keyboard: [
    [{ text: '🗑 Да, удалить', callback_data: 'deleteconfirm:' + conversation.id }],
    [{ text: '↩️ Отмена', callback_data: 'history:0' }]
  ] } });
}
async function deleteConversation(env, chat, user, conversationId) {
  const existing = await env.DB.prepare('SELECT id FROM conversations WHERE id = ? AND telegram_user_id = ?').bind(conversationId, user.telegram_user_id).first();
  if (!existing) return presentUi(env, chat, user, 'Диалог уже удалён или не найден.', { reply_markup: MENU });
  const replacement = await env.DB.prepare('SELECT id FROM conversations WHERE telegram_user_id = ? AND id != ? ORDER BY updated_at DESC LIMIT 1').bind(user.telegram_user_id, conversationId).first();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM conversations WHERE id = ? AND telegram_user_id = ?').bind(conversationId, user.telegram_user_id),
    env.DB.prepare('UPDATE users SET active_conversation_id = ? WHERE telegram_user_id = ? AND active_conversation_id = ?').bind(replacement?.id || null, user.telegram_user_id, conversationId)
  ]);
  user.active_conversation_id = user.active_conversation_id === conversationId ? (replacement?.id || null) : user.active_conversation_id;
  return showHistory(env, chat, user, 0);
}
async function showSettings(env, chat, user, notice = '') {
  const prefix = notice ? String(notice) + '\n\n' : '';
  const promptType = user.system_prompt ? 'пользовательский' : 'стандартный';
  return presentUi(env, chat, user, '⚙️ Настройки\n\n' + prefix + 'Активный системный промпт: ' + promptType + '\nНажми «Изменить», чтобы отправить свою инструкцию.',
    { reply_markup: { inline_keyboard: [
      [{ text: '🐙 Проверить GitHub', callback_data: 'githubstatus' }],
      [{ text: '✏️ Изменить системный промпт', callback_data: 'promptedit' }],
      [{ text: '📝 Посмотреть инструкцию', callback_data: 'promptshow' }],
      [{ text: '♻️ Восстановить стандартный', callback_data: 'promptresetask' }],
      [{ text: '↩️ Главное меню', callback_data: 'menu' }]
    ] } });
}
async function confirmRestart(env, chat, user) {
  return presentUi(env, chat, user, 'Перезапустить текущий диалог?\n\nСтарый диалог останется в истории. Модель, инструкция и статистика сохранятся.',
    { reply_markup: { inline_keyboard: [
      [{ text: '🔄 Да, Restart', callback_data: 'restart:confirm' }],
      [{ text: '↩️ Отмена', callback_data: 'restart:cancel' }]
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

async function completeOnce(env, model, messages, onProgress = async () => {}, stage = 'chat') {
  const config = getConfig(env);
  const inputTokens = estimateMessagesTokens(messages);
  const maxTokens = stage === 'select_files' ? config.outputSelectFiles
    : stage === 'repo_edit' ? config.outputEdit
    : stage === 'repo_read' ? config.outputFinal
    : Math.min(config.maxOutputTokens, 2500);
  const timeoutMs = stage === 'select_files' ? 45000
    : stage === 'repo_read' || stage === 'repo_edit' ? 120000 : 60000;
  await onProgress(stage === 'chat' ? '🧠 Отправляю запрос модели...' : '🧠 Анализирую содержимое репозитория...');
  const result = await withProgressHeartbeat(() => createCompletion(env.REGCLOUD_API_KEY, {
    model, messages, maxTokens,
    temperature: stage === 'repo_read' || stage === 'select_files' || stage === 'repo_edit' ? 0.1 : 0.6,
    retryEmpty: true, timeoutMs,
    reasoningEffort: env.REASONING_EFFORT || undefined
  }), onProgress, 'Модель REG.RU формирует ответ');
  return { answer: result.answer, usage: result.usage, model: result.model || model, inputTokens };
}
async function reportGithubWriteProgress(env, chat, user, text) {
  return presentUi(env, chat, user, '🐙 ' + text, { reply_markup: MENU });
}

async function handleCallback(env, cb) {
  const chat = cb.message?.chat?.id, id = cb.from?.id;
  if (!chat || !id) { await answerCallback(env.TELEGRAM_BOT_TOKEN, cb.id, 'Не удалось определить чат'); return; }
  if (!allowed(env, id)) { await answerCallback(env.TELEGRAM_BOT_TOKEN, cb.id, 'Нет доступа'); return; }
  const user = await getUser(env, id), parsed = parseVersionedCallback(cb.data);
  const current = parsed && parsed.revision === Number(user.ui_revision || 0)
    && String(cb.message?.message_id || '') === String(user.ui_message_id || '')
    && String(chat) === String(user.ui_chat_id || '');
  if (!current) {
    await answerCallback(env.TELEGRAM_BOT_TOKEN, cb.id, 'Кнопка устарела. Обновляю меню.');
    if (cb.message?.message_id) await editReplyMarkup(env.TELEGRAM_BOT_TOKEN, chat, cb.message.message_id, { inline_keyboard: [] }).catch(() => {});
    return sendMenu(env, chat, user);
  }
  await answerCallback(env.TELEGRAM_BOT_TOKEN, cb.id, '');
  const data = parsed.data;
  if (data.startsWith('githubplan:cancel:')) {
    const planId = data.slice('githubplan:cancel:'.length);
    await env.DB.prepare("UPDATE github_edit_plans SET status = 'cancelled' WHERE id = ? AND telegram_user_id = ? AND status = 'pending'")
      .bind(planId, user.telegram_user_id).run();
    return presentUi(env, chat, user, 'Предложение изменений отменено. В GitHub ничего не записывалось.', { reply_markup: MENU });
  }
  if (data.startsWith('githubplan:create:')) {
    const planId = data.slice('githubplan:create:'.length);
    const claim = await env.DB.prepare("UPDATE github_edit_plans SET status = 'creating' WHERE id = ? AND telegram_user_id = ? AND conversation_id = ? AND status = 'pending' AND expires_at > CURRENT_TIMESTAMP")
      .bind(planId, user.telegram_user_id, user.active_conversation_id || '').run();
    if (Number(claim?.meta?.changes || 0) !== 1) return presentUi(env, chat, user, 'План не найден, истёк или уже обрабатывается. Подготовь изменения заново.', { reply_markup: MENU });
    const plan = await env.DB.prepare("SELECT * FROM github_edit_plans WHERE id = ? AND telegram_user_id = ? AND status = 'creating'")
      .bind(planId, user.telegram_user_id).first();
    if (!plan) return presentUi(env, chat, user, 'Не удалось загрузить сохранённый план.', { reply_markup: MENU });
    await reportGithubWriteProgress(env, chat, user, 'Создаю отдельную ветку и Pull Request...');
    try {
      const result = await executeGithubCommitFiles(env.GITHUB_TOKEN, {
        repository: plan.repository, base_branch: plan.base_ref, base_sha: plan.base_sha,
        branch_name: plan.branch_name, commit_message: plan.commit_message,
        files: JSON.parse(plan.files_json),
        pull_request: { title: plan.pr_title, body: plan.pr_body, draft: true }
      });
      await env.DB.prepare("UPDATE github_edit_plans SET status = 'created' WHERE id = ? AND status = 'creating'").bind(planId).run();
      return presentUi(env, chat, user,
        '✅ Pull Request создан.\n\n' + plan.repository + '\n' + result.pull_request?.url +
        '\nCommit: ' + result.commit_sha,
        { reply_markup: { inline_keyboard: [[{ text: 'Открыть Pull Request', url: result.pull_request?.url }], [{ text: '↩️ Меню', callback_data: 'menu' }]] } });
    } catch (error) {
      await env.DB.prepare("UPDATE github_edit_plans SET status = 'pending' WHERE id = ? AND status = 'creating'").bind(planId).run().catch(() => {});
      return presentUi(env, chat, user, '❌ Не удалось создать PR: ' + String(error?.message || error).slice(0, 1000), { reply_markup: MENU });
    }
  }
  if (data === 'menu') return sendMenu(env, chat, user);
  if (data === 'settings') return showSettings(env, chat, user);
  if (data === 'githubstatus') {
    try {
      const status = await getGithubConnectionStatus(env.GITHUB_TOKEN);
      const scopes = status.scopes ? status.scopes.split(',').map(x => x.trim()).join(', ') : 'не переданы';
      const limit = status.rateLimitRemaining ? '\nОстаток API-лимита: ' + status.rateLimitRemaining : '';
      return presentUi(env, chat, user, '🐙 GitHub подключён\nАккаунт: @' + status.login + '\nТип токена: ' + status.tokenType + '\nРазрешения: ' + scopes + limit, { reply_markup: MENU });
    } catch (error) {
      return presentUi(env, chat, user, '🐙 Не удалось подключиться к GitHub: ' + String(error?.message || error).slice(0, 1400), { reply_markup: MENU });
    }
  }
  if (data === 'promptedit') {
    await env.DB.prepare("UPDATE users SET pending_action = 'system_prompt' WHERE telegram_user_id = ?")
      .bind(user.telegram_user_id).run();
    user.pending_action = 'system_prompt';
    return presentUi(env, chat, user,
      '✏️ Ввод системного промпта\n\nОтправь следующим сообщением новую системную инструкцию. Можно использовать несколько строк.\n\nМаксимум — 3000 символов. Текущая инструкция останется активной, пока новая не будет сохранена.',
      { reply_markup: { inline_keyboard: [[{ text: '❌ Отмена', callback_data: 'prompteditcancel' }]] } });
  }
  if (data === 'prompteditcancel') {
    await env.DB.prepare("UPDATE users SET pending_action = '' WHERE telegram_user_id = ?")
      .bind(user.telegram_user_id).run();
    user.pending_action = '';
    return showSettings(env, chat, user, 'Ввод системного промпта отменён.');
  }
  if (data === 'promptshow') {
    return sendText(env.TELEGRAM_BOT_TOKEN, chat, '📝 Активная системная инструкция\n\n' + getActiveSystemPrompt(user.system_prompt));
  }
  if (data === 'promptresetask') return presentUi(env, chat, user, 'Сбросить системную инструкцию?', { reply_markup: { inline_keyboard: [
    [{ text: '♻️ Да, сбросить', callback_data: 'promptresetconfirm' }], [{ text: '↩️ Отмена', callback_data: 'settings' }]
  ] } });
  if (data === 'promptresetconfirm') {
    await env.DB.prepare("UPDATE users SET system_prompt = '' WHERE telegram_user_id = ?").bind(user.telegram_user_id).run();
    user.system_prompt = '';
    return showSettings(env, chat, user, 'Стандартная системная инструкция восстановлена.');
  }
  if (data === 'usage') return showUsage(env, chat, user);
  if (data === 'new') {
    if (user.pending_action && user.pending_action !== 'system_prompt') {
      await env.DB.prepare("UPDATE users SET pending_action = '' WHERE telegram_user_id = ?").bind(user.telegram_user_id).run();
      user.pending_action = '';
    }
    return showNewConversation(env, chat, user);
  }
  if (data === 'new:chat') {
    await createChat(env, user, { type: 'chat' });
    return presentUi(env, chat, user, '💬 Обычный диалог создан. Пиши сообщение.', { reply_markup: MENU });
  }
  if (data === 'new:github') return showRepositoryPicker(env, chat, user, 0);
  if (data === 'new:create') return askNewRepositoryDetails(env, chat, user);
  if (data.startsWith('repo:page:')) return showRepositoryPicker(env, chat, user, Number(data.slice('repo:page:'.length)));
  if (data.startsWith('repo:pick:')) {
    const repositoryIndex = Number(data.slice('repo:pick:'.length));
    const available = (await listAuthenticatedUserRepositories(env.GITHUB_TOKEN, { maxPages: 10 })).repositories || [];
    const selected = Number.isInteger(repositoryIndex) && repositoryIndex >= 0 ? available[repositoryIndex] : null;
    if (!selected) return presentUi(env, chat, user, 'Репозиторий не найден среди доступных. Обнови список.', { reply_markup: { inline_keyboard: [[{ text: 'Обновить список', callback_data: 'new:github' }]] } });
    await createChat(env, user, { type: 'github', repository: selected.name, ref: selected.defaultBranch || 'main' });
    return presentUi(env, chat, user, '🐙 Рабочий диалог создан.\n\nРепозиторий: ' + selected.name + '\nВетка: ' + (selected.defaultBranch || 'main') + '\n\nТеперь запросы будут выполняться в этом репозитории. Пиши, что нужно сделать.', { reply_markup: MENU });
  }
  if (data === 'repo:create:confirm') {
    let draft;
    try { draft = JSON.parse(user.pending_action || '{}'); } catch { draft = {}; }
    if (!draft.name) return presentUi(env, chat, user, 'Черновик создания не найден. Начни заново.', { reply_markup: MENU });
    try {
      const created = await createGithubRepository(env.GITHUB_TOKEN, { name: draft.name, description: draft.description, isPrivate: true });
      await env.DB.prepare("UPDATE users SET pending_action = '' WHERE telegram_user_id = ?").bind(user.telegram_user_id).run();
      user.pending_action = '';
      await createChat(env, user, { type: 'github', repository: created.name, ref: created.defaultBranch || 'main' });
      return presentUi(env, chat, user, '✅ Репозиторий создан и привязан к новому диалогу.\n\n' + created.name + '\nВетка: ' + (created.defaultBranch || 'main') + '\n' + created.url + '\n\nМожно начинать работу.', { reply_markup: { inline_keyboard: [[{ text: 'Открыть GitHub', url: created.url }], [{ text: '↩️ Меню', callback_data: 'menu' }]] } });
    } catch (error) {
      return presentUi(env, chat, user, '❌ Не удалось создать репозиторий.\n' + String(error?.message || error).slice(0, 1200), { reply_markup: MENU });
    }
  }
  if (data === 'restart') return confirmRestart(env, chat, user);
  if (data === 'restart:cancel') return sendMenu(env, chat, user);
  if (data === 'restart:confirm') {
    const previous = await activeChat(env, user);
    await createChat(env, user, {
      type: previous.workspace_type === 'github' ? 'github' : 'chat',
      repository: previous.github_repository || '',
      ref: previous.github_ref || 'main'
    });
    const workspaceLabel = previous.workspace_type === 'github'
      ? '\n🐙 ' + previous.github_repository + ' · ' + (previous.github_ref || 'main')
      : '';
    return presentUi(env, chat, user, '🔄 Диалог перезапущен. Начинаем с чистого контекста.' + workspaceLabel + '\nПиши сообщение.', { reply_markup: MENU });
  }
  if (data === 'filehelp') return presentUi(env, chat, user, 'Прикрепи документ. Поддерживаются PDF с текстовым слоем, DOCX, TXT, Markdown, CSV, JSON и исходный код. Лимит: 10 МБ; PDF — до 80 страниц; извлечённый текст — до 30 000 символов.', { reply_markup: MENU });
  if (data.startsWith('models:')) return showModels(env, chat, user, Number(data.split(':')[1]));
  if (data.startsWith('model:')) {
    const model = (await getModels(env.REGCLOUD_API_KEY))[Number(data.split(':')[1])];
    if (!model) return presentUi(env, chat, user, 'Модель не найдена. Открой список ещё раз.', { reply_markup: MENU });
    await env.DB.prepare('UPDATE users SET selected_model = ? WHERE telegram_user_id = ?').bind(model.id, user.telegram_user_id).run();
    if (user.active_conversation_id) await env.DB.prepare('UPDATE conversations SET model_id = ? WHERE id = ? AND telegram_user_id = ?').bind(model.id, user.active_conversation_id, user.telegram_user_id).run();
    user.selected_model = model.id;
    const modelName = String(model.name || model.id);
    const modelDetails = modelName === String(model.id) ? modelName : modelName + '\n' + model.id;
    return presentUi(env, chat, user, 'Выбрана модель:\n' + modelDetails + '\n' + formatModelPrice(model), { reply_markup: MENU });
  }
  if (data.startsWith('history:')) return showHistory(env, chat, user, Number(data.split(':')[1]));
  if (data.startsWith('deleteconfirm:')) return deleteConversation(env, chat, user, data.slice('deleteconfirm:'.length));
  if (data.startsWith('delete:')) return confirmDeleteConversation(env, chat, user, data.slice('delete:'.length));
  if (data.startsWith('open:')) {
    const conversationId = data.slice(5);
    const conversation = await env.DB.prepare('SELECT * FROM conversations WHERE id = ? AND telegram_user_id = ?').bind(conversationId, user.telegram_user_id).first();
    if (!conversation) return presentUi(env, chat, user, 'Диалог не найден.', { reply_markup: MENU });
    await env.DB.prepare('UPDATE users SET active_conversation_id = ? WHERE telegram_user_id = ?').bind(conversationId, user.telegram_user_id).run();
    user.active_conversation_id = conversationId;
    const workspace = conversation.workspace_type === 'github'
      ? '\n🐙 ' + conversation.github_repository + ' · ' + (conversation.github_ref || 'main')
      : '\n💬 Обычный диалог';
    return presentUi(env, chat, user, 'Продолжаем «' + conversation.title + '». Модель: ' + (conversation.model_id || user.selected_model || 'не выбрана') + '.' + workspace, { reply_markup: MENU });
  }
}
async function getMessageContent(env, msg, conversationId = '') {
  let text = String(msg.text || msg.caption || '').trim();
  if (msg.document) {
    const file = await downloadTelegramFile(env.TELEGRAM_BOT_TOKEN, msg.document.file_id, FILE_LIMIT_BYTES);
    const doc = await extractDocumentText(msg.document.file_name || 'file', msg.document.mime_type, file.bytes);
    const fileName = String(msg.document.file_name || 'file').slice(0, 255);
    const mimeType = String(msg.document.mime_type || '').slice(0, 120);
    if (conversationId && env.DB) {
      await env.DB.prepare(
        'INSERT INTO conversation_files (conversation_id, file_name, mime_type, extracted_text, text_chars) VALUES (?, ?, ?, ?, ?)'
      ).bind(conversationId, fileName, mimeType, doc.text, doc.text.length).run();
    } else {
      throw new Error('Не удалось сохранить файл в контексте диалога.');
    }
    text += '\n\n[Файл: ' + fileName + ', ' + doc.text.length + ' симв.]';
  }
  if (msg.photo && msg.photo.length) throw new Error('Изображения пока не поддерживаются. Отправь документ или текстовый файл.');
  return text.trim();
}

async function replyToUser(env, user, chat, msg, conversationId = '') {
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
    const content = await getMessageContent(env, msg, conversationId);
    if (!content) {
      await setStatus('⚠️ В сообщении не найден текст для обработки.');
      return;
    }
    const conversation = await env.DB.prepare('SELECT * FROM conversations WHERE id = ? AND telegram_user_id = ?').bind(conversationId, user.telegram_user_id).first();
    if (!conversation) throw new Error('Активный диалог не найден. Создай новый диалог и повтори запрос.');
    const route = conversation.workspace_type === 'github'
      ? (() => {
          const selected = routeIntent(content, { repository: conversation.github_repository || '', ref: conversation.github_ref || 'main' });
          return selected.mode === 'chat'
            ? { mode: 'repo_read', repository: conversation.github_repository || null, ref: conversation.github_ref || 'main', needsRepository: !conversation.github_repository }
            : selected;
        })()
      : { mode: 'chat' };
    if (conversation.workspace_type === 'github' && route.repository && route.mode !== 'repo_list') {
      await env.DB.prepare('UPDATE conversations SET github_repository = ?, github_ref = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .bind(route.repository, route.ref || conversation.github_ref || 'main', conversation.id).run();
      conversation.github_repository = route.repository;
      conversation.github_ref = route.ref || conversation.github_ref || 'main';
    }
    if (conversation.workspace_type === 'github' && ['repo_read', 'repo_edit'].includes(route.mode) && !route.repository) {
      await setStatus('🐙 Укажи репозиторий в формате owner/name или пришли ссылку GitHub.');
      return;
    }
    const modelId = conversation.model_id || user.selected_model;
    if (route.mode !== 'repo_list' && !modelId) {
      await setStatus('⚠️ Сначала выбери модель в меню «Модель».');
      return;
    }
    await env.DB.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)')
      .bind(conversation.id, 'user', content).run();

    let answer;
    if (route.mode === 'repo_list') {
      if (!env.GITHUB_TOKEN) throw new Error('GitHub-интеграция не настроена: отсутствует Secret GITHUB_TOKEN.');
      const repositoryResult = await listAuthenticatedUserRepositories(env.GITHUB_TOKEN, {
        maxPages: 10,
        onPage: page => reportProgress('🐙 GitHub: загружаю страницу ' + page + ' списка репозиториев...')
      });
      answer = {
        answer: formatRepositoryList(repositoryResult),
        usage: { promptTokens: 0, completionTokens: 0 },
        model: 'GitHub REST API'
      };
    } else {
      const config = getConfig(env);
      const result = await env.DB.prepare(
        'SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?'
      ).bind(conversation.id, config.maxHistoryMessages + 1).all();
      const history = (result.results || []).reverse();
      const currentMessage = history.pop();
      const messages = buildChatContext({
        systemPrompt: getActiveSystemPrompt(user.system_prompt),
        history,
        current: { role: 'user', content: currentMessage?.content || content },
        maxChars: config.maxContextTokens * 4
      });
      const attachedFile = await env.DB.prepare(
        'SELECT file_name, extracted_text FROM conversation_files WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 1'
      ).bind(conversation.id).first();
      const explicitFileMention = attachedFile && content.toLowerCase().includes(String(attachedFile.file_name || '').toLowerCase());
      if (attachedFile && (explicitFileMention || /^\[(?:файл|file):/i.test(content))) {
        const lastUserIndex = messages.length - 1;
        const fileText = String(attachedFile.extracted_text || '');
        const fileBudget = Math.max(1000, config.maxContextTokens * 2);
        if (fileText.length > fileBudget) {
          throw new Error('Текст файла слишком велик для текущего контекста. Уточни нужные разделы или отправь файл меньшими частями.');
        }
        messages[lastUserIndex] = {
          ...messages[lastUserIndex],
          content: String(messages[lastUserIndex].content || '') + '\n\nСодержимое файла ' + attachedFile.file_name + ':\n' + fileText
        };
      }

      if (route.mode === 'chat') {
        answer = await completeOnce(env, modelId, messages, reportProgress, 'chat');
      } else if (['repo_read', 'repo_edit'].includes(route.mode)) {
        if (!env.GITHUB_TOKEN) throw new Error('GitHub-интеграция не настроена: отсутствует Secret GITHUB_TOKEN.');
        await reportProgress('🐙 GitHub: читаю индекс репозитория ' + route.repository + '...');
        const fileCache = new Map();
        const index = await executeGithubIndexRepository(env.GITHUB_TOKEN, {
          repository: route.repository, ref: route.ref
        }, fileCache, env.DB);
        const files = (index.files || []).filter(file => {
          const path = String(file.path || '').replaceAll('\\', '/');
          const parts = path.toLowerCase().split('/');
          const base = parts.at(-1) || '';
          if (parts.some(part => ['node_modules', 'dist', 'build', 'vendor', '.git'].includes(part))) return false;
          if (/^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|poetry\.lock|composer\.lock)$/i.test(base)) return false;
          if (/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|otf|eot|mp[34]|map)$/i.test(base)) return false;
          return !base.endsWith('.min.js');
        });
        const keywords = content.toLowerCase().split(/[^a-zа-я0-9_./-]+/i).filter(word => word.length >= 3);
        const scored = files.map(file => {
          const path = file.path.toLowerCase().replaceAll('\\', '/');
          const base = path.split('/').at(-1) || '';
          let score = /^readme(?:\.|$)/.test(base) ? 5 : 0;
          if (/^(package\.json|wrangler\.toml|vite\.config(?:\..+)?|tsconfig\.json|pyproject\.toml|cargo\.toml)$/i.test(base)) score += 3;
          if (/^(index|main|app|server|worker)\.(js|mjs|ts|py|go|rs)$/i.test(base)) score += 2;
          for (const word of keywords) if (path.includes(word)) score += 1;
          return { ...file, score };
        }).sort((x, y) => y.score - x.score || x.path.localeCompare(y.path));
        const config = getConfig(env);
        const estimateFile = file => Math.ceil((Number(file.size || 0) * 0.82) / 2.5);
        const totalRepoTokens = files.reduce((sum, file) => sum + estimateFile(file), 0);
        const smallRepository = totalRepoTokens <= config.smallRepoTokenLimit;
        let selected = [];
        if (smallRepository) {
          selected = scored;
        } else {
          await reportProgress('🧠 Выбираю исходники для анализа...');
          const candidates = scored.slice(0, 400).map(file => file.path + ' ' + file.size).join('\n');
          const selectorMessages = [
            { role: 'system', content: buildStageSystemPrompt(user.system_prompt, 'select_files') },
            { role: 'user', content: 'Вопрос: ' + content + '\nРепозиторий: ' + route.repository + '\nСписок файлов (путь и размер):\n' + candidates }
          ];
          try {
            const selection = await completeOnce(env, modelId, selectorMessages, reportProgress, 'select_files');
            const jsonText = selection.answer.replace(/^`{3}(?:json)?\s*/i, '').replace(/\s*`{3}$/i, '');
            const parsed = JSON.parse(jsonText.slice(jsonText.indexOf('{'), jsonText.lastIndexOf('}') + 1));
            const allowed = new Set(files.map(file => file.path));
            selected = (Array.isArray(parsed.files) ? parsed.files : [])
              .filter(path => typeof path === 'string' && allowed.has(path))
              .slice(0, 10)
              .map(path => scored.find(file => file.path === path))
              .filter(Boolean);
          } catch (error) {
            console.warn(JSON.stringify({ mode: 'repo_read', stage: 'select_files_fallback', error: String(error?.message || error).slice(0, 300) }));
            selected = scored.slice(0, 10);
          }
          if (!selected.length) selected = scored.slice(0, 10);
        }
        if (!selected.length) throw new Error('В репозитории не найдено подходящих текстовых файлов для чтения.');
        const filesToRead = selected.slice(0, 10);
        await reportProgress('🐙 GitHub: читаю ' + filesToRead.length + ' файлов...');
        const read = await executeGithubReadFiles(env.GITHUB_TOKEN, {
          repository: route.repository, ref: index.commit_sha,
          paths: filesToRead.map(file => file.path)
        }, fileCache, env.DB);
        const sourceFiles = (read.files || []).filter(file => typeof file.content === 'string' && !file.error);
        if (!sourceFiles.length) throw new Error('GitHub не вернул содержимое выбранных файлов.');
        const repositoryContext = packRepositoryFiles(sourceFiles, {
          maxTokens: Math.min(config.repoContextTokens, 20000),
          question: content, repository: route.repository, commitSha: index.commit_sha
        });
        if (!repositoryContext.files.length) throw new Error('Не удалось упаковать исходники для анализа.');

        if (route.mode === 'repo_read') {
          const analysisMessages = [
            { role: 'system', content: buildStageSystemPrompt(user.system_prompt, 'repo_read') },
            { role: 'user', content: repositoryContext.context }
          ];
          answer = await completeOnce(env, modelId, analysisMessages, reportProgress, 'repo_read');
        } else {
          const editMessages = [
            { role: 'system', content: buildStageSystemPrompt(user.system_prompt, 'repo_edit') },
            { role: 'user', content: repositoryContext.context }
          ];
          const proposed = await completeOnce(env, modelId, editMessages, reportProgress, 'repo_edit');
          let jsonText = proposed.answer.trim();
          if (jsonText.startsWith(fence)) {
            jsonText = jsonText.slice(fence.length).trim();
            if (jsonText.toLowerCase().startsWith('json')) jsonText = jsonText.slice(4).trim();
            if (jsonText.endsWith(fence)) jsonText = jsonText.slice(0, -fence.length).trim();
          }
          const parsed = JSON.parse(jsonText.slice(jsonText.indexOf('{'), jsonText.lastIndexOf('}') + 1));
          if (!Array.isArray(parsed.files) || !parsed.files.length || parsed.files.length > 40) throw new Error('Модель вернула пустой или слишком большой план изменений.');
          const contents = new Map(sourceFiles.map(file => [file.path, file.content]));
          const changes = [];
          for (const filePlan of parsed.files) {
            const path = String(filePlan.path || '');
            if (!contents.has(path)) throw new Error('План содержит путь, который не был прочитан: ' + path);
            let nextContent;
            if (Array.isArray(filePlan.edits)) {
              nextContent = contents.get(path);
              for (const edit of filePlan.edits) {
                if (typeof edit?.old !== 'string' || typeof edit?.new !== 'string' || !edit.old) throw new Error('Некорректный edit для ' + path);
                const occurrences = nextContent.split(edit.old).length - 1;
                if (occurrences !== 1) throw new Error('Текст для замены в ' + path + ' найден ' + occurrences + ' раз; требуется ровно одно совпадение.');
                nextContent = nextContent.replace(edit.old, edit.new);
              }
            } else if (typeof filePlan.content === 'string') nextContent = filePlan.content;
            else throw new Error('Для ' + path + ' нужны edits или content.');
            changes.push({ path, content: nextContent });
          }
          const patchText = changes.map(change => {
            const before = contents.get(change.path).split('\n');
            const after = change.content.split('\n');
            let prefix = 0;
            while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
            let suffix = 0;
            while (suffix < before.length - prefix && suffix < after.length - prefix
              && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
            const beforeEnd = before.length - suffix;
            const afterEnd = after.length - suffix;
            const start = Math.max(0, prefix - 3);
            const endBefore = Math.min(before.length, beforeEnd + 3);
            const endAfter = Math.min(after.length, afterEnd + 3);
            const removed = before.slice(start, endBefore);
            const added = after.slice(start, endAfter);
            return [
              '--- a/' + change.path, '+++ b/' + change.path,
              '@@ -' + (start + 1) + ',' + removed.length + ' +' + (start + 1) + ',' + added.length + ' @@',
              ...before.slice(start, prefix).map(line => ' ' + line),
              ...before.slice(prefix, beforeEnd).map(line => '-' + line),
              ...after.slice(prefix, afterEnd).map(line => '+' + line),
              ...before.slice(beforeEnd, endBefore).map(line => ' ' + line)
            ].join('\n');
          }).join('\n\n');
          const planId = crypto.randomUUID();
          const branchName = 'bot/' + planId.slice(0, 8);
          const summary = String(parsed.summary || 'Предложение изменений').slice(0, 1200);
          const commitMessage = String(parsed.commit_message || 'Apply requested repository changes').slice(0, 180);
          const prTitle = String(parsed.pr_title || commitMessage).slice(0, 240);
          const prBody = String(parsed.pr_body || summary).slice(0, 5000);
          await env.DB.prepare(
            "INSERT INTO github_edit_plans (id, telegram_user_id, conversation_id, repository, base_ref, base_sha, branch_name, commit_message, pr_title, pr_body, summary, diff_text, files_json, status, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', datetime('now', '+30 minutes'))"
          ).bind(planId, user.telegram_user_id, conversation.id, route.repository, route.ref || 'main',
            index.commit_sha, branchName, commitMessage, prTitle, prBody, summary, patchText,
            JSON.stringify(changes)).run();
          answer = {
            answer: '🧩 Предложение изменений подготовлено. Ничего не записано в GitHub.\n\n' + summary +
              '\n\nФайлов: ' + changes.length + '\nБазовый commit: ' + index.commit_sha.slice(0, 12) +
              '\n\nDiff (первые 120 строк каждого файла):\n' + patchText +
              '\n\nПлан действует 30 минут. Создание PR произойдёт только после подтверждения.',
            usage: proposed.usage,
            model: proposed.model,
            pendingPlanId: planId
          };
        }
      }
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

    if (answer.usage.estimated) {
      console.warn(JSON.stringify({ mode: route.mode, stage: 'billing', estimated: true, prompt_tokens: answer.usage.promptTokens, completion_tokens: answer.usage.completionTokens }));
    }
    const finalText = answer.answer + '\n\n— ' + (answer.model || conversation.model_id || user.selected_model || 'REG.RU AI') +
      '\nТокены: ' + answer.usage.promptTokens + ' / ' + answer.usage.completionTokens +
      (answer.usage.estimated ? ' (оценка)' : '') +
      '\nПримерная стоимость: ' + (estimatedCost === null ? 'тариф модели не найден' : formatRub(estimatedCost));
    if (answer.pendingPlanId) {
      const markup = { inline_keyboard: [
        [{ text: 'Создать PR', callback_data: 'githubplan:create:' + answer.pendingPlanId }],
        [{ text: 'Отмена', callback_data: 'githubplan:cancel:' + answer.pendingPlanId }]
      ] };
      if (statusMessage && finalText.length < 3800) {
        const revision = Number(user.ui_revision || 0) + 1;
        await env.DB.prepare('UPDATE users SET ui_revision = ?, ui_message_id = ?, ui_chat_id = ? WHERE telegram_user_id = ?')
          .bind(revision, statusMessage.message_id, String(chat), user.telegram_user_id).run();
        user.ui_revision = revision;
        user.ui_message_id = statusMessage.message_id;
        user.ui_chat_id = String(chat);
        await editText(env.TELEGRAM_BOT_TOKEN, chat, statusMessage.message_id, finalText, {
          reply_markup: versionedReplyMarkup(markup, revision)
        });
      } else {
        await presentUi(env, chat, user, finalText, { reply_markup: markup });
      }
    } else if (statusMessage && finalText.length < 3800) {
      await editText(env.TELEGRAM_BOT_TOKEN, chat, statusMessage.message_id, finalText);
    } else {
      await sendText(env.TELEGRAM_BOT_TOKEN, chat, finalText);
      if (statusMessage) await deleteMessage(env.TELEGRAM_BOT_TOKEN, chat, statusMessage.message_id).catch(() => {});
    }
    answerSent = true;
  } catch (error) {
    if (answerSent) return;
    const detail = String(error?.message || error || 'Неизвестная ошибка').slice(0, 1800);
    console.error('Agent request failed:', error?.stack || detail);
    const failure = '❌ Не удалось обработать запрос.\n\n' + detail;
    try {
      await setStatus(failure);
    } catch {
      await sendText(env.TELEGRAM_BOT_TOKEN, chat, failure);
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
  if (user.pending_action === 'github_repo_draft') {
    if (cmd === 'cancel') {
      await env.DB.prepare("UPDATE users SET pending_action = '' WHERE telegram_user_id = ?").bind(user.telegram_user_id).run();
      user.pending_action = '';
      return showNewConversation(env, chat, user);
    }
    if (typeof msg.text !== 'string' || cmd) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Отправь название и необязательное описание обычным текстом: name | description. Для отмены — /cancel.');
    const [rawName, ...descriptionParts] = raw.split('|');
    const name = String(rawName || '').trim();
    const description = descriptionParts.join('|').trim();
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name) || name === '.' || name === '..') {
      return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Название должно содержать 1–100 символов: латинские буквы, цифры, дефис, точку или подчёркивание.');
    }
    if (description.length > 350) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Описание слишком длинное. Максимум 350 символов.');
    const draft = JSON.stringify({ name, description });
    await env.DB.prepare('UPDATE users SET pending_action = ? WHERE telegram_user_id = ?').bind(draft, user.telegram_user_id).run();
    user.pending_action = draft;
    return confirmNewRepository(env, chat, user, draft);
  }
  if (user.pending_action === 'system_prompt') {
    if (cmd === 'cancel') {
      await env.DB.prepare("UPDATE users SET pending_action = '' WHERE telegram_user_id = ?")
        .bind(user.telegram_user_id).run();
      user.pending_action = '';
      return showSettings(env, chat, user, 'Ввод системного промпта отменён.');
    }
    if (!cmd) {
      if (typeof msg.text !== 'string') {
        return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Ожидаю текст системного промпта. Пришли его обычным текстовым сообщением или нажми «Отмена».');
      }
      let prompt;
      try {
        prompt = normalizeSystemPrompt(msg.text);
      } catch (error) {
        return sendText(env.TELEGRAM_BOT_TOKEN, chat, '⚠️ ' + String(error?.message || error) + '\n\nОтправь корректный текст или нажми «Отмена».');
      }
      await env.DB.prepare("UPDATE users SET system_prompt = ?, pending_action = '', updated_at = CURRENT_TIMESTAMP WHERE telegram_user_id = ? AND pending_action = 'system_prompt'")
        .bind(prompt, user.telegram_user_id).run();
      user.system_prompt = prompt;
      user.pending_action = '';
      return showSettings(env, chat, user, '✅ Системный промпт сохранён и будет использоваться в следующих запросах.');
    }
    // A slash command exits prompt-entry mode instead of being saved as prompt text.
    await env.DB.prepare("UPDATE users SET pending_action = '' WHERE telegram_user_id = ?")
      .bind(user.telegram_user_id).run();
    user.pending_action = '';
  }
  if (isAgentSystemPromptDocument(raw)) {
    const prompt = normalizeSystemPrompt(raw);
    await env.DB.prepare('UPDATE users SET system_prompt = ? WHERE telegram_user_id = ?')
      .bind(prompt, user.telegram_user_id).run();
    user.system_prompt = prompt;
    return showSettings(env, chat, user, '✅ Системный промпт принят и сохранён. Теперь он применяется к этапам анализа и подготовки правок.');
  }
  if (['start', 'menu', 'help'].includes(cmd)) return sendMenu(env, chat, user);
  const normalizedText = raw.toLowerCase().replace(/ё/g, 'е').replace(/[.!?…]+$/g, '').replace(/\s+/g, ' ').trim();
  if (cmd === 'new' || ['новый диалог', 'начать новый диалог', 'создать новый диалог', 'начни новый диалог'].includes(normalizedText)) {
    return showNewConversation(env, chat, user);
  }
  if (cmd === 'restart') return confirmRestart(env, chat, user);
  if (cmd === 'models' || cmd === 'model') return showModels(env, chat, user);
  if (cmd === 'usage' || cmd === 'balance') return showUsage(env, chat, user);
  if (cmd === 'history') return showHistory(env, chat, user);
  if (cmd === 'settings') return showSettings(env, chat, user);
  if (cmd === 'github') {
    try {
      const status = await getGithubConnectionStatus(env.GITHUB_TOKEN);
      const scopes = status.scopes ? status.scopes.split(',').map(x => x.trim()).join(', ') : 'список OAuth scopes не применяется или не передан';
      const limit = status.rateLimitRemaining ? '\nОстаток API-лимита: ' + status.rateLimitRemaining : '';
      return presentUi(env, chat, user, '🐙 GitHub подключён\nАккаунт: @' + status.login + '\nТип токена: ' + status.tokenType + '\nРазрешения: ' + scopes + limit, { reply_markup: MENU });
    } catch (error) {
      return presentUi(env, chat, user, '🐙 Не удалось подключиться к GitHub: ' + String(error?.message || error).slice(0, 1400), { reply_markup: MENU });
    }
  }
  if (cmd === 'prompt') {
    const promptText = raw.replace(/^\/prompt\s*/i, '').trim();
    if (!promptText) return sendText(env.TELEGRAM_BOT_TOKEN, chat, 'Отправь /prompt и текст инструкции либо используй кнопку в настройках.\n\nАктивная инструкция:\n' + getActiveSystemPrompt(user.system_prompt));
    let prompt;
    try { prompt = normalizeSystemPrompt(promptText); }
    catch (error) { return sendText(env.TELEGRAM_BOT_TOKEN, chat, String(error?.message || error)); }
    await env.DB.prepare('UPDATE users SET system_prompt = ? WHERE telegram_user_id = ?').bind(prompt, user.telegram_user_id).run();
    user.system_prompt = prompt;
    return showSettings(env, chat, user, '✅ Пользовательская системная инструкция сохранена.');
  }
  if (cmd === 'resetprompt') {
    await env.DB.prepare("UPDATE users SET system_prompt = '' WHERE telegram_user_id = ?").bind(user.telegram_user_id).run();
    user.system_prompt = '';
    return showSettings(env, chat, user, 'Стандартная системная инструкция восстановлена.');
  }
  const conversation = await activeChat(env, user);
  if (!conversation.workspace_type) {
    await env.DB.prepare("UPDATE conversations SET workspace_type = CASE WHEN github_repository IS NOT NULL AND github_repository != '' THEN 'github' ELSE 'chat' END WHERE id = ?").bind(conversation.id).run();
    conversation.workspace_type = conversation.github_repository ? 'github' : 'chat';
  }
  return replyToUser(env, user, chat, msg, conversation.id);
}
async function processQueuedUpdate(env, update) {
  const updateId = Number(update?.update_id);
  if (!Number.isSafeInteger(updateId)) throw new Error('В очереди получено обновление без корректного update_id.');

  const leaseSeconds = 600;
  const claim = await env.DB.prepare(
    "INSERT INTO processed_updates (update_id, status, lease_until) VALUES (?, 'processing', datetime('now', ?)) " +
    "ON CONFLICT(update_id) DO UPDATE SET status = 'processing', lease_until = datetime('now', ?), completed_at = NULL " +
    "WHERE processed_updates.status != 'completed' AND (processed_updates.lease_until IS NULL OR processed_updates.lease_until < CURRENT_TIMESTAMP)"
  ).bind(updateId, '+' + leaseSeconds + ' seconds', '+' + leaseSeconds + ' seconds').run();
  if (Number(claim?.meta?.changes || 0) === 0) return 'duplicate';

  try {
    if (update.callback_query) await handleCallback(env, update.callback_query);
    else if (update.message) await handleMessage(env, update.message);
    await env.DB.prepare(
      "UPDATE processed_updates SET status = 'completed', completed_at = CURRENT_TIMESTAMP, lease_until = NULL WHERE update_id = ?"
    ).bind(updateId).run();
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
      let database = false;
      try { await env.DB.prepare('SELECT 1').first(); database = true; } catch {}
      let telegramWebhook = null;
      if (env.TELEGRAM_BOT_TOKEN) {
        try {
          const response = await fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/getWebhookInfo', {
            signal: AbortSignal.timeout(5000)
          });
          const payload = await response.json();
          if (payload?.ok) {
            const info = payload.result || {};
            telegramWebhook = {
              configured: String(info.url || '').endsWith('/telegram'),
              pendingUpdates: Number(info.pending_update_count || 0),
              lastError: info.last_error_message || null,
              lastErrorDate: info.last_error_date || null
            };
          } else telegramWebhook = { error: 'Telegram getWebhookInfo failed' };
        } catch { telegramWebhook = { error: 'Telegram API is unreachable from Worker' }; }
      }
      const configured = {
        telegramToken: Boolean(env.TELEGRAM_BOT_TOKEN),
        webhookSecret: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
        regcloudApiKey: Boolean(env.REGCLOUD_API_KEY),
        queue: Boolean(env.BOT_UPDATES && typeof env.BOT_UPDATES.send === 'function')
      };
      return json({ status: database ? 'ok' : 'error', database, configured, telegramWebhook }, database ? 200 : 503);
    }
    if (request.method !== 'POST' || url.pathname !== '/telegram') return json({ error: 'Not found' }, 404);
    const supplied = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
    if (!env.TELEGRAM_WEBHOOK_SECRET || !safeEqual(supplied, env.TELEGRAM_WEBHOOK_SECRET)) return json({ error: 'Forbidden' }, 403);
    // Commands such as /start and /id do not depend on REG.RU AI.
    // Keep the webhook alive even when the model API key is temporarily absent.
    if (!env.TELEGRAM_BOT_TOKEN || !env.DB) return json({ error: 'Worker not configured' }, 503);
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
        if (Number(message.attempts || 1) === 1 && chatId && env.TELEGRAM_BOT_TOKEN) {
          const detail = String(error?.message || error || 'Неизвестная ошибка').slice(0, 700);
          await sendText(env.TELEGRAM_BOT_TOKEN, chatId,
            '⚠️ Не удалось обработать обновление. Повторяю попытку.\n\nПричина: ' + detail).catch(() => {});
        }
        if (Number(message.attempts || 0) >= 5 && chatId && env.TELEGRAM_BOT_TOKEN) {
          await sendText(env.TELEGRAM_BOT_TOKEN, chatId,
            '❌ Повторные попытки исчерпаны. Проверь /health Worker и попробуй отправить команду ещё раз.',
            { reply_markup: MENU }).catch(() => {});
        }
        message.retry({ delaySeconds: Math.min(60, Math.max(10, Number(message.attempts || 1) * 10)) });
      }
    }
  }
};