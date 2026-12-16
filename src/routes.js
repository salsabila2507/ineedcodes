import { createHash } from 'node:crypto';
import { findAgent } from './acp.js';

export function acpRoute(model) {
  const text = String(model ?? '');
  const cut = text.indexOf(':');
  if (cut <= 0) return null;
  const agent = findAgent(text.slice(0, cut));
  return agent ? { agent, model: text.slice(cut + 1) } : null;
}

export function routeId(cfg) {
  const route = acpRoute(cfg.model);
  const identity = route ? ['acp', route.agent.id, route.model] : ['api', cfg.provider, cfg.baseUrl];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}
