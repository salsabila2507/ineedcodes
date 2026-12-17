export const permissionKeys = { edit: 'permEdit', shell: 'permShell', net: 'permNet' };

export function isAllowed(config, grants, category) {
  return config[permissionKeys[category === 'mcp' ? 'shell' : category]] === 'allow'
    || grants?.has(category) || (category === 'mcp' && grants?.has('shell'));
}

export function setPermissions(state, grants, patch) {
  for (const [category, key] of Object.entries(permissionKeys)) {
    if (!(key in patch)) continue;
    state[key] = patch[key];
    grants.delete(category);
    if (category === 'shell') grants.delete('mcp');
  }
}
