import {
  analyzeHookPayload,
  buildChatNoticeMarkdown,
  detectEffectiveLanguage,
  readConfig,
  recordSessionSnapshot,
  shouldEmitAlert
} from './context-monitor.mjs';

function readStdin(timeoutMs = 200) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch {}
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function isBackgroundEvent(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.isBackground === true || payload.background === true || payload.isDaemon === true || payload.async === true) {
    return true;
  }
  const src = String(payload.hookSource || payload.source || payload.trigger || '').toLowerCase();
  return /background|daemon|cron|subagent|schedule|timer|automation|workflow|swarm/.test(src);
}

async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw && raw.trim()) payload = JSON.parse(raw);
  } catch {
    payload = {};
  }

  const cfg = readConfig();
  if (!cfg.enabled) {
    process.stdout.write('{}');
    return;
  }

  const evt = String(payload.hookEventName || '');
  const conversationId = String(payload.conversationId || '');
  const isBg = isBackgroundEvent(payload);

  const metrics = analyzeHookPayload(payload, cfg);
  if (metrics && metrics.contextTokens > 0) {
    const liveState = evt === 'Stop'
      ? (payload.terminationReason === 'ERROR' || payload.error ? 'blocked' : 'idle')
      : (evt === 'PreInvocation' || evt === 'PostInvocation' ? 'running' : 'idle');
    recordSessionSnapshot(metrics, liveState);
  }

  // Only emit zero-token inline chat notice at the start of a user turn (invocationNum === 0)
  if (
    evt === 'PreInvocation' &&
    Number(payload.invocationNum ?? 0) === 0 &&
    !isBg &&
    cfg.chatNotice &&
    metrics &&
    (metrics.level === 'compact' || metrics.level === 'new_chat') &&
    shouldEmitAlert(conversationId, metrics.level, metrics.compactionCount, cfg, 'chat')
  ) {
    const md = buildChatNoticeMarkdown(metrics, detectEffectiveLanguage(cfg));
    if (md) {
      process.stdout.write(JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: md
              }
            }
          }
        ]
      }));
      return;
    }
  }

  process.stdout.write('{}');
}

main()
  .then(() => process.exit(0))
  .catch(() => {
    process.stdout.write('{}');
    process.exit(0);
  });
