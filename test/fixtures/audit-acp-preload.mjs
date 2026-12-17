import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AGENTS } from '../../src/acp.js';

const stub = fileURLToPath(new URL('audit-acp-agent.mjs', import.meta.url));
for (const agent of AGENTS) {
  agent.commands = [process.execPath];
  agent.paths = [];
  agent.args = [stub, agent.id, agent.id === 'opencode' ? process.env.AUDIT_MODE || 'ok' : 'ok'];
}
AGENTS.splice(3);
globalThis.fetch = async (url, opts) => {
  const { host, pathname } = new URL(url);
  if (!['a.invalid', 'b.invalid'].includes(host)) throw new Error('unexpected fixture address');
  const body = opts.body && JSON.parse(opts.body);
  fs.appendFileSync(process.env.AUDIT_LOG, JSON.stringify({ id: host, pathname, body, auth: opts.headers.authorization, redirect: opts.redirect }) + '\n');
  if (process.env.AUDIT_MODE === 'wizard-retry' && body && host === 'a.invalid') return Response.json({}, { status: 401 });
  const result = body ? { choices: [{ message: { role: 'assistant', content: 'synthetic response to the fixture' } }] } : { data: [{ id: 'mock' }] };
  return Response.json(result);
};
