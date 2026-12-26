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

/** O que a página e o relatório precisam saber de uma estratégia. */
export interface StrategyInfo {
  id: string;
  /** Aumente ao mudar qualquer regra: resultado antigo não se mistura com o novo. */
  rev: number;
  name: string;
  why: string;
  /** Mesma entrada SEM o filtro: é contra ela que o filtro prova que serve. */
  control?: string;
}

/** Estratégia decidida pela fita, em segundos ou minutos. As de muitas horas ficam em `operated.ts`. */
export interface Strategy extends StrategyInfo {
  trigger: Trigger;
  accept(f: Features): boolean;
  /** Multiplicador do tamanho padrão. Ausente = sempre 1. */
  size?(f: Features): number;
  exit: ExitRule;
}

/** Dentro de cada família a saída é a mesma: assim só a ENTRADA muda. */
const SWING: ExitRule = { stopPct: 25, targetPct: 50, maxSec: 600 };
const AFTER_GRADUATION: ExitRule = { maxSec: 900 };
/** O alvo é alto de propósito: quem decide a saída é a queda de 20% desde o topo. */
const TRAILING: ExitRule = { trailActivatePct: 0, trailPct: 20, targetPct: 200, maxSec: 3600 };
const COPY: Trigger = { kind: 'carteira', minTokens: 5, topPct: 20 };
/** 1 minuto depois de ir para o PumpSwap. */
/** Link desconhecido não compra: sem ele não dá para saber se o post é recente. */
const noFreshPost = (f: Features): boolean => f.social != null && !hasFreshPost(f);
const GRADUATED: Trigger = { kind: 'graduou', sec: 60 };

/** Depois de graduar, quem lançou menos de 10 perdeu nas duas amostras. Histórico desconhecido conta como pouco. */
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
    why: 'Exclui criador com menos de 10 lançamentos, link de perfil do X e link repetido. Não se confirmou na análise: segue em teste.',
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
    why: 'Compra quando uma carteira entre as 20% melhores compra. Não se confirmou na análise: segue em teste, com notas de vários dias.',
    trigger: COPY,
    accept: () => true,
    exit: SWING,
    control: 'copia-controle',
  },
  {
    id: 'graduou-controle',
    rev: 1,
    name: 'Qualquer token recém-graduado',
    why: 'Compra 1 minuto depois de ir para o PumpSwap e segura 15, sem filtro.',
    trigger: GRADUATED,
    // Mesmos tokens que os filtros conseguem julgar: senão a comparação não é justa.
    accept: (f) => f.social != null,
    exit: AFTER_GRADUATION,
  },
  {
    id: 'graduou-sem-post-novo',
    rev: 1,
    name: 'Graduado sem post recente do X',
    why: 'Exclui token ligado a post com menos de 1h: o sinal que mais desabou na análise.',
    trigger: GRADUATED,
    accept: noFreshPost,
    exit: AFTER_GRADUATION,
    control: 'graduou-controle',
  },
  {
    id: 'graduou-experiente',
    rev: 1,
    name: 'Graduado, sem post recente e criador experiente',
    why: 'Teve média positiva nas duas amostras, mas quase toda de poucos criadores repetidos. Em teste.',
    trigger: GRADUATED,
    accept: (f) => noFreshPost(f) && isSeasoned(f),
    exit: AFTER_GRADUATION,
    control: 'graduou-sem-post-novo',
  },
  {
    id: 'graduou-trailing',
    rev: 1,
    name: 'Graduado sem post recente, vende se cair 20% do topo',
    why: 'Mesma entrada, sem esperar 15 minutos. Pareceu perder menos em poucos tokens: falta confirmar.',
    trigger: GRADUATED,
    accept: noFreshPost,
    exit: TRAILING,
    control: 'graduou-sem-post-novo',
  },
  {
    id: 'graduou-tamanho',
    rev: 1,
    name: 'Graduado, com tamanho pelos sinais',
    why: 'Mesmas entradas de "sem post recente", com aposta 2x se o criador é experiente e 0,5x se não é.',
    trigger: GRADUATED,
    accept: noFreshPost,
    size: (f) => (isSeasoned(f) ? 2 : 0.5),
    exit: AFTER_GRADUATION,
    control: 'graduou-sem-post-novo',
  },
];
