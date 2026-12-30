import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_SCRIPT = path.join(__dirname, 'localLlamaWorker.js');
const activeManagers = new Set();
let processHooksInstalled = false;

function installGlobalExitHooks() {
  if (processHooksInstalled) return;
  processHooksInstalled = true;
  const cleanupAll = () => {
    for (const mgr of activeManagers) {
      mgr.stop();
    }
  };
  process.once('exit', cleanupAll);
  process.once('SIGINT', () => {
    cleanupAll();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    cleanupAll();
    process.exit(0);
  });
}

/**
 * 本地大模型生命周期与状态管理器（双后端兼容）：
 * 1. 优先使用项目内已安装的 node-llama-cpp 独立推理子进程（localLlamaWorker.js），支持 Intel Arc Vulkan 核显加速与自动 CPU 降级；
 * 2. 若配置/存在独立 llama-server.exe 或外部 Ollama/LM Studio 服务，同样可无缝探测并复用。
 */
export class LocalLlmManager {
  constructor(config) {
    this.config = config;
    this.child = null;
    activeManagers.delete(this);
    this.state = 'stopped'; // stopped | starting | ready | error
    this.device = '未启动';
    this.activeModelPath = config.localLlmModelPath;
    this.lastError = null;
    this.logs = [];
    this.startPromise = null;
    installGlobalExitHooks();
  }

  pushLog(line) {
    const cleaned = String(line || '').trim();
    if (!cleaned) return;
    this.logs.push(cleaned);
    if (this.logs.length > 40) {
      this.logs = this.logs.slice(-40);
    }
    const devMatch = cleaned.match(/推理设备：(.+)$/);
    if (devMatch) {
      this.device = devMatch[1].trim();
    }
  }

  hasNodeLlamaCpp() {
    const pkgPath = path.resolve(__dirname, '..', '..', 'node_modules', 'node-llama-cpp', 'package.json');
    return fs.existsSync(pkgPath);
  }

  hasExternalBinary() {
    return Boolean(this.config.localLlmBinary && fs.existsSync(this.config.localLlmBinary));
  }

