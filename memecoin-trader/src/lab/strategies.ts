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

/** Saída comum às estratégias de curve: assim só a ENTRADA muda entre elas. */
const SWING: ExitRule = { stopPct: 25, targetPct: 50, maxSec: 600 };
const COPY: Trigger = { kind: 'carteira', minTokens: 5, topPct: 20 };
/** Post que acabou de sair: o token foi criado em cima da notícia. */
const FRESH_POST_MIN = 60;

const launches = (f: Features): number => f.creator?.launches ?? 0;
const hasFreshPost = (f: Features): boolean =>
  f.social?.kind === 'post' && (f.social.postAgeMin ?? 0) < FRESH_POST_MIN;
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
    id: 'criador-em-serie',
    rev: 1,
    name: 'Criador com 10+ lançamentos',
    why: 'Quem lança muito foi menos ruim que estreante na análise de dezembro.',
    trigger: { kind: 'idade', sec: 60 },
    accept: (f) => launches(f) >= 10,
    exit: SWING,
    control: 'minuto-controle',
  },
  {
    id: 'link-limpo',
    rev: 1,
    name: 'Sem link de perfil nem repetido',
    why: 'Token que só aponta para um perfil do X, ou reaproveita link de outro token, foi pior.',
    trigger: { kind: 'idade', sec: 60 },
    accept: (f) => f.social != null && !hasWeakLink(f),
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
    id: 'copia-1min',
    rev: 1,
    name: 'Copiar e sair em 1 minuto',
    why: 'Mesma entrada, com saída rápida: a maioria dos tokens cai depois do primeiro minuto.',
    trigger: COPY,
    accept: () => true,
    exit: { maxSec: 60 },
    control: 'copia-controle',
  },
  {
    id: 'copia-tamanho',
    rev: 1,
    name: 'Copiar, com tamanho pela nota',
    why: 'Mesma entrada, mas aposta de 0,5x a 2x conforme a nota da carteira, do criador e do link.',
    trigger: COPY,
    accept: () => true,
    size: (f) => {
      let points = 0;
      if ((f.leader?.score ?? 0) > 10) points++;
      if (launches(f) >= 10) points++;
      if (hasWeakLink(f)) points--;
      return points >= 2 ? 2 : points === 1 ? 1 : 0.5;
    },
    exit: SWING,
    control: 'copia',
  },
  {
    id: 'graduou-controle',
    rev: 1,
    name: 'Qualquer token recém-graduado',
    why: 'Compra 1 minuto depois de ir para o PumpSwap e segura 5: a pista antiga, sem filtro.',
    trigger: { kind: 'graduou', sec: 60 },
    accept: () => true,
    exit: { maxSec: 300 },
  },
  {
    id: 'graduou-filtrado',
    rev: 1,
    name: 'Graduado sem post recente e sem cair',
    why: 'Exclui os dois sinais que mais desabaram: post do X com menos de 1h e queda no primeiro minuto.',
    trigger: { kind: 'graduou', sec: 60 },
    accept: (f) => f.social != null && !hasFreshPost(f) && f.chg60 > 0,
    exit: { maxSec: 300 },
    control: 'graduou-controle',
  },
];
