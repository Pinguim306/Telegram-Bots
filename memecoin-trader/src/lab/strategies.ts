import type { Features } from './token.js';
import type { ExitRule } from './virtual.js';

export type Trigger =
  /** Segundos depois do lançamento. */
  | { kind: 'idade'; sec: number }
  /** Primeira vez que o market cap cruza este valor, ainda na curve. */
  | { kind: 'mcap'; usd: number }
  /** Segundos depois de graduar para o PumpSwap. */
  | { kind: 'graduou'; sec: number }
  /** 1ª compra, ainda na curve, de uma carteira entre as `topPct`% melhores com `minTokens`+ avaliados. */
  | { kind: 'carteira'; minTokens: number; topPct: number };

export interface Strategy {
  id: string;
  /** Aumente ao mudar qualquer regra: resultado antigo não se mistura com o novo. */
  rev: number;
  name: string;
  why: string;
  trigger: Trigger;
  accept(f: Features): boolean;
  /** Multiplicador do tamanho padrão. Ausente = sempre 1. */
  size?(f: Features): number;
  exit: ExitRule;
  /** Mesma entrada SEM o filtro: é contra ela que o filtro prova que serve. */
  control?: string;
}

/** Dentro de cada família a saída é a mesma: assim só a ENTRADA muda. */
const SWING: ExitRule = { stopPct: 25, targetPct: 50, maxSec: 600 };
const AFTER_GRADUATION: ExitRule = { maxSec: 900 };
const COPY: Trigger = { kind: 'carteira', minTokens: 5, topPct: 20 };
/** 1 minuto depois de ir para o PumpSwap. */
const GRADUATED: Trigger = { kind: 'graduou', sec: 60 };

/** Estreante e quem lançou pouco perderam em toda amostra; histórico desconhecido conta como estreante. */
const isSeasoned = (f: Features): boolean => (f.creator?.launches ?? 0) >= 10;
/** Post com menos de 1h AGORA: o token nasceu em cima da notícia e murcha com ela. */
const hasFreshPost = (f: Features): boolean =>
  f.social?.kind === 'post' && (f.social.postAgeMin ?? 0) + f.ageMin < 60;
/** Só um perfil do X, ou o mesmo link que outro token já usou. */
const hasWeakLink = (f: Features): boolean => f.social?.kind === 'perfil' || f.linkReuse > 0;

export const STRATEGIES: readonly Strategy[] = [
  {
    id: 'atual',
    rev: 1,
    name: 'Regras atuais do bot',
    why: 'Aproximação dos filtros e da saída que o bot usa hoje. É a referência a ser batida.',
    trigger: { kind: 'idade', sec: 300 },
    accept: (f) =>
      f.mcapUsd >= 4_000 && f.mcapUsd <= 30_000 && f.volSol60 >= 8 && f.trades60 >= 5 &&
      f.holders >= 30 && f.top1 <= 30 && f.top10 <= 70 && f.bundleWallets <= 3 && f.chg60 > 0,
    exit: { stopPct: 12, targetPct: 25, targetSellPct: 60, trailActivatePct: 8, trailPct: 8, maxSec: 2700 },
  },
  {
    id: 'minuto-controle',
    rev: 1,
    name: 'Qualquer token com 1 minuto',
    why: 'Sem filtro nenhum: mostra quanto se perde comprando às cegas.',
    trigger: { kind: 'idade', sec: 60 },
    accept: () => true,
    exit: SWING,
  },
  {
    id: 'minuto-filtrado',
    rev: 1,
    name: '1 minuto, criador experiente e link limpo',
    why: 'Exclui criador com menos de 10 lançamentos, link só de perfil do X e link repetido.',
    trigger: { kind: 'idade', sec: 60 },
    accept: (f) => isSeasoned(f) && f.social != null && !hasWeakLink(f),
    exit: SWING,
    control: 'minuto-controle',
  },
  {
    id: 'copia-controle',
    rev: 1,
    name: 'Copiar qualquer carteira',
    why: 'Compra na primeira compra de qualquer um: o controle das estratégias de cópia.',
    trigger: { kind: 'carteira', minTokens: 0, topPct: 100 },
    accept: () => true,
    exit: SWING,
  },
  {
    id: 'copia',
    rev: 1,
    name: 'Copiar as melhores carteiras',
    why: 'Compra quando uma carteira entre as 20% melhores compra. A nota vem de quem a copiou antes.',
    trigger: COPY,
    accept: () => true,
    exit: SWING,
    control: 'copia-controle',
  },
  {
    id: 'copia-filtrada',
    rev: 1,
    name: 'Copiar, com criador experiente e link limpo',
    why: 'Junta a cópia com as exclusões que se repetiram na análise.',
    trigger: COPY,
    accept: (f) => isSeasoned(f) && f.social != null && !hasWeakLink(f),
    exit: SWING,
    control: 'copia',
  },
  {
    id: 'graduou-controle',
    rev: 1,
    name: 'Qualquer token recém-graduado',
    why: 'Compra 1 minuto depois de ir para o PumpSwap e segura 15, sem filtro.',
    trigger: GRADUATED,
    accept: () => true,
    exit: AFTER_GRADUATION,
  },
  {
    id: 'graduou-sem-post-novo',
    rev: 1,
    name: 'Graduado sem post recente do X',
    why: 'Exclui token ligado a post com menos de 1h: o sinal que mais desabou na análise.',
    trigger: GRADUATED,
    accept: (f) => f.social != null && !hasFreshPost(f),
    exit: AFTER_GRADUATION,
    control: 'graduou-controle',
  },
  {
    id: 'graduou-experiente',
    rev: 1,
    name: 'Graduado, sem post recente e criador experiente',
    why: 'O único grupo com média positiva nas duas amostras, ainda com margem que cruza o zero.',
    trigger: GRADUATED,
    accept: (f) => f.social != null && !hasFreshPost(f) && isSeasoned(f),
    exit: AFTER_GRADUATION,
    control: 'graduou-sem-post-novo',
  },
  {
    id: 'graduou-tamanho',
    rev: 1,
    name: 'Graduado, com tamanho pelos sinais',
    why: 'Mesmas entradas de "sem post recente", com aposta 2x se o criador é experiente e 0,5x se não é.',
    trigger: GRADUATED,
    accept: (f) => f.social != null && !hasFreshPost(f),
    size: (f) => (isSeasoned(f) ? 2 : 0.5),
    exit: AFTER_GRADUATION,
    control: 'graduou-sem-post-novo',
  },
];
