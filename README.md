# REG.AI Telegram Bot

Личный Telegram-клиент для REG.RU AI Models на Cloudflare Workers, D1 и Queues.

## Архитектура

Принцип GitHub-интеграции: **код ведёт, модель думает**.

- `src/router.js` определяет chat, repo_list, repo_read и repo_edit без LLM.
- Обычный chat не получает GitHub-инструкции и GitHub tools; выполняется один обычный запрос к модели.
- repo_list использует GitHub REST API без вызова модели.
- repo_read разрешает ref в commit SHA, получает индекс дерева и использует D1-кэш. Для маленьких репозиториев читает текстовые файлы, для больших просит модель выбрать до 10 путей, затем читает их одним GraphQL-запросом. Контекст ограничивается по токенам; модель может запросить дополнительные диапазоны строк через `NEED: path:start-end`.
- repo_edit готовит план изменений и unified diff. **До нажатия «Создать PR» GitHub не получает write-запросов.** После подтверждения создаётся отдельная ветка от исходного commit SHA и Draft Pull Request. План привязан к пользователю и диалогу, действует 30 минут и может быть отменён.
- Сборка контекста выполняется `src/chat-context.js`: текущий вопрос сохраняется целиком, история добавляется целыми парами user/assistant, исходный массив не мутируется.
- `src/token-budget.js` оценивает кириллицу консервативнее латиницы и ограничивает фактически отправляемый контекст.
- LLM-слой пока реализован в `src/llm.js`. Запросы к модели не содержат native tools, `role:tool` или XML-вызовов.
- Тексты загруженных документов хранятся отдельно в `conversation_files` и подмешиваются к запросу только при релевантном вопросе.
- Очередь обрабатывает один update за раз; `processed_updates` использует уникальный Telegram `update_id` и 10-минутный lease.

## Возможности

- Каталог моделей REG.RU `/v1/models` с кэшем на 5 минут и дедупликацией запросов.
- Диалоги через OpenAI-совместимый `/v1/chat/completions`.
- Отдельные диалоги, история, переключение и удаление.
- TXT, Markdown, CSV, JSON, исходный код, DOCX и PDF с текстовым слоем.
- Встроенный системный промпт для анализа GitHub; его можно заменить кнопкой в настройках или отправкой многоэтапной инструкции обычным сообщением, задать через `/prompt текст` и вернуть через `/resetprompt`.
- Статистика запросов, prompt/completion tokens и оценочная стоимость по каталогу тарифов.
- GitHub: список репозиториев, чтение и анализ исходников, подготовка изменений и Draft PR после подтверждения.
- Доступ только Telegram ID из `ALLOWED_USER_IDS`.

Важно: публичный API REG.RU не документирует чтение денежного баланса. Кнопка расходов показывает учёт токенов, накопленный ботом, а не банковский баланс.

## Secrets и конфигурация

Secrets Cloudflare Worker:
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `REGCLOUD_API_KEY`
- `ALLOWED_USER_IDS`
- `GITHUB_TOKEN` — токен GitHub. Для анализа достаточно read-доступа; для PR нужны права на запись Contents и Pull Requests.
- `REASONING_EFFORT` — необязательный уровень reasoning, если он поддерживается провайдером.

Лимиты в `src/config.js` можно переопределять env:

| Переменная | По умолчанию | Назначение |
|---|---:|---|
| `MAX_CONTEXT_TOKENS` | 30 000 | Контекст истории |
| `MAX_TASK_INPUT_TOKENS` | 40 000 | Суммарный входной бюджет repo-задачи |
| `MAX_TASK_OUTPUT_TOKENS` | 12 000 | Выходной бюджет задачи |
| `MAX_OUTPUT_TOKENS` | 8 000 | Верхний предел генерации одного вызова |
| `MAX_HISTORY_MESSAGES` | 12 | Сообщения истории |
| `MAX_TASK_WALL_TIME_MS` | 120 000 | Предельное время задачи |
| `SMALL_REPO_TOKEN_LIMIT` | 35 000 | Порог маленького репозитория |
| `REPO_CONTEXT_TOKENS` | 24 000 | Бюджет исходников repo_read |
| `SELECT_FILES_MAX_TOKENS` | 1 500 | Выбор файлов |
| `FINAL_MAX_TOKENS` | 4 000 | Финальный ответ |
| `EDIT_MAX_TOKENS` | 6 000 | repo_edit |

Если провайдер не возвращает usage, токены оцениваются по символам: кириллица /2.5, остальное /4. В логах такие оценки помечаются `estimated: true`.

## D1 и деплой

Создай D1 database `tlgbot-db`, укажи её ID в `wrangler.toml`. Миграции находятся в `migrations/`; каждому новому SQL-файлу присваивается следующий свободный номер.

Секреты GitHub Actions:
- `CLOUDFLARE_API_TOKEN` — Workers Scripts: Edit, D1: Edit и Queues: Edit.
- `CLOUDFLARE_ACCOUNT_ID`.

Каждый push в `main` запускает validate и deploy. Validate проверяет синтаксис, Wrangler dry-run и unit tests. Deploy проверяет очередь, применяет D1 migrations и публикует Worker.

## Разработка

Требуется Node.js 24 или новее.

```bash
npm install
npm test
npx wrangler dev
```

Проверка сборки:

```bash
npx wrangler deploy --dry-run
```

Просмотр логов:

```bash
npx wrangler tail
```

В логах смотри `mode`, `stage`, `model`, `prompt_tokens`, `completion_tokens`, `reasoning_tokens`, `ms`, `finish_reason` и `estimated`. Для repo-read также пишутся число выбранных/упакованных файлов и оценка входного бюджета.

## Команды

| Команда | Действие |
|---|---|
| `/start`, `/menu` | Главное меню |
| `/id` | Telegram ID |
| `/models` | Выбор модели |
| `/new` | Новый диалог |
| `/github` | Проверка GitHub-подключения |
| `/history` | История диалогов |
| `/settings` | Настройки |
| `/usage` | Статистика токенов |
| `/prompt текст` | Системная инструкция |
| `/resetprompt` | Сброс инструкции |
| `/cancel` | Отменить ожидание ввода системного промпта |

## Файлы и ограничения

Лимит файла — 10 МБ. PDF ограничен 80 страницами, DOCX — 5 МБ, извлечённый текст — 30 000 символов. Сканированные PDF без текстового слоя и изображения пока не поддерживаются; OCR и vision не подключены.

На бесплатном Cloudflare Workers CPU budget ограничен 10 мс на запрос. Извлечение крупных PDF/DOCX может превысить его. Для больших документов используй отдельный сервис извлечения текста или тариф с большим CPU budget.

## Безопасность

- Не коммить Telegram token, REG.RU API key, GitHub token, webhook secret или Cloudflare API token.
- Webhook проверяет `X-Telegram-Bot-Api-Secret-Token`.
- Команды и диалоги доступны только ID из `ALLOWED_USER_IDS`.
- GitHub-запросы разрешены только к `api.github.com`.
- Не выполняются удаления репозиториев/веток, изменение секретов, прав и security-настроек.
- До callback «Создать PR» GitHub write-запросы не выполняются.
- Диалоги и сохранённый текст файлов находятся в D1.

## Очередь

Webhook помещает update в Cloudflare Queue `tlgbot-updates` и сразу возвращает подтверждение. Consumer использует `max_batch_size = 1`, `max_concurrency = 1`, до пяти попыток и DLQ `tlgbot-updates-dlq`. Lease в `processed_updates` позволяет повторно захватить зависшую задачу после 10 минут.
