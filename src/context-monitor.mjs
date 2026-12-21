import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  enabled: true,
  compactPct: 65,
  newChatPct: 85,
  maxCompactions: 2,
  budgetCap: 256000, // 0 = use full native model context window
  chatNotice: true,
  language: 'auto', // auto | en | zh
  maskTitles: false,
  includeSubagents: false,
  cooldownSec: 180
};

const _transcriptCache = new Map();

export function getDataDir() {
  if (process.env.ANTIGRAVITY_CONTEXT_GUARD_DIR) {
    return path.resolve(process.env.ANTIGRAVITY_CONTEXT_GUARD_DIR);
  }
  if (process.env.PLUGIN_DATA) {
    return path.resolve(process.env.PLUGIN_DATA);
  }
  return path.join(os.homedir(), '.antigravity-context-guard');
}

export function getConfigPath() {
  return path.join(getDataDir(), 'config.json');
}

function getSnapshotsPath() {
  return path.join(getDataDir(), 'sessions.json');
}

function getAlertStatePath() {
  return path.join(getDataDir(), 'alert-state.json');
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    for (let i = 0; i < 4; i++) {
      try {
        fs.renameSync(tmp, filePath);
        return true;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && i < 3) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1));
          continue;
        }
        try { fs.unlinkSync(tmp); } catch {}
        return false;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_CONFIG.enabled;
  const rawCompact = Number(src.compactPct);
  const compactPct = Number.isFinite(rawCompact)
    ? Math.max(20, Math.min(95, Math.round(rawCompact)))
    : DEFAULT_CONFIG.compactPct;
  const rawNewChat = Number(src.newChatPct);
  const newChatPct = Number.isFinite(rawNewChat)
    ? Math.max(Math.min(compactPct + 5, 98), Math.min(99, Math.round(rawNewChat)))
    : Math.max(compactPct + 5, DEFAULT_CONFIG.newChatPct);
  const rawMaxComp = Number(src.maxCompactions);
  const maxCompactions = Number.isFinite(rawMaxComp)
    ? Math.max(1, Math.min(10, Math.round(rawMaxComp)))
    : DEFAULT_CONFIG.maxCompactions;
  const rawCap = Number(src.budgetCap);
  const budgetCap = Number.isFinite(rawCap)
    ? (rawCap <= 0 ? 0 : Math.max(32000, Math.min(2_000_000, Math.round(rawCap))))
    : DEFAULT_CONFIG.budgetCap;
  const chatNotice = src.chatNotice !== undefined ? Boolean(src.chatNotice) : DEFAULT_CONFIG.chatNotice;
  const maskTitles = src.maskTitles !== undefined ? Boolean(src.maskTitles) : DEFAULT_CONFIG.maskTitles;
  const includeSubagents = src.includeSubagents !== undefined ? Boolean(src.includeSubagents) : DEFAULT_CONFIG.includeSubagents;
  const rawLang = String(src.language || 'auto').trim().toLowerCase();
  const language = (rawLang === 'zh' || rawLang === 'en' || rawLang === 'auto') ? rawLang : 'auto';
  const rawCooldown = Number(src.cooldownSec);
  const cooldownSec = Number.isFinite(rawCooldown)
    ? Math.max(15, Math.min(3600, Math.round(rawCooldown)))
    : DEFAULT_CONFIG.cooldownSec;

  return {
    enabled,
    compactPct,
    newChatPct,
    maxCompactions,
    budgetCap,
    chatNotice,
    language,
    maskTitles,
    includeSubagents,
    cooldownSec
  };
}

export function readConfig() {
  return normalizeConfig(readJsonSafe(getConfigPath(), {}));
}

export function writeConfig(patch = {}) {
  const cur = readConfig();
  const next = normalizeConfig({ ...cur, ...(patch && typeof patch === 'object' ? patch : {}) });
  writeJsonAtomic(getConfigPath(), next);
  return next;
}

