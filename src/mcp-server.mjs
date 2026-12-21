import {
  analyzeTranscriptFile,
  detectEffectiveLanguage,
  findTranscriptPath,
  formatTokens,
  readConfig,
  scanAllSessions,
  writeConfig
} from './context-monitor.mjs';

const TOOLS = [
  {
    name: 'context_guard_status',
    title: 'Context Guard: All Sessions Status',
    description: 'Inspect live context window usage, cache hit ratio, and compaction count across all local Antigravity sessions, highlighting which conversations should run /compact or start a new conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        maxSessions: { type: 'number', description: 'Maximum sessions to return (default 20, max 100)' },
        alertsOnly: { type: 'boolean', description: 'Only return sessions that need /compact or a new chat' },
        sortBy: { type: 'string', enum: ['recent', 'usage'], description: 'Sort order: recent (default) or usage' },
        includeSubagents: { type: 'boolean', description: 'Include subagent transcripts (default false)' }
      }
    }
  },
  {
    name: 'context_guard_session',
    title: 'Context Guard: Single Session Deep Dive',
    description: 'Get detailed context breakdown for a specific conversation (or the current conversation if conversationId is omitted), including token growth curve, largest spike, cache hit ratio, compaction history, and /compact vs. new-chat advice.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Target conversation ID (defaults to current conversation)' }
      }
    }
  },
  {
    name: 'context_guard_config',
    title: 'Context Guard: View or Update Policy',
    description: 'Read or update Context Guard thresholds and reminder settings (working context budget cap, /compact threshold %, new-chat threshold %, max compactions, zero-token chat notices, privacy title masking).',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Master toggle for context monitoring' },
        budgetCap: { type: 'number', description: 'Working context cap in tokens (0 = native model window; default 256000)' },
        compactPct: { type: 'number', description: 'Suggest /compact threshold percentage (20-95, default 65)' },
        newChatPct: { type: 'number', description: 'Suggest new chat threshold percentage (30-99, default 85)' },
        maxCompactions: { type: 'number', description: 'Recommend new chat after this many compactions (1-10, default 2)' },
        chatNotice: { type: 'boolean', description: 'Emit zero-token inline Markdown reminder in chat when crossing thresholds' },
        maskTitles: { type: 'boolean', description: 'Mask user prompt snippets in titles for privacy' },
        language: { type: 'string', enum: ['auto', 'en', 'zh'], description: 'Preferred reminder language' }
      }
    }
  }
];

let useContentLengthFraming = null;

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const bytes = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function formatStatusReport(result, alertsOnly = false) {
  const isZh = result.effectiveLanguage === 'zh';
  const sum = result.summary || {};
  const list = alertsOnly
    ? (result.sessions || []).filter((s) => s.level === 'compact' || s.level === 'new_chat')
    : (result.sessions || []);

  const lines = [
    isZh
      ? `Context Guard 概览：已监控 ${sum.totalSessions || 0} 个会话（建议新开: ${sum.criticalCount || 0}，建议压缩: ${sum.compactCount || 0}，健康: ${sum.healthyCount || 0}，最高占用: ${sum.highestPct || 0}%）`
      : `Context Guard Overview: ${sum.totalSessions || 0} session(s) (New Chat: ${sum.criticalCount || 0}, Compact: ${sum.compactCount || 0}, Healthy: ${sum.healthyCount || 0}, Peak: ${sum.highestPct || 0}%)`
  ];

  for (const s of list.slice(0, 15)) {
    const icon = s.level === 'new_chat' ? '🔴' : (s.level === 'compact' ? '🟡' : (s.level === 'watch' ? '🔵' : '🟢'));
    const advice = isZh ? s.adviceZh : s.adviceEn;
    lines.push(`${icon} [${s.contextPct}% | ${formatTokens(s.contextTokens)}/${formatTokens(s.contextLimit)}] ${s.title} (${s.model}, cache ${s.cacheHitRatio}%, compact ${s.compactionCount}x) — ${advice}`);
  }
  if (list.length === 0) {
    lines.push(isZh ? '没有匹配的会话记录。' : 'No matching sessions found.');
  }
  return lines.join('\n');
}

function formatSessionDetail(session, lang) {
  const isZh = lang === 'zh';
  const tok = formatTokens(session.contextTokens);
  const lim = formatTokens(session.contextLimit);
  const win = formatTokens(session.modelWindow);
  if (isZh) {
    return [
      `会话：${session.title} (${session.conversationId})`,
      `模型：${session.model}（原生窗口 ${win}，原生占比 ${session.nativePct}%）`,
      `当前占用：${tok} / ${lim}（${session.contextPct}%）· 状态：${session.adviceZh}`,
      `统计：${session.modelCalls} 次模型调用 · ${session.userTurns} 轮用户输入 · 缓存命中 ${session.cacheHitRatio}% · 已压缩 ${session.compactionCount} 次 · 单步最大涨幅 +${formatTokens(session.maxSpikeTokens)}`,
      `建议说明：${session.reasonZh}`
    ].join('\n');
  }
  return [
    `Session: ${session.title} (${session.conversationId})`,
    `Model: ${session.model} (native window ${win}, ${session.nativePct}%)`,
    `Usage: ${tok} / ${lim} (${session.contextPct}%) · Status: ${session.adviceEn}`,
    `Metrics: ${session.modelCalls} calls · ${session.userTurns} turns · ${session.cacheHitRatio}% cache hit · ${session.compactionCount} compaction(s) · peak jump +${formatTokens(session.maxSpikeTokens)}`,
    `Advice: ${session.reasonEn}`
  ].join('\n');
}

