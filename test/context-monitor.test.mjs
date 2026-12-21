import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  analyzeTranscriptFile,
  buildChatNoticeMarkdown,
  cleanUserTitle,
  evaluateContextAdvice,
  formatTokens,
  getModelContextWindow,
  normalizeConfig,
  scanAllSessions
} from '../src/context-monitor.mjs';
import { createStandaloneServer } from '../sidecars/dashboard/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('model context windows & token formatting', () => {
  assert.equal(getModelContextWindow('gemini-4-neon-xhigh'), 1_000_000);
  assert.equal(getModelContextWindow('gemini-4-carbon-high'), 1_000_000);
  assert.equal(getModelContextWindow('claude-sonnet-4'), 200_000);
  assert.equal(getModelContextWindow('claude-sonnet-4-1m'), 1_000_000);
  assert.equal(getModelContextWindow('gpt-5.2'), 400_000);
  assert.equal(getModelContextWindow('deepseek-r1'), 128_000);

  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(15_200), '15.2K');
  assert.equal(formatTokens(256_000), '256K');
  assert.equal(formatTokens(1_000_000), '1M');
});

test('cleanUserTitle strips XML wrappers and metadata', () => {
  const raw = '<USER_REQUEST>\n  Fix auth token refresh  \n</USER_REQUEST>\n<ADDITIONAL_METADATA>2026</ADDITIONAL_METADATA>';
  assert.equal(cleanUserTitle(raw), 'Fix auth token refresh');
});

test('evaluateContextAdvice transitions ok -> watch -> compact -> new_chat & multi-compaction', () => {
  const cfg = normalizeConfig({
    compactPct: 65,
    newChatPct: 85,
    maxCompactions: 2,
    budgetCap: 256_000
  });

  const ok = evaluateContextAdvice({ model: 'gemini-4-neon-xhigh', contextTokens: 80_000, compactionCount: 0, modelCalls: 5 }, cfg);
  assert.equal(ok.level, 'ok');
  assert.equal(ok.contextPct, 31);

  const watch = evaluateContextAdvice({ model: 'gemini-4-neon-xhigh', contextTokens: 140_000, compactionCount: 0, modelCalls: 12, avgTokensPerCall: 10_000 }, cfg);
  assert.equal(watch.level, 'watch');
  assert.ok(watch.estimatedCallsToCompact > 0);

  const compact = evaluateContextAdvice({ model: 'gemini-4-neon-xhigh', contextTokens: 175_000, compactionCount: 0, modelCalls: 18 }, cfg);
  assert.equal(compact.level, 'compact');
  assert.equal(compact.action, 'compact');

  const newChat = evaluateContextAdvice({ model: 'gemini-4-neon-xhigh', contextTokens: 225_000, compactionCount: 0, modelCalls: 25 }, cfg);
  assert.equal(newChat.level, 'new_chat');
  assert.equal(newChat.action, 'new_chat');

  const multiComp = evaluateContextAdvice({ model: 'gemini-4-neon-xhigh', contextTokens: 140_000, compactionCount: 2, modelCalls: 36 }, cfg);
  assert.equal(multiComp.level, 'new_chat');
  assert.match(multiComp.adviceZh, /已压缩 2 次/);

  // Native window mode (budgetCap = 0)
  const nativeCfg = normalizeConfig({ budgetCap: 0, compactPct: 65, newChatPct: 85 });
  const nativeRes = evaluateContextAdvice({ model: 'gemini-4-neon-xhigh', contextTokens: 225_000, compactionCount: 0 }, nativeCfg);
  assert.equal(nativeRes.contextLimit, 1_000_000);
  assert.equal(nativeRes.level, 'ok');
  assert.equal(nativeRes.contextPct, 23);

  assert.match(buildChatNoticeMarkdown(compact, 'en'), /\/compact/);
  assert.match(buildChatNoticeMarkdown(newChat, 'zh'), /开启新对话/);
});