export function detectEffectiveLanguage(cfg = null) {
  const lang = String(cfg?.language || 'auto').toLowerCase();
  if (lang === 'zh' || lang === 'en') return lang;
  try {
    const envLang = String(process.env.LANG || process.env.LC_ALL || Intl.DateTimeFormat().resolvedOptions().locale || '').toLowerCase();
    if (envLang.startsWith('zh')) return 'zh';
  } catch {}
  return 'en';
}

export function formatTokens(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 1 : 2).replace(/\.?0+$/, '')}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(num >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(Math.round(num));
}

export function getModelContextWindow(modelName) {
  const m = String(modelName || '').trim().toLowerCase();
  if (!m || m === 'auto') return 1_000_000;
  if (/gemini[-_\s]?(4|3|2\.5|2\.0|1\.5)|\b(neon|carbon|hydrogen|orchestrator)\b/.test(m)) {
    return 1_000_000;
  }
  if (/claude/.test(m)) {
    return /1m|1000k/.test(m) ? 1_000_000 : 200_000;
  }
  if (/gpt-5|codex/.test(m)) return 400_000;
  if (/\bo[134](-|$)/.test(m)) return 200_000;
  if (/gpt-4|deepseek|qwen|glm|kimi|llama/.test(m)) return 128_000;
  return 200_000;
}

export function resolveEffectiveLimit(modelName, cfg) {
  const modelWindow = getModelContextWindow(modelName);
  const cap = Number(cfg?.budgetCap ?? DEFAULT_CONFIG.budgetCap);
  const contextLimit = cap > 0 ? Math.min(modelWindow, cap) : modelWindow;
  return {
    modelWindow,
    contextLimit,
    isCapped: contextLimit < modelWindow
  };
}

export function cleanUserTitle(rawText, maxLen = 48) {
  let s = String(rawText || '');
  if (!s) return '';
  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]) {
    s = reqMatch[1];
  }
  s = s
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function isLikelyCompactionStep(obj) {
  const t = String(obj?.type || '').toUpperCase();
  if (t.includes('COMPACT') || t.includes('CHECKPOINT') || t.includes('CONVERSATION_SUMMARY')) {
    return true;
  }
  const src = String(obj?.source || '').toUpperCase();
  if (src === 'SYSTEM' && typeof obj?.content === 'string') {
    if (/(conversation compacted|checkpoint summary|compacted conversation|context compacted)/i.test(obj.content)) {
      return true;
    }
  }
  return false;
}

function downsampleHistory(points, maxPoints = 24) {
  if (!Array.isArray(points) || points.length <= maxPoints) return points || [];
  const result = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.round(i * step);
    result.push(points[idx]);
  }
  return result;
}

