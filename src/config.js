const numberFromEnv = (env, key, fallback, min, max) => {
  const value = Number(env?.[key]);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
};

export function getConfig(env = {}) {
  return {
    maxContextTokens: numberFromEnv(env, 'MAX_CONTEXT_TOKENS', 30000, 1000, 100000),
    maxTaskInputTokens: numberFromEnv(env, 'MAX_TASK_INPUT_TOKENS', 40000, 1000, 150000),
    maxTaskOutputTokens: numberFromEnv(env, 'MAX_TASK_OUTPUT_TOKENS', 12000, 500, 30000),
    maxOutputTokens: numberFromEnv(env, 'MAX_OUTPUT_TOKENS', 8000, 500, 16000),
    maxHistoryMessages: numberFromEnv(env, 'MAX_HISTORY_MESSAGES', 12, 2, 50),
    maxWallTimeMs: numberFromEnv(env, 'MAX_TASK_WALL_TIME_MS', 120000, 10000, 600000),
    smallRepoTokenLimit: numberFromEnv(env, 'SMALL_REPO_TOKEN_LIMIT', 35000, 1000, 100000),
    repoContextTokens: numberFromEnv(env, 'REPO_CONTEXT_TOKENS', 24000, 1000, 60000),
    outputSelectFiles: numberFromEnv(env, 'SELECT_FILES_MAX_TOKENS', 1500, 200, 4000),
    outputFinal: numberFromEnv(env, 'FINAL_MAX_TOKENS', 4000, 500, 10000),
    outputEdit: numberFromEnv(env, 'EDIT_MAX_TOKENS', 6000, 500, 12000)
  };
}
