import { describe, expect, it } from 'vitest';
import { confirmationKey, matchClients, type ClientCandidate } from './client-match';

function client(id: string, company_name: string, city: string | null, agent_id: string | null = null): ClientCandidate {
  return { id, company_name, city, agent_id };
}

describe('matchClients', () => {
  const bakeshop = client('1', 'Santos Bakeshop', 'City of Malolos');

  it('is exact for the same name and city, ignoring case, spacing and punctuation', () => {
    expect(matchClients('SANTOS-bakeshop.', ' city of malolos ', [bakeshop]).exact?.id).toBe('1');
  });
  it('treats the same name in another city as needing confirmation, not exact', () => {
    const result = matchClients('Santos Bakeshop', 'Baler', [bakeshop]);
    expect(result.exact).toBeNull();
    expect(result.related.map((c) => c.kind)).toEqual(['same']);
  });
  it('finds the same name before a city is picked', () => {
    const result = matchClients('Santos Bakeshop', null, [bakeshop]);
    expect(result.exact).toBeNull();
    expect(result.related[0].kind).toBe('same');
  });
  it('flags a name that only adds a business word as close', () => {
    expect(matchClients('ABC Trading Corp', 'Baler', [client('1', 'ABC Trading', 'Baler')]).related[0].kind).toBe('close');
    expect(matchClients('JM Hardware Supply', 'Baler', [client('1', 'JM Hardware', 'Baler')]).related[0].kind).toBe('close');
  });
  it('treats one shared word as only a hint', () => {
    expect(matchClients('Santos Pharmacy', 'Baler', [bakeshop]).related[0].kind).toBe('loose');
  });
  it('ignores names that share only common business words', () => {
    expect(matchClients('Reyes Trading', 'Baler', [client('1', 'Cruz Trading', 'Baler')]).related).toEqual([]);
  });
  it('prefers the copy stored on this phone', () => {
    const own = client('2', 'Santos Bakeshop', 'City of Malolos', 'agent-1');
    expect(matchClients('Santos Bakeshop', 'City of Malolos', [bakeshop, own]).exact?.id).toBe('2');
  });
  it('returns nothing for a name with no letters or digits', () => {
    expect(matchClients('---', 'Baler', [bakeshop])).toEqual({ exact: null, related: [] });
  });
});

describe('confirmationKey', () => {
  it('is null when every match is only a hint', () => {
    expect(confirmationKey('Santos Pharmacy', [{ ...client('1', 'Santos Bakeshop', 'Baler'), kind: 'loose' }])).toBeNull();
  });
  it('changes with the name', () => {
    const related = [{ ...client('1', 'ABC Trading', 'Baler'), kind: 'close' as const }];
    expect(confirmationKey('ABC Trading Corp', related)).not.toBe(confirmationKey('ABC Trading Inc', related));
  });
});