export function evaluateContextAdvice(metrics, rawCfg = {}) {
  const cfg = normalizeConfig(rawCfg);
  const contextTokens = Math.max(0, Number(metrics?.contextTokens || 0));
  const model = String(metrics?.model || 'auto');
  const compactionCount = Math.max(0, Number(metrics?.compactionCount || 0));
  const userTurns = Math.max(0, Number(metrics?.userTurns || 0));
  const modelCalls = Math.max(0, Number(metrics?.modelCalls || 0));
  const avgGrowth = Math.max(0, Number(metrics?.avgTokensPerCall || 0));
  const { modelWindow, contextLimit, isCapped } = resolveEffectiveLimit(model, cfg);

  const contextPct = contextLimit > 0 ? Math.min(999, Math.round((contextTokens / contextLimit) * 100)) : 0;
  const nativePct = modelWindow > 0 ? Math.min(999, Math.round((contextTokens / modelWindow) * 100)) : 0;
  const compactThresholdTokens = Math.round(contextLimit * (cfg.compactPct / 100));
  const newChatThresholdTokens = Math.round(contextLimit * (cfg.newChatPct / 100));
  const watchPct = Math.max(25, cfg.compactPct - 15);

  const estimatedCallsToCompact = avgGrowth > 500 && contextTokens < compactThresholdTokens
    ? Math.max(1, Math.ceil((compactThresholdTokens - contextTokens) / avgGrowth))
    : 0;
  const estimatedCallsToNewChat = avgGrowth > 500 && contextTokens < newChatThresholdTokens
    ? Math.max(1, Math.ceil((newChatThresholdTokens - contextTokens) / avgGrowth))
    : 0;

  const tokStr = formatTokens(contextTokens);
  const limStr = formatTokens(contextLimit);
  const nativeStr = formatTokens(modelWindow);

  let level = 'ok';
  let severity = 0;
  let action = 'none';
  let adviceZh = `上下文 ${contextPct}% (${tokStr})`;
  let adviceEn = `Context ${contextPct}% (${tokStr})`;
  let reasonZh = `上下文健康（${tokStr} / ${limStr}${isCapped ? ` 建议上限，原生窗口 ${nativeStr}` : ''}），可继续对话。`;
  let reasonEn = `Context is healthy (${tokStr} / ${limStr}${isCapped ? ` working cap, ${nativeStr} native window` : ''}).`;

  const multiCompactOverload = compactionCount >= cfg.maxCompactions && contextPct >= Math.max(35, cfg.compactPct - 15);
  const nativeCritical = nativePct >= 82;

  if (contextPct >= cfg.newChatPct || multiCompactOverload || nativeCritical) {
    level = 'new_chat';
    severity = 3;
    action = 'new_chat';
    if (multiCompactOverload && contextPct < cfg.newChatPct && !nativeCritical) {
      adviceZh = `已压缩 ${compactionCount} 次 · 建议开新对话`;
      adviceEn = `${compactionCount} compactions · Start new chat`;
      reasonZh = `该会话已连续压缩 ${compactionCount} 次且上下文再次回升至 ${contextPct}%（${tokStr}）。多次压缩会导致早期约束和细节衰减，建议总结进展后开启新对话。`;
      reasonEn = `Compacted ${compactionCount} times and back up to ${contextPct}% (${tokStr}). Starting a fresh chat preserves precision better than compacting again.`;
    } else {
      adviceZh = `上下文 ${contextPct}% (${tokStr}) · 建议开新对话`;
      adviceEn = `Context ${contextPct}% (${tokStr}) · Start new chat`;
      reasonZh = `上下文已达 ${contextPct}%（${tokStr} / ${limStr}），继续对话会明显增加延迟并稀释注意力。若当前阶段告一段落或准备切换任务，建议直接开启新对话；若必须留在当前线程，请先执行 /compact。`;
      reasonEn = `Context reached ${contextPct}% (${tokStr} / ${limStr}). Start a new conversation for peak focus and speed, or run /compact if you must continue in this thread.`;
    }
  } else if (contextPct >= cfg.compactPct) {
    level = 'compact';
    severity = 2;
    action = 'compact';
    adviceZh = `上下文 ${contextPct}% (${tokStr}) · 建议 /compact`;
    adviceEn = `Context ${contextPct}% (${tokStr}) · Suggest /compact`;
    reasonZh = `上下文已达 ${contextPct}%（${tokStr} / ${limStr}，共 ${modelCalls} 次模型调用）。建议输入 /compact 压缩早期探索日志，释放空间并保持聚焦。`;
    reasonEn = `Context reached ${contextPct}% (${tokStr} / ${limStr} across ${modelCalls} model calls). Run /compact to condense earlier logs and reclaim headroom.`;
  } else if (contextPct >= watchPct || (compactionCount >= cfg.maxCompactions && contextTokens > 0)) {
    level = 'watch';
    severity = 1;
    action = 'none';
    adviceZh = `上下文 ${contextPct}% (${tokStr}) · 接近压缩线`;
    adviceEn = `Context ${contextPct}% (${tokStr}) · Rising`;
    reasonZh = compactionCount >= cfg.maxCompactions
      ? `该会话已压缩 ${compactionCount} 次（当前 ${contextPct}%），切换到下一个子任务时建议开新对话。`
      : `当前上下文 ${contextPct}%（${tokStr} / ${limStr}），接近 ${cfg.compactPct}% 压缩提醒线${estimatedCallsToCompact > 0 ? `（按当前增速预计约 ${estimatedCallsToCompact} 轮调用后触发）` : ''}。`;
    reasonEn = compactionCount >= cfg.maxCompactions
      ? `Already compacted ${compactionCount} times (${contextPct}%). Prefer a fresh chat for the next subtask.`
      : `Context at ${contextPct}% (${tokStr} / ${limStr}), approaching ${cfg.compactPct}% compact threshold${estimatedCallsToCompact > 0 ? ` (~${estimatedCallsToCompact} calls away at current pace)` : ''}.`;
  }

  return {
    ...metrics,
    model,
    contextTokens,
    contextLimit,
    modelWindow,
    isCapped,
    contextPct,
    nativePct,
    compactionCount,
    userTurns,
    modelCalls,
    estimatedCallsToCompact,
    estimatedCallsToNewChat,
    level,
    severity,
    action,
    adviceZh,
    adviceEn,
    reasonZh,
    reasonEn,
    compactPctThreshold: cfg.compactPct,
    newChatPctThreshold: cfg.newChatPct,
    maxCompactionsThreshold: cfg.maxCompactions,
    handoffPromptZh: '请用简洁的 Markdown 总结当前会话的核心目标、已完成改动（含关键文件路径与验证结果）、遗留问题及下一步行动清单，方便我粘贴到新对话无缝继续。',
    handoffPromptEn: 'Summarize this conversation concisely in Markdown: core goal, completed changes (with key file paths and verification status), open issues, and next steps so I can resume cleanly in a new conversation.'
  };
}