async function handleRpc(req) {
  const { id, method, params } = req || {};
  if (!method || id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'antigravity-context-guard', version: '1.0.0' }
        }
      });
    } else if (method === 'ping') {
      sendMessage({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'tools/list') {
      sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};

      if (name === 'context_guard_status') {
        const res = scanAllSessions(readConfig(), {
          maxSessions: Number(args.maxSessions || 20),
          sortBy: args.sortBy || 'recent',
          includeSubagents: args.includeSubagents
        });
        const filtered = args.alertsOnly
          ? { ...res, sessions: res.sessions.filter((s) => s.level === 'compact' || s.level === 'new_chat') }
          : res;
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: formatStatusReport(res, Boolean(args.alertsOnly)) }],
            structuredContent: filtered
          }
        });
        return;
      }

      if (name === 'context_guard_session') {
        const cfg = readConfig();
        const lang = detectEffectiveLanguage(cfg);
        const targetId = String(args.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
        let session = null;
        if (targetId) {
          const tp = findTranscriptPath({ conversationId: targetId });
          if (tp) session = analyzeTranscriptFile(tp, { conversationId: targetId, config: cfg });
        }
        if (!session) {
          const all = scanAllSessions(cfg, { maxSessions: 10 });
          session = (targetId ? all.sessions.find((s) => s.conversationId === targetId) : null) || all.sessions[0] || null;
        }
        if (!session) {
          sendMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: lang === 'zh' ? '未找到指定会话的上下文记录。' : 'No transcript found for the requested session.' }],
              structuredContent: { ok: false, error: 'not_found' }
            }
          });
          return;
        }
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: formatSessionDetail(session, lang) }],
            structuredContent: { ok: true, session }
          }
        });
        return;
      }

      if (name === 'context_guard_config') {
        const hasPatch = Object.keys(args).length > 0;
        const cfg = hasPatch ? writeConfig(args) : readConfig();
        const lang = detectEffectiveLanguage(cfg);
        const txt = lang === 'zh'
          ? `Context Guard 配置${hasPatch ? '已更新' : ''}：监控=${cfg.enabled ? '开' : '关'}，建议上限=${cfg.budgetCap > 0 ? formatTokens(cfg.budgetCap) : '模型原生'}，压缩线=${cfg.compactPct}%，新对话线=${cfg.newChatPct}%，最大压缩次数=${cfg.maxCompactions}，对话内零Token提醒=${cfg.chatNotice ? '开' : '关'}`
          : `Context Guard config${hasPatch ? ' updated' : ''}: enabled=${cfg.enabled}, budgetCap=${cfg.budgetCap > 0 ? formatTokens(cfg.budgetCap) : 'native'}, compactPct=${cfg.compactPct}%, newChatPct=${cfg.newChatPct}%, maxCompactions=${cfg.maxCompactions}, chatNotice=${cfg.chatNotice}`;
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: txt }],
            structuredContent: { ok: true, config: cfg }
          }
        });
        return;
      }

      sendMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } });
    } else {
      sendMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    sendMessage({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } });
  }
}

let rxBuffer = Buffer.alloc(0);
let stdinEnded = false;
const inFlight = new Set();

function track(p) {
  inFlight.add(p);
  p.finally(() => {
    inFlight.delete(p);
    if (stdinEnded && inFlight.size === 0) process.exit(0);
  });
}

function processBuffer() {
  while (rxBuffer.length > 0) {
    let lead = 0;
    while (lead < rxBuffer.length && (rxBuffer[lead] === 0x0d || rxBuffer[lead] === 0x0a || rxBuffer[lead] === 0x20 || rxBuffer[lead] === 0x09)) {
      lead++;
    }
    if (lead > 0) {
      rxBuffer = rxBuffer.slice(lead);
      if (rxBuffer.length === 0) break;
    }
    const headRaw = rxBuffer.slice(0, Math.min(rxBuffer.length, 64)).toString('utf8');
    if ('content-length:'.startsWith(headRaw.toLowerCase()) && useContentLengthFraming !== false && rxBuffer.length < 15) {
      return;
    }
    if (/^content-length:/i.test(headRaw)) {
      useContentLengthFraming = true;
      const sepIdx = rxBuffer.indexOf('\r\n\r\n');
      if (sepIdx === -1) return;
      const headerText = rxBuffer.slice(0, sepIdx).toString('utf8');
      const m = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!m) { rxBuffer = rxBuffer.slice(sepIdx + 4); continue; }
      const len = parseInt(m[1], 10);
      const total = sepIdx + 4 + len;
      if (rxBuffer.length < total) return;
      const jsonText = rxBuffer.slice(sepIdx + 4, total).toString('utf8');
      rxBuffer = rxBuffer.slice(total);
      try { track(handleRpc(JSON.parse(jsonText))); } catch {}
    } else {
      const nlIdx = rxBuffer.indexOf('\n');
      if (nlIdx === -1) return;
      if (useContentLengthFraming === null) useContentLengthFraming = false;
      const line = rxBuffer.slice(0, nlIdx).toString('utf8').trim();
      rxBuffer = rxBuffer.slice(nlIdx + 1);
      if (!line) continue;
      try { track(handleRpc(JSON.parse(line))); } catch {}
    }
  }
}

process.stdin.on('data', (chunk) => {
  rxBuffer = Buffer.concat([rxBuffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
  processBuffer();
});
process.stdin.on('end', () => {
  stdinEnded = true;
  if (inFlight.size === 0) process.exit(0);
});
