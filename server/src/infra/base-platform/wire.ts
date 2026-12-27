import { z } from 'zod';

export const iamId = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const iamVersion = z.number().int().positive().safe();

// JSON.parse silently overwrites earlier keys. Inspect the already validated
// token stream too, comparing escaped and unescaped names in each object.
export function parseWire(raw: string): unknown {
  const value: unknown = JSON.parse(raw);
  const objects: Set<string>[] = [];
  for (const [token, name] of raw.matchAll(/("(?:[^"\\]|\\.)*")\s*(:?)|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const key: string = JSON.parse(name);
      const keys = objects[objects.length - 1];
      if (keys.has(key)) throw new SyntaxError('Duplicate JSON field');
      keys.add(key);
    }
  }
  return value;
}

export async function readJson(response: Response) {
  try {
    return parseWire(
      new TextDecoder('utf-8', { fatal: true }).decode(await response.arrayBuffer()),
    );
  } catch {
    return null;
  }
}
