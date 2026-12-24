const SUFFIXES: Record<string, number> = {
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  '': 1,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
};

/** Parses a Kubernetes quantity such as "250m", "1.5Gi" or "1e3". */
export function parseQuantity(quantity: string | undefined): number {
  const match = /^([+-]?[0-9.]+(?:[eE][+-]?[0-9]+)?)([a-zA-Z]*)$/.exec(quantity ?? '0');
  const scale = SUFFIXES[match?.[2] ?? ''];
  if (!match || scale === undefined) throw new Error(`Invalid quantity "${quantity}"`);
  return Number(match[1]) * scale;
}

export const toMillicores = (cpu: string | undefined) => Math.ceil(parseQuantity(cpu) * 1_000);
export const toMebibytes = (memory: string | undefined) => Math.round(parseQuantity(memory) / 2 ** 20);
