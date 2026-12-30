import http from 'node:http';
import path from 'node:path';
import { getLlama, LlamaChatSession } from 'node-llama-cpp';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'true';
      args[key] = val;
    }
  }
  return args;
}

const opts = parseArgs(process.argv.slice(2));
const modelPath = opts.model;
const port = Number(opts.port || 8081);
const gpuOpt = opts.gpu === 'false' || opts.gpu === '0' ? false : opts.gpu || 'auto';
const ctxSize = Number(opts.ctx || 4096);
const threads = Number(opts.threads || 8);

if (!modelPath) {
  console.error('[localLlamaWorker] 缺少 --model 参数');
  process.exit(1);
}

const modelName = path.basename(modelPath, path.extname(modelPath));
let ready = false;
let loadError = null;
let deviceLabel = '加载中';
let llama = null;
let model = null;
let context = null;
let jsonGrammar = null;
let activeQueue = Promise.resolve();

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c.toString('utf-8');
    });
    req.on('end', () => {
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

async function runInference(body, signal) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
  const userMsgs = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');
  const disableThinking = body?.chat_template_kwargs?.enable_thinking === false;
  const wantJson = body?.response_format?.type === 'json_object';
  const temperature = typeof body.temperature === 'number' ? body.temperature : 0.1;
  const maxTokens = Number(body.max_tokens || 1200);

  // Qwen3 关闭思考模式指令，避免消耗大量 <think> token
  const effectiveSystem = disableThinking && !systemMsg.includes('/no_think')
    ? `${systemMsg}\n/no_think`
    : systemMsg;

  if (signal?.aborted) {
    throw Object.assign(new Error('客户端已断开，跳过过期推理请求'), { code: 'CLIENT_ABORTED' });
  }

  const sequence = context.getSequence();
  const session = new LlamaChatSession({
    contextSequence: sequence,
    systemPrompt: effectiveSystem || undefined
  });

  let generatedTokens = 0;
  const startMs = Date.now();
  try {
    const content = await session.prompt(userMsgs, {
      temperature,
      maxTokens,
      signal,
      grammar: wantJson ? jsonGrammar : undefined,
      onTextChunk: () => {
        generatedTokens += 1;
      }
    });
    const elapsedSec = Math.max(0.05, (Date.now() - startMs) / 1000);
    const estPromptTokens = Math.ceil((effectiveSystem.length + userMsgs.length) * 0.7);
    const estCompletionTokens = Math.max(generatedTokens, Math.ceil(content.length * 0.7));
    const speed = Number((estCompletionTokens / elapsedSec).toFixed(1));

    return {
      id: `chatcmpl-local-${Date.now()}`,
      object: 'chat.completion',
      model: modelName,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop'
        }
      ],
      usage: {
        prompt_tokens: estPromptTokens,
        completion_tokens: estCompletionTokens,
        total_tokens: estPromptTokens + estCompletionTokens
      },
      timings: {
        predicted_per_second: speed,
        inference_ms: Date.now() - startMs
      }
    };
  } finally {
    session.dispose({ disposeSequence: true });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && url.pathname === '/health') {
      if (loadError) {
        return sendJson(res, 500, { status: 'error', error: loadError });
      }
      if (!ready) {
        return sendJson(res, 503, { status: 'loading model', device: deviceLabel });
      }
      return sendJson(res, 200, { status: 'ok', model: modelName, device: deviceLabel });
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      if (!ready) {
        return sendJson(res, 503, { error: { message: 'Loading model, please wait' } });
      }
      const body = await readJson(req);
      // R14: 监听客户端断开/超时，跳过排队中的过期请求并传入取消信号释放上下文
      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      req.on('aborted', onClose);
      res.on('close', onClose);

      const enqueuedAt = Date.now();
      try {
        const result = await new Promise((resolve, reject) => {
          activeQueue = activeQueue
            .catch(() => undefined)
            .then(async () => {
              if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
                throw Object.assign(new Error('客户端已断开，跳过过期排队推理'), { code: 'CLIENT_ABORTED' });
              }
              const queueWaitMs = Date.now() - enqueuedAt;
              const out = await runInference(body, abortController.signal);
              out.timings.queue_wait_ms = queueWaitMs;
              return out;
            })
            .then(resolve, reject);
        });
        if (!res.writableEnded && !res.destroyed) {
          return sendJson(res, 200, result);
        }
        return;
      } catch (err) {
        if (err?.code === 'CLIENT_ABORTED' || abortController.signal.aborted) {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(499);
            res.end();
          }
          return;
        }
        throw err;
      } finally {
        req.off('aborted', onClose);
        res.off('close', onClose);
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('[localLlamaWorker] 请求错误:', err.message);
    sendJson(res, 500, { error: { message: err.message } });
  }
});

async function bootstrap() {
  server.listen(port, '127.0.0.1', () => {
    console.log(`[localLlamaWorker] HTTP 监听 127.0.0.1:${port}，开始加载模型 ${modelName}...`);
  });

  try {
    console.log(`[localLlamaWorker] 初始化 node-llama-cpp（gpu=${String(gpuOpt)}）...`);
    llama = await getLlama({ gpu: gpuOpt });
    const gpuName = llama.gpu ? String(llama.gpu) : 'CPU';
    let deviceNames = [];
    try {
      deviceNames = await llama.getGpuDeviceNames();
    } catch {
      deviceNames = [];
    }
    deviceLabel = llama.gpu
      ? `${deviceNames[0] || 'GPU'} (${gpuName.toUpperCase()})`
      : 'CPU 推理模式';
    console.log(`[localLlamaWorker] 推理设备：${deviceLabel}`);

    model = await llama.loadModel({
      modelPath,
      gpuLayers: gpuOpt === false ? 0 : undefined
    });
    console.log(`[localLlamaWorker] 模型加载完成，创建上下文（ctx=${ctxSize}, threads=${threads}）...`);

    context = await model.createContext({
      contextSize: ctxSize,
      threads
    });
    jsonGrammar = await llama.getGrammarFor('json');
    ready = true;
    console.log(`[localLlamaWorker] 模型 ${modelName} 已就绪！`);
  } catch (err) {
    loadError = err?.message || String(err);
    console.error('[localLlamaWorker] 加载失败:', loadError);
    process.exit(1);
  }
}

bootstrap();
