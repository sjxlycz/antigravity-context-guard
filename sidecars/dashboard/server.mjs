import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  readConfig,
  scanAllSessions,
  writeConfig
} from '../../src/context-monitor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, 'index.html');

export function getDashboardData(params = {}) {
  const cfg = readConfig();
  return scanAllSessions(cfg, {
    maxSessions: Number(params.maxSessions || 40),
    sortBy: params.sortBy || 'recent',
    includeSubagents: params.includeSubagents !== undefined ? Boolean(params.includeSubagents) : cfg.includeSubagents
  });
}

export function updateDashboardConfig(patch = {}) {
  const next = writeConfig(patch);
  return {
    ok: true,
    config: next,
    data: scanAllSessions(next, { maxSessions: 40 })
  };
}

export async function runDashboardAction(args = {}, sidecarApp = null) {
  const act = String(args.action || '').trim().toLowerCase();
  const cid = String(args.conversationId || '').trim();
  const prompt = String(args.prompt || '').trim();

  if (act === 'compact') {
    // Native /compact slash command only triggers when submitted from the chat input box.
    return { ok: true, mode: 'clipboard', conversationId: cid, command: prompt ? `/compact ${prompt}` : '/compact' };
  }

  if (act === 'new_chat') {
    if (sidecarApp) {
      try {
        if (prompt && typeof sidecarApp.startConversation === 'function') {
          const created = await sidecarApp.startConversation(prompt);
          return { ok: true, mode: 'created', conversationId: (created && (created.conversationId || created.id)) || '' };
        }
        if (typeof sidecarApp.newConversation === 'function') {
          const created = await sidecarApp.newConversation();
          return { ok: true, mode: 'created', conversationId: (created && (created.conversationId || created.id)) || '' };
        }
      } catch {}
    }
    return { ok: true, mode: 'manual' };
  }

  return { ok: false, error: 'Unsupported action' };
}

async function loadSidecarSdk() {
  const candidates = [
    () => import('sidecar_sdk'),
    () => import(pathToFileURL(path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs')).href),
    () => import(pathToFileURL(path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs')).href)
  ];
  for (const loader of candidates) {
    try {
      const mod = await loader();
      if (mod?.SidecarApp) return mod.SidecarApp;
    } catch {}
  }
  return null;
}

export function createStandaloneServer() {
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, app: 'antigravity-context-guard', version: '1.0.0' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(HTML_PATH, 'utf8'));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('');
      return;
    }

    if (req.method === 'POST' && (
      url.pathname === '/api/sessions' ||
      url.pathname === '/api/config' ||
      url.pathname === '/api/action'
    )) {
      let raw = '';
      let tooLarge = false;
      req.on('data', (c) => {
        if (tooLarge) return;
        raw += c;
        if (raw.length > 1024 * 1024) {
          tooLarge = true;
          res.writeHead(413);
          res.end('Payload Too Large');
          req.destroy();
        }
      });
      req.on('end', async () => {
        if (tooLarge) return;
        try {
          let body = {};
          try { if (raw) body = JSON.parse(raw); } catch {}
          let result;
          if (url.pathname === '/api/sessions') result = getDashboardData(body);
          else if (url.pathname === '/api/config') result = updateDashboardConfig(body);
          else result = await runDashboardAction(body, null);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      });
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const forceStandalone = process.argv.includes('--standalone');
  const SidecarApp = forceStandalone ? null : await loadSidecarSdk();
  const hasSidecarEnv = Boolean(
    !forceStandalone &&
    SidecarApp &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
  );

  if (hasSidecarEnv) {
    const app = new SidecarApp();
    app.page('/', () => fs.readFileSync(HTML_PATH, 'utf8'));
    app.api('/api/sessions', async (data) => getDashboardData(data || {}), 'POST');
    app.api('/api/config', async (data) => updateDashboardConfig(data || {}), 'POST');
    app.api('/api/action', async (data) => await runDashboardAction(data || {}, app), 'POST');
    await app.run();
    console.log('[antigravity-context-guard] sidecar dashboard running');
  } else {
    const server = createStandaloneServer();
    const preferredPort = Number(process.env.CONTEXT_GUARD_PORT ?? 47831);
    let retried = false;
    server.on('error', (err) => {
      if (err?.code === 'EADDRINUSE' && !retried && preferredPort !== 0) {
        retried = true;
        server.listen(0, '127.0.0.1');
        return;
      }
      console.error('[antigravity-context-guard] server error:', err?.message || err);
    });
    server.listen(preferredPort, '127.0.0.1', () => {
      const addr = server.address();
      console.log(`[antigravity-context-guard] dashboard listening on http://127.0.0.1:${addr.port}`);
    });
  }
}
