import fs from 'node:fs';
import readline from 'node:readline';

const [, , id, mode] = process.argv;
const log = event => fs.appendFileSync(process.env.AUDIT_LOG, JSON.stringify({ id, ...event }) + '\n');
log({ event: 'start', pid: process.pid });
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const { id: rpc, method, params } = JSON.parse(line);
  log({ method, params });
  const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id: rpc, result }));
  if (method === 'initialize' && mode === 'slow') await new Promise(r => setTimeout(r, 3000));
  if (method === 'session/new') return reply({ sessionId: 'test', configOptions: [{ id: 'model', category: 'model', currentValue: 'mock', options: [{ value: 'mock' }] }] });
  if (method === 'session/prompt') {
    if (mode === 'fail') process.exit(1);
    if (mode === 'cancel') return reply({ stopReason: 'cancelled' });
    if (mode === 'edit') { fs.writeFileSync('tracked', 'new'); fs.unlinkSync('temporary'); }
    console.log(JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture answer' } } } }));
    return reply({ stopReason: 'end_turn' });
  }
  reply({});
});
