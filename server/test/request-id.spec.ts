import { isUUID } from 'class-validator';
import { resolveRequestId } from '../src/common/context/request-context';

describe('resolveRequestId', () => {
  it.each(['x', 'a'.repeat(64)])('keeps a valid request ID after trimming: %s', (id) => {
    expect(resolveRequestId('  ' + id + '  ')).toBe(id);
  });

  it.each([
    { incoming: undefined },
    { incoming: '' },
    { incoming: '   ' },
    { incoming: ['first', 'second'] },
    { incoming: 'a'.repeat(65) },
  ])('generates a fresh UUID for $incoming', ({ incoming }) => {
    const id = resolveRequestId(incoming);
    expect(isUUID(id, '4')).toBe(true);
    expect(resolveRequestId(incoming)).not.toBe(id);
  });
});