test('analyzeTranscriptFile parses tokens, compactions, spikes, history, and privacy mask', () => {
  const dir = makeTempDir('cg-transcript-');
  try {
    const tp = path.join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-21T10:00:00Z', content: '<USER_REQUEST>\nRefactor payment service\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-21T10:01:00Z', model: 'claude-sonnet-4', input_tokens: 45_000, cache_read_tokens: 90_000, output_tokens: 800 }),
      JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', created_at: '2026-12-21T10:02:00Z', content: 'Checkpoint summary created' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-21T10:03:00Z', model: 'claude-sonnet-4', input_tokens: 15_000, cache_read_tokens: 25_000, output_tokens: 600 }),
      JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-21T10:05:00Z', model: 'claude-sonnet-4', input_tokens: 20_000, cache_read_tokens: 120_000, output_tokens: 700 }),
      // Drop heuristic compaction (140K -> 42K)
      JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-21T10:06:00Z', model: 'claude-sonnet-4', input_tokens: 12_000, cache_read_tokens: 30_000, output_tokens: 500 }),
      JSON.stringify({ step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-21T10:08:00Z', model: 'claude-sonnet-4', input_tokens: 18_000, cache_read_tokens: 100_000, output_tokens: 550 })
    ];
    fs.writeFileSync(tp, lines.join('\n') + '\n', 'utf8');

    const res = analyzeTranscriptFile(tp, { conversationId: 'conv-abc12345', config: normalizeConfig() });
    assert.equal(res.title, 'Refactor payment service');
    assert.equal(res.model, 'claude-sonnet-4');
    assert.equal(res.contextLimit, 200_000);
    assert.equal(res.contextTokens, 118_000);
    assert.equal(res.contextPct, 59);
    assert.equal(res.compactionCount, 2);
    assert.equal(res.level, 'new_chat');
    assert.equal(res.cacheHitRatio, 85);
    assert.equal(res.maxSpikeTokens, 100_000);
    assert.equal(res.history.length, 5);
    assert.equal(res.history.filter((p) => p.compacted).length, 2);

    const masked = analyzeTranscriptFile(tp, { conversationId: 'conv-abc12345', config: normalizeConfig({ maskTitles: true }) });
    assert.equal(masked.title, 'Session #conv-abc');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook-handler emits strict protojson zero-token notice, debounces, and escalates', () => {
  const dir = makeTempDir('cg-hook-');
  try {
    const tp = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(tp, [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Build API' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 20_000, cache_read_tokens: 160_000, output_tokens: 400 })
    ].join('\n') + '\n', 'utf8');

    const env = { ...process.env, ANTIGRAVITY_CONTEXT_GUARD_DIR: path.join(dir, 'data') };
    const runHook = (payload) => {
      const proc = spawnSync(process.execPath, [path.join(REPO_ROOT, 'src', 'hook-handler.mjs')], {
        input: JSON.stringify(payload),
        env,
        encoding: 'utf8'
      });
      assert.equal(proc.status, 0);
      return JSON.parse(proc.stdout.trim());
    };

    // First crossing into compact at invocationNum === 0
    const r1 = runHook({ hookEventName: 'PreInvocation', conversationId: 'c1', invocationNum: 0, transcriptPath: tp });
    assert.equal(r1.injectSteps.length, 1);
    assert.equal(r1.injectSteps[0].systemMessage.systemMessage, '');
    assert.match(r1.injectSteps[0].systemMessage.metadata.user_markdown, /\/compact/);

    // Mid-turn invocationNum === 1 -> silent
    assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'c1', invocationNum: 1, transcriptPath: tp }), {});

    // Repeated invocationNum === 0 at same level -> debounced
    assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'c1', invocationNum: 0, transcriptPath: tp }), {});

    // Escalate to new_chat (230K / 256K = 90%) -> emits once
    fs.appendFileSync(tp, JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 20_000, cache_read_tokens: 210_000, output_tokens: 400 }) + '\n');
    const r4 = runHook({ hookEventName: 'PreInvocation', conversationId: 'c1', invocationNum: 0, transcriptPath: tp });
    assert.equal(r4.injectSteps.length, 1);
    assert.equal(r4.injectSteps[0].systemMessage.systemMessage, '');
    assert.match(r4.injectSteps[0].systemMessage.metadata.user_markdown, /New Conversation|开启新对话/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server exposes 3 tools and handles status, session, and config calls', async () => {
  const dir = makeTempDir('cg-mcp-');
  const brainDir = path.join(dir, 'brain');
  const logDir = path.join(brainDir, 'sess-mcp-001', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Optimize query' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 30_000, cache_read_tokens: 150_000, output_tokens: 500 })
  ].join('\n') + '\n', 'utf8');

  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'mcp-server.mjs')], {
        env: {
          ...process.env,
          ANTIGRAVITY_CONTEXT_GUARD_DIR: path.join(dir, 'data'),
          ANTIGRAVITY_APP_DATA_DIR: dir,
          ANTIGRAVITY_CONVERSATION_ID: 'sess-mcp-001'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let buf = '';
      child.stdout.on('data', (d) => { buf += d.toString('utf8'); });
      child.on('error', reject);
      const reqs = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'context_guard_status', arguments: {} } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'context_guard_session', arguments: { conversationId: 'sess-mcp-001' } } },
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'context_guard_config', arguments: { compactPct: 60 } } }
      ];
      child.stdin.write(reqs.map((r) => JSON.stringify(r)).join('\n') + '\n');
      child.stdin.end();
      child.on('close', () => resolve(buf));
    });

    const responses = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const listRes = responses.find((r) => r.id === 2);
    assert.deepEqual(listRes.result.tools.map((t) => t.name), [
      'context_guard_status',
      'context_guard_session',
      'context_guard_config'
    ]);

    const statusRes = responses.find((r) => r.id === 3);
    assert.equal(statusRes.result.structuredContent.ok, true);
    assert.ok(statusRes.result.structuredContent.sessions.some((s) => s.conversationId === 'sess-mcp-001'));

    const sessionRes = responses.find((r) => r.id === 4);
    assert.equal(sessionRes.result.structuredContent.session.contextTokens, 180_000);
    assert.equal(sessionRes.result.structuredContent.session.level, 'compact');

    const cfgRes = responses.find((r) => r.id === 5);
    assert.equal(cfgRes.result.structuredContent.config.compactPct, 60);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('standalone dashboard HTTP server serves HTML, sessions, config, and health', async () => {
  const dir = makeTempDir('cg-http-');
  const prevDir = process.env.ANTIGRAVITY_CONTEXT_GUARD_DIR;
  process.env.ANTIGRAVITY_CONTEXT_GUARD_DIR = path.join(dir, 'data');

  const server = createStandaloneServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const reqJson = (method, p, body) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: p,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => resolve({ code: res.statusCode, raw }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

  try {
    const health = await reqJson('GET', '/api/health');
    assert.equal(health.code, 200);
    assert.equal(JSON.parse(health.raw).ok, true);

    const html = await reqJson('GET', '/');
    assert.equal(html.code, 200);
    assert.match(html.raw, /Context Guard/);
    assert.match(html.raw, /id="sessionList"/);

    const sessions = await reqJson('POST', '/api/sessions', { maxSessions: 10 });
    assert.equal(sessions.code, 200);
    assert.equal(JSON.parse(sessions.raw).ok, true);

    const updated = await reqJson('POST', '/api/config', { compactPct: 70 });
    assert.equal(updated.code, 200);
    assert.equal(JSON.parse(updated.raw).config.compactPct, 70);

    // Ensure brainRoots scan option works cleanly in isolation
    const isolated = scanAllSessions(normalizeConfig(), { brainRoots: [dir] });
    assert.equal(isolated.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevDir === undefined) delete process.env.ANTIGRAVITY_CONTEXT_GUARD_DIR;
    else process.env.ANTIGRAVITY_CONTEXT_GUARD_DIR = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
