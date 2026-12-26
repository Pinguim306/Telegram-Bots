import { describe, expect, it } from 'vitest';
import type { SocialInfo } from '../src/lab/social.js';
import { STRATEGIES, type Strategy } from '../src/lab/strategies.js';
import type { Features } from '../src/lab/token.js';

const byId = (id: string): Strategy => STRATEGIES.find((s) => s.id === id)!;
const social = (over: Partial<SocialInfo> = {}): SocialInfo => ({
  kind: 'post', id: '1', website: false, telegram: false, found: true, author: 'a', followers: 500_000,
  verified: true, accountAgeDays: 900, postAgeMin: 10, likes: 1, views: 1, text: '', ...over,
});
const features = (over: Partial<Features> = {}): Features => ({
  ageMin: 5, linkReuse: 0, social: social({ kind: 'nada', postAgeMin: null }),
  creator: { launches: 40, graduated: 1, bestUsd: 1 }, ...over,
} as Features);

describe('estratégias do laboratório', () => {
  it('ids únicos e todo controle existe, com o mesmo gatilho', () => {
    expect(new Set(STRATEGIES.map((s) => s.id)).size).toBe(STRATEGIES.length);
    for (const s of STRATEGIES) {
      if (!s.control) continue;
      expect(byId(s.control), s.id).toBeDefined();
      expect(byId(s.control).trigger.kind).toBe(s.trigger.kind);
      expect(byId(s.control).exit).toEqual(s.exit);
    }
  });

  it('post recente barra, mesmo de conta famosa; a idade conta até a hora da compra', () => {
    const s = byId('graduou-sem-post-novo');
    expect(s.accept(features({ social: social() }))).toBe(false);
    expect(s.accept(features({ social: social(), ageMin: 55 }))).toBe(true);
    expect(s.accept(features({ social: social({ postAgeMin: 300 }) }))).toBe(true);
    // Post apagado ou sem data: não dá para dizer que é antigo.
    expect(s.accept(features({ social: social({ postAgeMin: null }) }))).toBe(false);
  });

  it('sem saber o link ou o criador, os filtros não compram', () => {
    expect(byId('graduou-sem-post-novo').accept(features({ social: null }))).toBe(false);
    expect(byId('graduou-experiente').accept(features({ creator: null }))).toBe(false);
    expect(byId('minuto-filtrado').accept(features({ creator: null }))).toBe(false);
    expect(byId('minuto-filtrado').accept(features({ social: undefined }))).toBe(false);
  });

  it('link de perfil ou repetido barra na curve', () => {
    const s = byId('minuto-filtrado');
    expect(s.accept(features())).toBe(true);
    expect(s.accept(features({ social: social({ kind: 'perfil' }) }))).toBe(false);
    expect(s.accept(features({ linkReuse: 1 }))).toBe(false);
  });

  it('aposta mais no criador experiente', () => {
    const s = byId('graduou-tamanho');
    expect(s.size!(features())).toBe(2);
    expect(s.size!(features({ creator: { launches: 2, graduated: 0, bestUsd: 0 } }))).toBe(0.5);
  });
});
