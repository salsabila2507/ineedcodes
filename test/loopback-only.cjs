// Test preload, inherited by fixture Node processes. No real provider calls.
const fetchLocal = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input?.url ?? input);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error(`Test requires a loopback fixture; refused ${url.hostname}`);
  }
  return fetchLocal(input, { ...init, redirect: init?.redirect === 'manual' ? 'manual' : 'error' });
};
