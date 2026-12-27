import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { cleanLabel } from '../format.js';

/**
 * De onde veio a ideia do token: lê o metadado que o criador publicou, acha o
 * link do X e busca o post ou o perfil. Só leitura pública, sem login.
 *
 * O metadado é escrito por quem lança o token, ou seja, por um desconhecido.
 * Tudo aqui é tratado como dado hostil: endereço interno não é acessado,
 * resposta tem tamanho máximo e o texto do post nunca vira instrução.
 */

export type SocialKind = 'post' | 'perfil' | 'comunidade' | 'site' | 'nada';

export interface SocialLink {
  kind: SocialKind;
  /** ID do post, nome do perfil ou ID da comunidade. */
  id: string | null;
  website: boolean;
  telegram: boolean;
}

export interface SocialInfo extends SocialLink {
  /** false = tem link, mas o post ou perfil não existe mais (ou nunca existiu). */
  found: boolean;
  author: string | null;
  followers: number | null;
  verified: boolean;
  accountAgeDays: number | null;
  /** Quanto tempo antes do token o post saiu. Negativo = depois do token. */
  postAgeMin: number | null;
  likes: number | null;
  views: number | null;
  text: string | null;
}

const POST = /(?:twitter|x)\.com\/(?:[A-Za-z0-9_]{1,20}|i\/web|i)\/status(?:es)?\/(\d{5,25})/i;
const COMMUNITY = /(?:twitter|x)\.com\/i\/communities\/(\d{5,25})/i;
const PROFILE = /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:twitter|x)\.com\/@?([A-Za-z0-9_]{1,15})\/?(?:[?#].*)?$/i;
/** Caminhos do próprio X que têm a cara de um nome de usuário. */
const RESERVED = new Set(['i', 'home', 'search', 'hashtag', 'intent', 'share', 'explore', 'settings']);

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isUrl = (value: unknown): boolean => isText(value) && /^https?:\/\//i.test(value);

/** Acha o link mais informativo do metadado: post > comunidade > perfil > site. */
export function classifyLinks(meta: Record<string, unknown>): SocialLink {
  const extensions = (typeof meta.extensions === 'object' && meta.extensions) || {};
  const ext = extensions as Record<string, unknown>;
  const fields = [meta.twitter, meta.x, ext.twitter, meta.website, ext.website, meta.external_url, meta.telegram];
  const links = fields.filter(isText);
  const base = {
    website: [meta.website, ext.website, meta.external_url].some(isUrl),
    telegram: isText(meta.telegram) || isText(ext.telegram),
  };
  const everywhere = isText(meta.description) ? [...links, meta.description] : links;
  for (const [kind, pattern] of [['post', POST], ['comunidade', COMMUNITY]] as const) {
    for (const link of everywhere) {
      const id = pattern.exec(link)?.[1];
      if (id) return { kind, id, ...base };
    }
  }
  for (const link of links) {
    const name = PROFILE.exec(link.trim())?.[1]?.toLowerCase();
    if (name && !RESERVED.has(name)) return { kind: 'perfil', id: name, ...base };
  }
  return { kind: base.website || base.telegram ? 'site' : 'nada', id: null, ...base };
}

/** Rede local, loopback e afins: um metadado hostil não pode mirar o seu roteador. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v6 = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6)?.[1];
    if (mapped) return isPrivateAddress(mapped);
    return v6 === '::' || v6 === '::1' || /^(f[cd]|fe[89ab]|ff|::ffff:)/.test(v6);
  }
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

async function assertPublic(url: URL): Promise<void> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('protocolo recusado');
  if (url.port && url.port !== '443' && url.port !== '80') throw new Error('porta recusada');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error('endereço interno recusado');
}

const MAX_BYTES = 200_000;
const MAX_REDIRECTS = 3;

/** GET de JSON num endereço não confiável, conferindo cada redirecionamento. */
async function getUntrustedJson(address: string, timeoutMs: number): Promise<unknown> {
  let url = new URL(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublic(url);
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const next = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && next) {
      await res.body?.cancel();
      url = new URL(next, url);
      continue;
    }
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error('resposta grande demais');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  throw new Error('redirecionamentos demais');
}

/** Os gateways públicos do ipfs.io e do dweb.link pararam de servir JSON direto. */
const IPFS_GATEWAYS = ['https://4everland.io/ipfs/', 'https://gateway.pinata.cloud/ipfs/'];

export function metadataUrls(uri: string): string[] {
  const path = /(?:^ipfs:\/\/(?:ipfs\/)?|\/ipfs\/)([A-Za-z0-9]{40,}[^?#\s]*)/.exec(uri)?.[1];
  return path ? IPFS_GATEWAYS.map((gateway) => gateway + path) : [uri];
}

/** null = metadado fora do ar ou ilegível. */
export async function fetchTokenMetadata(uri: string, timeoutMs = 8_000): Promise<Record<string, unknown> | null> {
  for (const url of metadataUrls(uri)) {
    try {
      const json = await getUntrustedJson(url, timeoutMs);
      if (typeof json === 'object' && json !== null) return json as Record<string, unknown>;
    } catch {
      // tenta o próximo gateway
    }
  }
  return null;
}

const authorSchema = z.object({
  screen_name: z.string(),
  followers: z.number().nullish(),
  joined: z.string().nullish(),
  verification: z.object({ verified: z.boolean().nullish() }).nullish(),
});
const postSchema = z.object({
  tweet: z.object({
    text: z.string().nullish(),
    created_timestamp: z.number().nullish(),
    likes: z.number().nullish(),
    views: z.number().nullish(),
    author: authorSchema,
  }),
});
const profileSchema = z.object({ user: authorSchema });

/** Espelho público do X, sem chave. Recebe só o ID do post ou o nome do perfil. */
const X_API = 'https://api.fxtwitter.com/';

/** 'ausente' = o X respondeu que não existe; null = não deu para saber. */
async function getX(path: string, timeoutMs: number): Promise<unknown | 'ausente' | null> {
  try {
    const res = await fetch(X_API + path, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return 'ausente';
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** Lê o metadado e o X de um token. null = metadado ou X fora do ar. */
export async function readSocial(
  uri: string,
  createdTs: number,
  timeoutMs = 8_000,
): Promise<SocialInfo | null> {
  const meta = await fetchTokenMetadata(uri, timeoutMs);
  return meta && socialOf(meta, createdTs, timeoutMs);
}

async function socialOf(
  meta: Record<string, unknown>,
  createdTs: number,
  timeoutMs: number,
): Promise<SocialInfo | null> {
  const link = classifyLinks(meta);
  const empty: SocialInfo = {
    ...link,
    found: false,
    author: null,
    followers: null,
    verified: false,
    accountAgeDays: null,
    postAgeMin: null,
    likes: null,
    views: null,
    text: null,
  };
  if (link.kind !== 'post' && link.kind !== 'perfil') return empty;
  const raw = await getX(link.kind === 'post' ? `i/status/${link.id}` : link.id!, timeoutMs);
  if (raw === null) return null;
  if (raw === 'ausente') return empty;
  return { ...empty, ...parseX(link.kind, raw, createdTs) };
}

export interface TokenLink {
  label: string;
  url: string;
}

/** O que quem criou o token publicou sobre ele. Tudo aqui é texto de um desconhecido. */
export interface TokenStory {
  description: string | null;
  links: TokenLink[];
  /** null = o X não respondeu. */
  social: SocialInfo | null;
}

/** Só http(s): um `javascript:` no metadado viraria código ao clicar no link. */
function webUrl(value: unknown): string | null {
  if (!isText(value)) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

/** Links do criador. O do X é remontado a partir do ID, então sempre leva ao X de verdade. */
export function creatorLinks(meta: Record<string, unknown>): TokenLink[] {
  const ext = ((typeof meta.extensions === 'object' && meta.extensions) || {}) as Record<string, unknown>;
  const { kind, id } = classifyLinks(meta);
  const links: TokenLink[] = [];
  if (kind === 'post') links.push({ label: 'Post no X', url: `https://x.com/i/status/${id}` });
  if (kind === 'perfil') links.push({ label: 'Perfil no X', url: `https://x.com/${id}` });
  if (kind === 'comunidade') links.push({ label: 'Comunidade no X', url: `https://x.com/i/communities/${id}` });
  const site = webUrl(meta.website) ?? webUrl(ext.website) ?? webUrl(meta.external_url);
  if (site) links.push({ label: `Site (${new URL(site).hostname})`, url: site });
  const telegram = webUrl(meta.telegram) ?? webUrl(ext.telegram);
  if (telegram) links.push({ label: 'Telegram', url: telegram });
  return links;
}

/** null = metadado fora do ar ou ilegível. */
export async function readStory(uri: string, nowTs = Date.now() / 1000): Promise<TokenStory | null> {
  const meta = await fetchTokenMetadata(uri);
  if (!meta) return null;
  const social = await socialOf(meta, nowTs, 8_000);
  return {
    description: isText(meta.description) ? cleanLabel(meta.description, 300) : null,
    links: creatorLinks(meta),
    social: social && { ...social, text: social.text === null ? null : cleanLabel(social.text, 500) },
  };
}

/** Post do X para o qual o token aponta. */
export interface LinkedPost {
  /** Minutos desde a publicação. null = o token não aponta para post nenhum. */
  ageMin: number | null;
}

/**
 * Data de publicação (segundos) embutida no ID do post. Dispensa consultar o X,
 * então funciona com o espelho fora do ar e com post apagado. Conferida em 504
 * posts: só difere quando o link é de um repost, e aí vale a data do repost.
 */
export function postTimestamp(id: string): number {
  return (Number(BigInt(id) >> 22n) + 1_288_834_974_657) / 1000;
}

/** null = metadado fora do ar ou ilegível: não dá para saber se há post. */
export async function readLinkedPost(uri: string, nowTs = Date.now() / 1000): Promise<LinkedPost | null> {
  const meta = await fetchTokenMetadata(uri);
  if (!meta) return null;
  const link = classifyLinks(meta);
  return { ageMin: link.kind === 'post' ? (nowTs - postTimestamp(link.id!)) / 60 : null };
}

/** Exportada para teste: a resposta é de terceiro e o formato pode mudar. */
export function parseX(kind: 'post' | 'perfil', raw: unknown, createdTs: number): Partial<SocialInfo> {
  const post = kind === 'post' ? postSchema.safeParse(raw).data?.tweet : undefined;
  const author = post?.author ?? profileSchema.safeParse(raw).data?.user;
  if (!author) return {};
  const joined = author.joined ? Date.parse(author.joined) / 1000 : NaN;
  return {
    found: true,
    author: author.screen_name,
    followers: author.followers ?? null,
    verified: author.verification?.verified ?? false,
    accountAgeDays: Number.isFinite(joined) ? (createdTs - joined) / 86_400 : null,
    postAgeMin: post?.created_timestamp ? (createdTs - post.created_timestamp) / 60 : null,
    likes: post?.likes ?? null,
    views: post?.views ?? null,
    text: post?.text ?? null,
  };
}