export function extractConversationIdFromPath(p) {
  if (!p) return '';
  const norm = String(p).replace(/\\/g, '/');
  const m = norm.match(/\/brain\/([^/]+)\//i);
  return m ? m[1] : '';
}

export function analyzeTranscriptFile(transcriptPath, options = {}) {
  const cfg = normalizeConfig(options.config || readConfig());
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;

  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;

  const cached = _transcriptCache.get(transcriptPath);
  let parsed = null;
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    parsed = cached.parsed;
  } else {
    let raw = '';
    try {
      raw = fs.readFileSync(transcriptPath, 'utf8');
    } catch {
      return null;
    }

    const lines = raw.split('\n');
    let firstUserTitle = '';
    let lastUserTitle = '';
    let model = '';
    let contextTokens = 0;
    let prevContextTokens = 0;
    let deltaTokens = 0;
    let maxSpikeTokens = 0;
    let peakContextTokens = 0;
    let lastInputTokens = 0;
    let lastCacheReadTokens = 0;
    let lastOutputTokens = 0;
    let totalOutputTokens = 0;
    let positiveDeltaSum = 0;
    let positiveDeltaCount = 0;
    let userTurns = 0;
    let modelCalls = 0;
    let stepCount = 0;
    let compactionCount = 0;
    let lastCompactionAt = '';
    let pendingExplicitCompaction = false;
    let createdAt = '';
    let updatedAt = '';
    let isSubagent = false;
    const rawHistory = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.length < 10) continue;
      const hasPlanner = line.includes('"PLANNER_RESPONSE"');
      const hasUser = line.includes('"USER_INPUT"');
      const hasCompact = line.includes('COMPACT') || line.includes('CHECKPOINT') || line.includes('SUMMARY');
      if (!hasPlanner && !hasUser && !hasCompact && i < lines.length - 2) {
        continue;
      }

      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;

      if (typeof obj.step_index === 'number' && obj.step_index + 1 > stepCount) {
        stepCount = obj.step_index + 1;
      }
      if (obj.created_at) {
        if (!createdAt) createdAt = String(obj.created_at);
        updatedAt = String(obj.created_at);
      }

      if (isLikelyCompactionStep(obj)) {
        compactionCount++;
        lastCompactionAt = obj.created_at ? String(obj.created_at) : updatedAt;
        pendingExplicitCompaction = true;
        continue;
      }

      if (obj.type === 'USER_INPUT') {
        userTurns++;
        const rawContent = String(obj.content || '');
        if (userTurns === 1 && /^(you are a subagent|subagent task)/i.test(rawContent.trim())) {
          isSubagent = true;
        }
        const cleaned = cleanUserTitle(rawContent, 48);
        if (cleaned) {
          if (!firstUserTitle) firstUserTitle = cleaned;
          lastUserTitle = cleaned;
        }
        continue;
      }

      if (obj.type === 'PLANNER_RESPONSE') {
        modelCalls++;
        if (obj.model) model = String(obj.model);
        const inp = Math.max(0, Number(obj.input_tokens || 0));
        const cache = Math.max(0, Number(obj.cache_read_tokens || 0));
        const out = Math.max(0, Number(obj.output_tokens || 0));
        if (out > 0) {
          lastOutputTokens = out;
          totalOutputTokens += out;
        }
        const totalCtx = inp + cache;
        if (totalCtx > 0) {
          let compactedHere = pendingExplicitCompaction;
          if (contextTokens >= 40_000 && totalCtx <= contextTokens * 0.65 && (contextTokens - totalCtx) >= 20_000) {
            if (!pendingExplicitCompaction) {
              compactionCount++;
              lastCompactionAt = obj.created_at ? String(obj.created_at) : updatedAt;
            }
            compactedHere = true;
          }
          pendingExplicitCompaction = false;

          prevContextTokens = contextTokens;
          deltaTokens = prevContextTokens > 0 ? (totalCtx - prevContextTokens) : 0;
          if (deltaTokens > 0) {
            positiveDeltaSum += deltaTokens;
            positiveDeltaCount++;
            if (deltaTokens > maxSpikeTokens) maxSpikeTokens = deltaTokens;
          }
          contextTokens = totalCtx;
          lastInputTokens = inp;
          lastCacheReadTokens = cache;
          if (totalCtx > peakContextTokens) peakContextTokens = totalCtx;
          rawHistory.push({
            step: typeof obj.step_index === 'number' ? obj.step_index : modelCalls,
            tokens: totalCtx,
            compacted: compactedHere
          });
        }
      }
    }

    parsed = {
      firstUserTitle,
      lastUserTitle,
      model,
      contextTokens,
      prevContextTokens,
      deltaTokens,
      maxSpikeTokens,
      avgTokensPerCall: positiveDeltaCount > 0 ? Math.round(positiveDeltaSum / positiveDeltaCount) : 0,
      peakContextTokens,
      lastInputTokens,
      lastCacheReadTokens,
      lastOutputTokens,
      totalOutputTokens,
      cacheHitRatio: contextTokens > 0 ? Math.round((lastCacheReadTokens / contextTokens) * 100) : 0,
      userTurns,
      modelCalls,
      stepCount: stepCount || lines.length,
      compactionCount,
      lastCompactionAt,
      history: downsampleHistory(rawHistory, 24),
      createdAt: createdAt || stat.birthtime.toISOString(),
      updatedAt: updatedAt || stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
      transcriptSizeBytes: stat.size,
      isSubagent
    };

    if (_transcriptCache.size > 150) {
      const oldestKey = _transcriptCache.keys().next().value;
      if (oldestKey) _transcriptCache.delete(oldestKey);
    }
    _transcriptCache.set(transcriptPath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  }

  const convId = options.conversationId || extractConversationIdFromPath(transcriptPath);
  const rawTitle = cleanUserTitle(options.fallbackTitle || '', 48) || parsed.firstUserTitle || parsed.lastUserTitle || (convId ? convId.slice(0, 8) : 'Session');
  const title = cfg.maskTitles ? `Session #${(convId || 'unknown').slice(0, 8)}` : rawTitle;
  const model = parsed.model || options.fallbackModel || 'auto';

  return evaluateContextAdvice({
    ...parsed,
    conversationId: convId,
    title,
    model,
    transcriptPath
  }, cfg);
}

