import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpManager } from '../src/mcp.js';

test('every normalized or truncated MCP name routes to its original tool, in any list order', async () => {
  const long = 'sample'.repeat(12);
  const pairs = [['docs', 'list-all'], ['docs', 'list_all'], ['docs', 'list_all_2'], ['docs', 'index'], ['docs', long + 'x'], ['docs', long + 'y'], ['my-docs', 'index'], ['my_docs', 'index']];
  async function catalog(entries) {
    const manager = new McpManager();
    for (const [server] of entries) manager.servers.set(server, {
      listTools: () => entries.filter(([s]) => s === server).map(([, name]) => ({ name, description: name })),
      callTool: name => `${server}/${name}`
    });
    const tools = await manager.allTools();
    const routes = {};
    for (const t of tools) {
      assert.match(t.name, /^mcp_[A-Za-z0-9_]{1,60}$/);
      routes[t.name] = await manager.call(t.mcp.server, t.mcp.tool);
    }
    assert.deepEqual(Object.values(routes).sort(), pairs.map(p => p.join('/')).sort());
    assert.equal(routes.mcp_docs_index, 'docs/index');
    return routes;
  }
  assert.deepEqual(await catalog(pairs), await catalog([...pairs].reverse()));
});
