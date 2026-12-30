import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    const val = line.slice(eqIndex + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();

function resolveFromRoot(p, fallbackRel) {
  const target = (p || fallbackRel).trim();
  return path.isAbsolute(target) ? target : path.resolve(ROOT_DIR, target);
}

export function getConfig() {
  const llmApiKey = (process.env.LLM_API_KEY || '').trim();
  const localLlmPort = Number(process.env.LOCAL_LLM_PORT || 8081);
  const localLlmModelPath = resolveFromRoot(process.env.LOCAL_LLM_MODEL_PATH, 'models/Qwen3-8B-Q4_K_M.gguf');
  const localLlmBinary = resolveFromRoot(process.env.LOCAL_LLM_BINARY, 'runtime/llama-cpp/llama-server.exe');
  const localLlmModelName = path.basename(localLlmModelPath, path.extname(localLlmModelPath));

  return {
    port: Number(process.env.PORT || 3000),
    defaultEngine: (process.env.LLM_ENGINE || 'auto').trim(),

    // 云端 OpenAI 兼容 API 配置
    llmApiKey,
    llmBaseUrl: (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    llmModel: process.env.LLM_MODEL || 'gpt-4o-mini',
    llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS || 15000),

    // 本地 GGUF 大模型配置（Qwen3-8B-Q4_K_M + llama.cpp）
    localLlmPort,
    localLlmBaseUrl: (process.env.LOCAL_LLM_BASE_URL || `http://127.0.0.1:${localLlmPort}/v1`).replace(/\/+$/, ''),
    localLlmModelsDir: path.join(ROOT_DIR, 'models'),
    localLlmModelPath,
    localLlmModelName,
    localLlmBinary,
    localLlmGpuLayers: Number(process.env.LOCAL_LLM_GPU_LAYERS ?? 99),
    localLlmCtxSize: Number(process.env.LOCAL_LLM_CTX_SIZE || 4096),
    localLlmThreads: Number(process.env.LOCAL_LLM_THREADS || 8),
    localLlmTimeoutMs: Number(process.env.LOCAL_LLM_TIMEOUT_MS || 90000),
    localLlmEnableThinking: process.env.LOCAL_LLM_ENABLE_THINKING === 'true',

    // 重试硬上限
    maxRepairAttempts: Math.max(0, Math.min(2, Number(process.env.MAX_REPAIR_ATTEMPTS ?? 1))),
    maxTimeoutRetries: Math.max(0, Math.min(2, Number(process.env.MAX_TIMEOUT_RETRIES ?? 1))),

    mode: llmApiKey ? 'live-llm' : 'demo-mock',
    dataDir: path.join(ROOT_DIR, 'data'),
    runsFile: path.join(ROOT_DIR, 'data', 'runs.json'),
    publicDir: path.join(ROOT_DIR, 'public')
  };
}