export function getAntigravityBrainRoots(extraRoots = []) {
  const home = os.homedir();
  const candidates = [
    ...(Array.isArray(extraRoots) ? extraRoots : []),
    process.env.ANTIGRAVITY_APP_DATA_DIR ? path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'brain') : '',
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    path.join(home, '.gemini', 'antigravity-ide', 'brain')
  ].filter(Boolean);

  const roots = [];
  const seen = new Set();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        roots.push(resolved);
      }
    } catch {}
  }
  return roots;
}

export function findTranscriptPath(payload = {}) {
  const candidates = [];
  if (payload.transcriptPath) candidates.push(String(payload.transcriptPath));
  if (payload.artifactDirectoryPath) {
    candidates.push(path.join(String(payload.artifactDirectoryPath), '.system_generated', 'logs', 'transcript.jsonl'));
  }
  const cid = String(payload.conversationId || '').trim();
  if (cid && cid !== 'default' && cid !== 'preview') {
    for (const root of getAntigravityBrainRoots()) {
      candidates.push(path.join(root, cid, '.system_generated', 'logs', 'transcript.jsonl'));
    }
  }
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {}
  }
  return '';
}

export function analyzeHookPayload(payload = {}, rawCfg = null) {
  const cfg = normalizeConfig(rawCfg || readConfig());
  const tp = findTranscriptPath(payload);
  if (!tp) return null;
  const fallbackTitle = cleanUserTitle(payload.lastUserInput || payload.taskTitle || payload.title || '', 48);
  return analyzeTranscriptFile(tp, {
    conversationId: payload.conversationId || '',
    fallbackModel: payload.modelName || '',
    fallbackTitle,
    config: cfg
  });
}

