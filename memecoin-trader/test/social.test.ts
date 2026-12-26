import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyLinks, fetchTokenMetadata, isPrivateAddress, metadataUrls, parseX, postTimestamp, readLinkedPost, readSocial } from '../src/datasources/social.js';

afterEach(() => vi.unstubAllGlobals());

describe('classifyLinks', () => {
  it.each([
    [{ twitter: 'https://x.com/fulano/status/2136549049989726609?s=20' }, 'post', '2136549049989726609'],
    [{ twitter: 'https://twitter.com/i/web/status/12345678' }, 'post', '12345678'],
    [{ twitter: 'https://x.com/i/communities/19876543210' }, 'comunidade', '19876543210'],
    [{ twitter: 'https://x.com/Fulano_1' }, 'perfil', 'fulano_1'],
    [{ twitter: 'https://x.com/search?q=token' }, 'nada', null],
    [{ website: 'https://example.com' }, 'site', null],
    [{ telegram: 'https://t.me/grupo' }, 'site', null],
    [{ description: 'só texto' }, 'nada', null],
    [{ extensions: { twitter: 'https://x.com/abc' } }, 'perfil', 'abc'],
    // Post citado só na descrição ainda é a origem do token.
    [{ description: 'veja https://x.com/a/status/99999', twitter: 'https://x.com/b' }, 'post', '99999'],
  ])('%j', (meta, kind, id) => {
    expect(classifyLinks(meta)).toMatchObject({ kind, id });
  });

  it('metadado com tipos errados não quebra', () => {
    expect(classifyLinks({ twitter: 42, website: null, extensions: 'x', description: [] }).kind).toBe('nada');
  });
});

describe('endereço escolhido por um estranho', () => {
  it('reconhece rede interna', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('não acessa rede interna, outra porta nem outro protocolo', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const uri of ['http://127.0.0.1/x', 'http://192.168.0.1/admin', 'https://8.8.8.8:8443/x', 'file:///etc/passwd', 'isto não é url']) {
      expect(await fetchTokenMetadata(uri), uri).toBeNull();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('confere o destino do redirecionamento', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }));
    vi.stubGlobal('fetch', fetch);
    expect(await fetchTokenMetadata('https://8.8.8.8/meta.json')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('desiste de resposta gigante', async () => {
    vi.stubGlobal('fetch', async () => new Response(`{"a":"${'x'.repeat(300_000)}"}`));
    expect(await fetchTokenMetadata('https://8.8.8.8/meta.json')).toBeNull();
  });

  it('troca o gateway de IPFS pelos que respondem', () => {
    const cid = 'QmegQWHENKuBxt1pRNPa4phtiZv7meyVYcwxc6FFfTM4ii';
    for (const uri of [`https://ipfs.io/ipfs/${cid}`, `ipfs://${cid}`]) {
      expect(metadataUrls(uri)).toEqual([`https://4everland.io/ipfs/${cid}`, `https://gateway.pinata.cloud/ipfs/${cid}`]);
    }
    expect(metadataUrls('https://example.com/a.json')).toEqual(['https://example.com/a.json']);
  });
});

describe('leitura do X', () => {
  const T0 = 1_798_000_000;
  const author = { screen_name: 'fulano', followers: 1200, joined: 'Wed May 14 18:17:11 +0000 2025', verification: { verified: true } };

  it('idade do post é relativa ao lançamento', () => {
    const info = parseX('post', { tweet: { text: 'gm', created_timestamp: T0 - 600, likes: 5, views: null, author } }, T0);
    expect(info).toMatchObject({ found: true, author: 'fulano', followers: 1200, verified: true, postAgeMin: 10, likes: 5, views: null });
    expect(info.accountAgeDays).toBeGreaterThan(500);
  });

  it('formato inesperado = não encontrado, sem exceção', () => {
    expect(parseX('post', { tweet: { author: 'x' } }, T0)).toEqual({});
    expect(parseX('perfil', null, T0)).toEqual({});
  });

  const stub = (meta: unknown, xStatus: number, xBody: unknown = {}) =>
    vi.stubGlobal('fetch', async (url: URL | string) =>
      String(url).includes('fxtwitter') ? new Response(JSON.stringify(xBody), { status: xStatus }) : new Response(JSON.stringify(meta)),
    );

  it('separa "não existe" de "não consegui ler"', async () => {
    const meta = { twitter: 'https://x.com/fulano' };
    stub(meta, 404);
    expect(await readSocial('https://8.8.8.8/m', T0)).toMatchObject({ kind: 'perfil', found: false });
    stub(meta, 503);
    expect(await readSocial('https://8.8.8.8/m', T0)).toBeNull();
    stub(meta, 200, { user: author });
    expect(await readSocial('https://8.8.8.8/m', T0)).toMatchObject({ found: true, followers: 1200 });
  });
});

describe('idade do post pelo ID', () => {
  // Post do exemplo da documentação do X; a data foi conferida no próprio X.
  const ID = '1050118621198921728';
  const TS = 1_539_202_764;
  const metadata = (meta: unknown) => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: URL | string) => {
      urls.push(String(url));
      return new Response(JSON.stringify(meta));
    });
    return urls;
  };

  it('lê a data dentro do ID', () => {
    expect(Math.abs(postTimestamp(ID) - TS)).toBeLessThan(2);
  });

  it('calcula a idade agora, sem consultar o X', async () => {
    const urls = metadata({ twitter: `https://x.com/fulano/status/${ID}` });
    const post = await readLinkedPost('https://8.8.8.8/m', TS + 23 * 60);
    expect(post!.ageMin).toBeCloseTo(23, 0);
    expect(urls).toEqual(['https://8.8.8.8/m']);
  });

  it('separa "não aponta para post" de "não consegui ler"', async () => {
    metadata({ twitter: 'https://x.com/fulano' });
    expect(await readLinkedPost('https://8.8.8.8/m', TS)).toEqual({ ageMin: null });
    vi.stubGlobal('fetch', async () => new Response('', { status: 503 }));
    expect(await readLinkedPost('https://8.8.8.8/m', TS)).toBeNull();
  });
});
