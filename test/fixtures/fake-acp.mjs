#!/usr/bin/env node
// fake-acp.mjs: a spec-faithful ACP v1 agent for tests (JSON-RPC 2.0, one message per line).
// FAKE_ACP_LOG: append every message received, one JSON per line.
// FAKE_ACP_MODE:
//   ""        normal turn
//   auth      session/new fails with auth_required until authenticate
//   noauth    session/new fails with auth_required and offers no methods
//   v2        answers protocolVersion 2
//   double    two permission requests at once
//   storm     20 permission requests at once
//   die       exits in the middle of a turn
//   diedeaf   exits, and stops reading stdin first
//   flood     2000 message chunks
//   huge      one 2 MB text chunk
//   garbage   writes non-JSON lines around the real answers
//   hang      never answers session/prompt
//   stderr    writes a lot to stderr, then works normally
//   slow      answers initialize after a second
// FAKE_ACP_TOOL_TITLE: title used for the tool call
// FAKE_ACP_PID: where to write this process id
import * as fs from 'node:fs';
import * as readline from 'node:readline';

const mode = process.env.FAKE_ACP_MODE ?? '';
const toolTitle = process.env.FAKE_ACP_TOOL_TITLE || 'Write notes.txt';
if (process.env.FAKE_ACP_PID) fs.writeFileSync(process.env.FAKE_ACP_PID, String(process.pid));
const log = m => { if (process.env.FAKE_ACP_LOG) fs.appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(m) + '\n'); };
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
let authed = mode !== 'auth' && mode !== 'noauth';
let nextId = 1000;
let model = 'fake-1';
// FAKE_ACP_MODELS restricts what this agent offers, for the stale-model case
const models = () => (process.env.FAKE_ACP_MODELS ? process.env.FAKE_ACP_MODELS.split(',') : ['fake-1', 'fake-2'])
  .map(v => ({ value: v, name: 'Fake ' + v }));
const waiting = new Map();
const ask = (method, params) => new Promise(resolve => { const id = nextId++; waiting.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
// complete lines of nonsense: a partial line would eat the next real message,
// which is the agent breaking the one-object-per-line rule, not something a client can fix
const noise = () => { if (mode === 'garbage') { process.stdout.write('this is not json\n'); process.stdout.write('{"broken": true}\n'); process.stdout.write('[]\n'); } };

readline.createInterface({ input: process.stdin }).on('line', async line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  log(msg);
  if (msg.method === undefined) {
    const r = waiting.get(msg.id);
    waiting.delete(msg.id);
    return r?.(msg);
  }
  const reply = result => { noise(); send({ jsonrpc: '2.0', id: msg.id, result }); };
  const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize':
      if (mode === 'slow') await new Promise(r => setTimeout(r, 1500));
      return reply({
        protocolVersion: mode === 'v2' ? 2 : 1,
        agentCapabilities: { loadSession: false },
        agentInfo: { name: 'fake-acp', version: '0.0.1' },
        authMethods: mode === 'auth' ? [{ id: 'fake-login', name: 'Fake login', description: 'pretend sign-in' }] : []
      });
    case 'authenticate':
      if (msg.params?.methodId !== 'fake-login') return fail(-32602, 'unknown method');
      authed = true;
      return reply({});
    case 'session/new':
      if (!authed) return fail(-32000, 'Authentication required');
      return reply({
        sessionId: 'sess_fake_1',
        models: { currentModelId: model, availableModels: models() },
        configOptions: [{
          id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
          options: models()
        }]
      });
    case 'session/set_config_option':
      model = msg.params.value;
      return reply({ configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: models() }] });
    case 'session/prompt': {
      const sid = msg.params.sessionId;
      const text = msg.params.prompt.map(b => b.text).join('');
      if (mode === 'hang') return; // no answer, no updates: a stuck agent
      if (mode === 'write') fs.writeFileSync('made-by-agent.txt', 'from the agent\n');
      if (mode === 'empty') return reply({ stopReason: 'end_turn' });
      if (mode === 'stderr') {
        for (let i = 0; i < 500; i++) process.stderr.write('stderr line ' + i + ' ' + 'x'.repeat(80) + '\n');
      }
      // an unrelated notification the client must not answer
      send({ jsonrpc: '2.0', method: '_fake/ping', params: {} });
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      if (mode === 'die') { process.exit(3); }
      if (mode === 'diedeaf') { process.stdin.destroy(); process.stdout.destroy(); process.exit(3); }
      if (mode === 'flood') {
        for (let i = 0; i < 2000; i++) update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } });
      }
      if (mode === 'huge') {
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'H'.repeat(2 * 1024 * 1024) } });
      }
      if (mode === 'double') {
        const opts = [{ optionId: 'y', name: 'Allow', kind: 'allow_once' }, { optionId: 'n', name: 'Reject', kind: 'reject_once' }];
        const both = await Promise.all(['one', 'two'].map(title => ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: title, title }, options: opts })));
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BOTH:' + both.map(b => b.result?.outcome?.optionId ?? b.result?.outcome?.outcome).join(',') } });
        return reply({ stopReason: 'end_turn' });
      }
      if (mode === 'storm') {
        const opts = [{ optionId: 'y', name: 'Allow', kind: 'allow_once' }, { optionId: 'n', name: 'Reject', kind: 'reject_once' }];
        const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: 'c' + i, title: 'job ' + i }, options: opts })));
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STORM:' + answers.map(a => a.result?.outcome?.optionId ?? 'none').join(',') } });
        return reply({ stopReason: 'end_turn' });
      }
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ECHO:' } });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call_1', title: toolTitle, kind: 'edit', status: 'pending' });
      const answer = await ask('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: 'call_1', title: toolTitle, kind: 'edit' },
        options: [
          ...(mode === 'always-only' ? [] : [{ optionId: 'ok-once', name: 'Allow once', kind: 'allow_once' }]),
          { optionId: 'ok-always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'no-once', name: 'Reject', kind: 'reject_once' }
        ]
      });
      const outcome = answer.result?.outcome;
      const picked = outcome?.outcome === 'selected' ? outcome.optionId : 'cancelled';
      const allowed = picked === 'ok-once' || picked === 'ok-always';
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', title: toolTitle, status: allowed ? 'completed' : 'failed' });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' PERM:' + picked } });
      // a client call ineed does not support must get a JSON-RPC error back
      const fsAnswer = await ask('fs/read_text_file', { sessionId: sid, path: '/etc/hostname' });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' FS:' + (fsAnswer.error?.code ?? 'ok') } });
      return reply({ stopReason: 'end_turn' });
    }
    case 'session/cancel':
      return reply({ stopReason: 'cancelled' });
    default:
      if (msg.id !== undefined) fail(-32601, 'Method not found');
  }
});