export function recordSessionSnapshot(metrics, liveState = '') {
  if (!metrics || !metrics.conversationId || metrics.conversationId === 'default' || metrics.conversationId === 'preview') return;
  const store = readJsonSafe(getSnapshotsPath(), { sessions: {} });
  if (!store.sessions || typeof store.sessions !== 'object') store.sessions = {};
  store.sessions[metrics.conversationId] = {
    conversationId: metrics.conversationId,
    title: metrics.title || '',
    model: metrics.model || '',
    contextTokens: metrics.contextTokens || 0,
    contextLimit: metrics.contextLimit || 0,
    modelWindow: metrics.modelWindow || 0,
    contextPct: metrics.contextPct || 0,
    nativePct: metrics.nativePct || 0,
    level: metrics.level || 'ok',
    compactionCount: metrics.compactionCount || 0,
    userTurns: metrics.userTurns || 0,
    modelCalls: metrics.modelCalls || 0,
    cacheHitRatio: metrics.cacheHitRatio || 0,
    deltaTokens: metrics.deltaTokens || 0,
    avgTokensPerCall: metrics.avgTokensPerCall || 0,
    maxSpikeTokens: metrics.maxSpikeTokens || 0,
    history: Array.isArray(metrics.history) ? metrics.history : [],
    isSubagent: Boolean(metrics.isSubagent),
    state: liveState || metrics.state || 'idle',
    transcriptPath: metrics.transcriptPath || '',
    updatedAt: metrics.updatedAt || new Date().toISOString()
  };

  const entries = Object.entries(store.sessions)
    .sort((a, b) => Date.parse(b[1]?.updatedAt || 0) - Date.parse(a[1]?.updatedAt || 0))
    .slice(0, 50);
  store.sessions = Object.fromEntries(entries);
  store.updatedAt = new Date().toISOString();
  writeJsonAtomic(getSnapshotsPath(), store);
}