  scanAvailableModels() {
    const dir = this.config.localLlmModelsDir;
    if (!dir || !fs.existsSync(dir)) return [];
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith('.gguf'))
        .map((f) => {
          const full = path.join(dir, f);
          const stat = fs.statSync(full);
          return {
            name: path.basename(f, '.gguf'),
            fileName: f,
            path: full,
            sizeGB: Number((stat.size / 1024 ** 3).toFixed(2))
          };
        });
    } catch {
      return [];
    }
  }

  getHealthEndpoint() {
    return this.config.localLlmBaseUrl.replace(/\/v1\/?$/, '') + '/health';
  }

  async probeHealth(timeoutMs = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(this.getHealthEndpoint(), { signal: controller.signal });
      const text = await res.text().catch(() => '');
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      if (res.ok && (!json || json.status === 'ok')) {
        return { reachable: true, ready: true, loading: false, raw: json || text };
      }
      if (res.status === 503 || json?.error?.message?.includes('Loading') || json?.status === 'loading model') {
        return { reachable: true, ready: false, loading: true, raw: json || text };
      }
      return { reachable: true, ready: false, loading: false, raw: json || text };
    } catch {
      return { reachable: false, ready: false, loading: false, raw: null };
    } finally {
      clearTimeout(timer);
    }
  }

  async getStatus() {
    const hasNodeRuntime = this.hasNodeLlamaCpp();
    const hasBin = this.hasExternalBinary();
    const binaryExists = hasNodeRuntime || hasBin;
    const runtimeType = hasNodeRuntime ? 'node-llama-cpp (内置 Vulkan/CPU)' : hasBin ? 'llama-server.exe' : '未安装';

    const modelPath = this.activeModelPath || this.config.localLlmModelPath;
    const modelExists = fs.existsSync(modelPath);
    const modelSizeGB = modelExists
      ? Number((fs.statSync(modelPath).size / 1024 ** 3).toFixed(2))
      : 0;
    const availableModels = this.scanAvailableModels();

    const health = await this.probeHealth(1200);
    let state = this.state;
    if (health.ready) {
      state = 'ready';
      this.state = 'ready';
      this.lastError = null;
      if (health.raw?.device) {
        this.device = health.raw.device;
      } else if (!this.child && this.device === '未启动') {
        this.device = '外部本地推理服务';
      }
    } else if (health.loading) {
      state = 'starting';
      this.state = 'starting';
    } else if (!this.child && state !== 'error') {
      state = 'stopped';
      this.state = 'stopped';
    }

    return {
      state,
      ready: state === 'ready',
      managedByApp: Boolean(this.child && !this.child.killed),
      baseUrl: this.config.localLlmBaseUrl,
      port: this.config.localLlmPort,
      modelName: path.basename(modelPath, path.extname(modelPath)),
      modelPath,
      modelExists,
      modelSizeGB,
      runtimeType,
      binaryPath: hasNodeRuntime ? WORKER_SCRIPT : this.config.localLlmBinary,
      binaryExists,
      availableModels,
      device: this.device,
      ctxSize: this.config.localLlmCtxSize,
      enableThinking: this.config.localLlmEnableThinking,
      lastError: this.lastError,
      logs: this.logs.slice(-15)
    };
  }

  spawnLocalWorker(modelPath, gpuLayers) {
    let child;
    if (this.hasNodeLlamaCpp()) {
      const gpuArg = gpuLayers > 0 ? 'vulkan' : 'false';
      const args = [
        WORKER_SCRIPT,
        '--model',
        modelPath,
        '--port',
        String(this.config.localLlmPort),
        '--gpu',
        gpuArg,
        '--ctx',
        String(this.config.localLlmCtxSize),
        '--threads',
        String(this.config.localLlmThreads)
      ];
      this.device = gpuLayers > 0 ? 'Intel Arc 核显 (Vulkan 初始化中)' : 'CPU 推理模式';
      this.pushLog(`启动内置推理进程: node localLlamaWorker.js --gpu ${gpuArg} --ctx ${this.config.localLlmCtxSize}`);
      child = spawn(process.execPath, args, {
        cwd: path.resolve(__dirname, '..', '..'),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } else {
      const args = [
        '-m',
        modelPath,
        '--host',
        '127.0.0.1',
        '--port',
        String(this.config.localLlmPort),
        '-ngl',
        String(gpuLayers),
        '-c',
        String(this.config.localLlmCtxSize),
        '-t',
        String(this.config.localLlmThreads)
      ];
      this.device = gpuLayers > 0 ? 'Intel Arc 核显 (Vulkan)' : 'CPU 推理模式';
      this.pushLog(`启动外部 llama-server: ${args.join(' ')}`);
      child = spawn(this.config.localLlmBinary, args, {
        cwd: path.dirname(this.config.localLlmBinary),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    }

    const handleStream = (chunk) => {
      for (const line of chunk.toString('utf-8').split(/\r?\n/)) {
        this.pushLog(line);
      }
    };
    child.stdout.on('data', handleStream);
    child.stderr.on('data', handleStream);
    return child;
  }

  async waitForReady(child, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    let exitedCode = null;
    child.once('exit', (code) => {
      exitedCode = code;
    });

    while (Date.now() < deadline) {
      if (exitedCode !== null) {
        return { ok: false, exitedCode };
      }
      const health = await this.probeHealth(1500);
      if (health.ready) {
        return { ok: true, exitedCode: null };
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { ok: false, timedOut: true };
  }

  async start({ modelName = null, gpuLayers = null } = {}) {
    const existing = await this.probeHealth(1000);
    if (existing.ready) {
      this.state = 'ready';
      return this.getStatus();
    }

    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this._startInternal({ modelName, gpuLayers }).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async _startInternal({ modelName, gpuLayers }) {
    if (!this.hasNodeLlamaCpp() && !this.hasExternalBinary()) {
      this.state = 'error';
      this.lastError = '未安装本地推理引擎（请先运行 npm install 安装 node-llama-cpp）';
      throw new Error(this.lastError);
    }

    let targetModelPath = this.config.localLlmModelPath;
    if (modelName) {
      const found = this.scanAvailableModels().find(
        (m) => m.name === modelName || m.fileName === modelName
      );
      if (found) targetModelPath = found.path;
    }

    if (!fs.existsSync(targetModelPath)) {
      this.state = 'error';
      this.lastError = `未找到本地模型文件：${targetModelPath}`;
      throw new Error(this.lastError);
    }

    this.activeModelPath = targetModelPath;
    this.logs = [];
    this.lastError = null;
    this.state = 'starting';

    const requestedLayers = gpuLayers !== null && gpuLayers !== undefined
      ? Number(gpuLayers)
      : this.config.localLlmGpuLayers;

    let child = this.spawnLocalWorker(targetModelPath, requestedLayers);
    this.child = child;
    activeManagers.add(this);
    child.once('exit', (code) => {
      if (this.child === child) {
        this.child = null;
        if (this.state === 'ready') this.state = 'stopped';
        else if (code !== 0) this.state = 'error';
      }
    });

    let waitResult = await this.waitForReady(child, 120000);

    // 若开启 Vulkan 核显卸载失败，自动降级为纯 CPU 推理
    if (!waitResult.ok && !waitResult.timedOut && requestedLayers > 0) {
      this.pushLog(`Vulkan 核显模式退出（code=${waitResult.exitedCode}），自动降级为 CPU 推理模式重试...`);
      child = this.spawnLocalWorker(targetModelPath, 0);
      this.child = child;
      child.once('exit', (code) => {
        if (this.child === child) {
          this.child = null;
          if (this.state === 'ready') this.state = 'stopped';
          else if (code !== 0) this.state = 'error';
        }
      });
      waitResult = await this.waitForReady(child, 120000);
    }

    if (!waitResult.ok) {
      this.stop();
      this.state = 'error';
      this.lastError = waitResult.timedOut
        ? '本地模型加载超时（超过 120 秒），请检查系统可用内存是否充足'
        : `本地推理服务启动失败（退出码 ${waitResult.exitedCode}）：${this.logs.slice(-3).join(' | ')}`;
      throw new Error(this.lastError);
    }

    this.state = 'ready';
    this.lastError = null;
    return this.getStatus();
  }

  stop() {
    if (this.child && !this.child.killed) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
    }
    this.child = null;
    activeManagers.delete(this);
    this.state = 'stopped';
    this.device = '未启动';
    return { stopped: true };
  }
}
