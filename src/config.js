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

/**
 * 严格规范化整数配置并限制在 [min, max] 区间内（R07：修正与超时重试硬上限均为 0..1，小数/非数字回退默认值）
 */
export function parseBoundedInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null) return fallback;
  const str = String(raw).trim();
  if (!str) return fallback;
  const num = Number(str);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, num));
}

export function getConfig(env = process.env) {
  const llmApiKey = (env.LLM_API_KEY || '').trim();
  const localLlmPort = parseBoundedInt(env.LOCAL_LLM_PORT, 8081, 1, 65535);
  const localLlmModelPath = resolveFromRoot(env.LOCAL_LLM_MODEL_PATH, 'models/Qwen3-8B-Q4_K_M.gguf');
  const localLlmBinary = resolveFromRoot(env.LOCAL_LLM_BINARY, 'runtime/llama-cpp/llama-server.exe');
  const localLlmModelName = path.basename(localLlmModelPath, path.extname(localLlmModelPath));

  return {
    port: parseBoundedInt(env.PORT, 3000, 1, 65535),
    defaultEngine: (env.LLM_ENGINE || 'auto').trim(),

    // 云端 OpenAI 兼容 API 配置
    llmApiKey,
    llmBaseUrl: (env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    llmModel: env.LLM_MODEL || 'gpt-4o-mini',
    llmTimeoutMs: parseBoundedInt(env.LLM_TIMEOUT_MS, 15000, 1000, 300000),

    // 本地 GGUF 大模型配置（Qwen3-8B-Q4_K_M + node-llama-cpp）
    localLlmPort,
    localLlmBaseUrl: (env.LOCAL_LLM_BASE_URL || `http://127.0.0.1:${localLlmPort}/v1`).replace(/\/+$/, ''),
    localLlmModelsDir: path.join(ROOT_DIR, 'models'),
    localLlmModelPath,
    localLlmModelName,
    localLlmBinary,
    localLlmGpuLayers: parseBoundedInt(env.LOCAL_LLM_GPU_LAYERS, 99, 0, 999),
    localLlmCtxSize: parseBoundedInt(env.LOCAL_LLM_CTX_SIZE, 6144, 512, 32768),
    localLlmThreads: parseBoundedInt(env.LOCAL_LLM_THREADS, 8, 1, 64),
    localLlmTimeoutMs: parseBoundedInt(env.LOCAL_LLM_TIMEOUT_MS, 150000, 1000, 300000),
    localLlmEnableThinking: env.LOCAL_LLM_ENABLE_THINKING === 'true',

    // 严格遵守课程要求硬上限：修正上限与全局超时重试上限均限定为 0..1
    maxRepairAttempts: parseBoundedInt(env.MAX_REPAIR_ATTEMPTS, 1, 0, 1),
    maxTimeoutRetries: parseBoundedInt(env.MAX_TIMEOUT_RETRIES, 1, 0, 1),

    mode: llmApiKey ? 'live-llm' : 'demo-mock',
    dataDir: path.join(ROOT_DIR, 'data'),
    runsFile: path.join(ROOT_DIR, 'data', 'runs.json'),
    publicDir: path.join(ROOT_DIR, 'public')
  };
}