export function shouldEmitAlert(conversationId, level, compactionCount, rawCfg = {}, channel = 'chat') {
  if (!conversationId || conversationId === 'default' || conversationId === 'preview') return false;
  const cfg = normalizeConfig(rawCfg);
  if (!cfg.enabled) return false;

  const state = readJsonSafe(getAlertStatePath(), {});
  const key = `${channel}:${conversationId}`;
  const prev = state[key] || null;
  const now = Date.now();
  const rank = { ok: 0, watch: 1, compact: 2, new_chat: 3 };
  const curRank = rank[level] || 0;

  if (curRank < 2) {
    if (prev) {
      delete state[key];
      writeJsonAtomic(getAlertStatePath(), state);
    }
    return false;
  }

  const prevRank = prev ? (rank[prev.level] || 0) : 0;
  const prevComp = prev ? Number(prev.compactionCount || 0) : -1;
  const prevAt = prev ? Number(prev.at || 0) : 0;
  const escalated = curRank > prevRank || compactionCount > prevComp;

  let trigger = false;
  if (!prev || escalated) {
    trigger = true;
  } else if (channel !== 'chat' && (now - prevAt) >= cfg.cooldownSec * 1000) {
    trigger = true;
  }

  if (trigger) {
    state[key] = { level, compactionCount, at: now };
    const cutoff = now - 7 * 24 * 3600 * 1000;
    for (const [k, v] of Object.entries(state)) {
      if (!v || Number(v.at || 0) < cutoff) delete state[k];
    }
    writeJsonAtomic(getAlertStatePath(), state);
  }
  return trigger;
}

export function buildChatNoticeMarkdown(metrics, lang = 'en') {
  if (!metrics) return '';
  const isZh = lang === 'zh';
  const tok = formatTokens(metrics.contextTokens);
  const lim = formatTokens(metrics.contextLimit);
  const win = formatTokens(metrics.modelWindow);
  const isNewChat = metrics.level === 'new_chat';

  if (isZh) {
    if (isNewChat) {
      return `> [!WARNING]\n> **Context Guard 提醒：建议开启新对话**\n> 当前会话上下文已达 **${metrics.contextPct}%**（\`${tok}\` / 建议上限 \`${lim}\`，原生窗口 \`${win}\`；已压缩 \`${metrics.compactionCount}\` 次，共 \`${metrics.modelCalls}\` 轮调用）。\n> ${metrics.reasonZh}\n> **建议操作**：先总结当前进展再**开启新对话**；若需暂留当前线程，请先输入 \`/compact\`。`;
    }
    return `> [!TIP]\n> **Context Guard 提醒：建议执行 \`/compact\` 压缩对话**\n> 当前会话上下文已达 **${metrics.contextPct}%**（\`${tok}\` / 建议上限 \`${lim}\`，原生窗口 \`${win}\`；缓存命中率 \`${metrics.cacheHitRatio}%\`）。\n> **建议操作**：输入 \`/compact\` 压缩早期历史，或输入 \`/compact 你的下一条指令\` 压缩并继续。`;
  }

  if (isNewChat) {
    return `> [!WARNING]\n> **Context Guard: Consider Starting a New Conversation**\n> Context reached **${metrics.contextPct}%** (\`${tok}\` / \`${lim}\` budget, \`${win}\` native window; \`${metrics.compactionCount}\` compaction(s), \`${metrics.modelCalls}\` calls).\n> ${metrics.reasonEn}`;
  }
  return `> [!TIP]\n> **Context Guard: Suggest Running \`/compact\`**\n> Context reached **${metrics.contextPct}%** (\`${tok}\` / \`${lim}\` budget, \`${win}\` native window; \`${metrics.cacheHitRatio}%\` cache hit).\n> Run \`/compact\` to condense earlier turns, or \`/compact <next instruction>\` to compact and continue.`;
}

export function scanAllSessions(rawCfg = null, options = {}) {
  const cfg = normalizeConfig(rawCfg || readConfig());
  const maxSessions = Math.max(1, Math.min(100, Number(options.maxSessions || 30)));
  const includeSubagents = options.includeSubagents !== undefined ? Boolean(options.includeSubagents) : cfg.includeSubagents;
  const sortBy = String(options.sortBy || 'recent').toLowerCase(); // recent | usage

  const persisted = readJsonSafe(getSnapshotsPath(), { sessions: {} });
  const persistedMap = persisted.sessions && typeof persisted.sessions === 'object' ? persisted.sessions : {};

  const discovered = new Map();
  for (const brainRoot of getAntigravityBrainRoots(options.brainRoots)) {
    let entries = [];
    try {
      entries = fs.readdirSync(brainRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const cid = ent.name;
      const tp = path.join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        if (!fs.existsSync(tp)) continue;
        stat = fs.statSync(tp);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size === 0) continue;
      const prev = discovered.get(cid);
      if (!prev || stat.mtimeMs > prev.mtimeMs) {
        discovered.set(cid, { cid, tp, mtimeMs: stat.mtimeMs });
      }
    }
  }

  const topCandidates = Array.from(discovered.values())
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, Math.max(maxSessions * 2, 40));

  const sessionsById = new Map();
  for (const item of topCandidates) {
    const snap = persistedMap[item.cid];
    const analyzed = analyzeTranscriptFile(item.tp, {
      conversationId: item.cid,
      fallbackTitle: snap?.title || '',
      config: cfg
    });
    if (!analyzed) continue;
    if (analyzed.contextTokens <= 0 && analyzed.modelCalls <= 0) continue;
    if (!includeSubagents && analyzed.isSubagent) continue;

    // Infer running state if hook updated it within the last 3 minutes
    const snapAgeMs = snap?.updatedAt ? (Date.now() - Date.parse(snap.updatedAt)) : Infinity;
    analyzed.state = (snap?.state === 'running' && snapAgeMs < 180_000) ? 'running' : (snap?.state === 'blocked' && snapAgeMs < 300_000 ? 'blocked' : 'idle');
    sessionsById.set(item.cid, analyzed);
  }

  // Merge any persisted hook sessions not found during disk scan
  for (const snap of Object.values(persistedMap)) {
    const cid = snap?.conversationId || '';
    if (!cid || sessionsById.has(cid)) continue;
    if (!includeSubagents && snap.isSubagent) continue;
    const tok = Number(snap.contextTokens || 0);
    if (tok <= 0) continue;
    const reEval = evaluateContextAdvice({
      ...snap,
      title: cfg.maskTitles ? `Session #${cid.slice(0, 8)}` : (snap.title || cid.slice(0, 8)),
      mtimeMs: Date.parse(snap.updatedAt || 0) || 0
    }, cfg);
    sessionsById.set(cid, reEval);
  }

  const sessions = Array.from(sessionsById.values())
    .sort((a, b) => {
      if (sortBy === 'usage') {
        if (b.severity !== a.severity) return b.severity - a.severity;
        if (b.contextPct !== a.contextPct) return b.contextPct - a.contextPct;
      }
      return (b.mtimeMs || Date.parse(b.updatedAt || 0)) - (a.mtimeMs || Date.parse(a.updatedAt || 0));
    })
    .slice(0, maxSessions);

  let criticalCount = 0;
  let compactCount = 0;
  let watchCount = 0;
  let healthyCount = 0;
  let highestPct = 0;
  let sumPct = 0;
  let topAlert = null;

  for (const s of sessions) {
    if (s.level === 'new_chat') criticalCount++;
    else if (s.level === 'compact') compactCount++;
    else if (s.level === 'watch') watchCount++;
    else healthyCount++;

    if (s.contextPct > highestPct) highestPct = s.contextPct;
    sumPct += s.contextPct;

    if (s.severity >= 2) {
      if (!topAlert || s.severity > topAlert.severity || (s.severity === topAlert.severity && s.contextPct > topAlert.contextPct)) {
        topAlert = s;
      }
    }
  }

  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    effectiveLanguage: detectEffectiveLanguage(cfg),
    config: cfg,
    summary: {
      totalSessions: sessions.length,
      criticalCount,
      compactCount,
      watchCount,
      healthyCount,
      highestPct,
      avgPct: sessions.length > 0 ? Math.round(sumPct / sessions.length) : 0,
      budgetCap: cfg.budgetCap,
      topAlert: topAlert ? {
        conversationId: topAlert.conversationId,
        title: topAlert.title,
        level: topAlert.level,
        contextPct: topAlert.contextPct,
        contextTokens: topAlert.contextTokens,
        adviceZh: topAlert.adviceZh,
        adviceEn: topAlert.adviceEn
      } : null
    },
    sessions
  };
}
