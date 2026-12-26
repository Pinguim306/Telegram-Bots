import type { HolderAccount } from './holders.js';
import { MAX_TX_VERSION, type RpcCall } from './rpc.js';

/**
 * Ligação entre as carteiras que holdam um token — o detector de BUNDLE.
 *
 * Concentração sozinha não pega o caso real: dez carteiras "diferentes" com
 * 8% cada parecem distribuição saudável, mas se todas compraram no MESMO
 * bloco ou foram fundadas pela MESMA carteira-mãe, é um sniper só, fatiado.
 * Era exatamente o perfil dos tokens que mais custaram nos trades analisados.
 *
 * Três sinais, todos bounded em custo de RPC:
 *
 *  1. MESMO BLOCO: a conta de token de um holder nasce na primeira compra —
 *     o slot da transação mais ANTIGA dela diz quando o holder entrou.
 *     Várias contas do topo nascendo no mesmo slot (±tolerância) = bundle.
 *  2. FINANCIADOR COMUM: a primeira transação de uma carteira recém-criada é
 *     paga por quem a fundou (ela não tinha SOL para a taxa). Fee payer da
 *     transação mais antiga = carteira-mãe. Vários holders com a mesma mãe
 *     = cluster.
 *
 *  3. CARTEIRA DESCARTÁVEL: dono com menos de HISTORY_LIMIT transações na vida
 *     inteira. Em 71 lançamentos gravados, os que tinham 3 ou mais entre os 10
 *     maiores compradores iniciais renderam -34% por trade, contra -14% nos
 *     demais. É indício, não prova: amostra de uma noite só.
 *
 * Falha nunca derruba o tick, mas também nunca passa por "limpo": se boa parte
 * das carteiras não respondeu, o resultado é null e o risco pontua a ausência.
 */

export interface LinkageReport {
  /** Quantas carteiras do topo tiveram o histórico lido de fato. */
  checkedWallets: number;
  /** Maior nº de carteiras cuja PRIMEIRA compra caiu no mesmo slot (±tolerância). */
  sameSlotCluster: number;
  /** Maior nº de carteiras fundadas pela mesma carteira-mãe. */
  sharedFunderCluster: number;
  /** Carteiras descartáveis (menos de HISTORY_LIMIT transações) entre as checadas. */
  freshWallets: number;
}

/** Maior aglomerado de valores dentro de `tolerance` — exportada para teste. */
export function maxCluster(values: number[], tolerance: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  let best = 1;
  let start = 0;
  for (let end = 0; end < sorted.length; end++) {
    while (sorted[end]! - sorted[start]! > tolerance) start++;
    best = Math.max(best, end - start + 1);
  }
  return best;
}

/** Maior contagem de um mesmo valor não-nulo — exportada para teste. */
export function maxSharedCount(values: (string | null)[]): number {
  const tally = new Map<string, number>();
  let best = 0;
  for (const v of values) {
    if (v === null) continue;
    const n = (tally.get(v) ?? 0) + 1;
    tally.set(v, n);
    best = Math.max(best, n);
  }
  return best;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Histórico curto o suficiente para "primeira transação" ser confiável.
 * Sniper de bundle usa carteira descartável — poucas transações por definição.
 * Carteira antiga (histórico >= limite) fica fora dos dois sinais: não dá para
 * saber a origem sem paginar o histórico inteiro, e ela não é o perfil-alvo.
 */
export const HISTORY_LIMIT = 25;
/** Abaixo desta fração de históricos lidos, a análise não vale como resposta. */
const MIN_COVERAGE = 0.7;

export interface LinkageOptions {
  /** Quantas contas do topo checar (teto de custo de RPC). */
  topN: number;
  /** Tolerância de slots para contar como "mesmo bloco" (~0,4s por slot). */
  slotTolerance: number;
}

interface SignatureInfo {
  signature: string;
  slot: number;
}

interface FunderTx {
  transaction: { message: { accountKeys: { pubkey: string }[] } };
}

/**
 * Analisa a ligação entre os maiores holders. `holders` vem ordenado do maior
 * para o menor e já sem as contas estruturais (vault da curve).
 */
export async function analyzeHolderLinkage(
  rpc: RpcCall,
  holders: HolderAccount[],
  opts: LinkageOptions,
): Promise<LinkageReport | null> {
  const top = holders.slice(0, opts.topN);
  if (top.length < 3) return null; // pouco a ligar

  // undefined = o RPC não respondeu; lista vazia = respondeu que não há histórico.
  const history = (address: string): Promise<SignatureInfo[] | undefined> =>
    rpc<SignatureInfo[]>('getSignaturesForAddress', [address, { limit: HISTORY_LIMIT }]).then(
      (sigs) => sigs ?? undefined,
      () => undefined,
    );
  /** Histórico cheio = conta antiga demais para saber qual foi a primeira. */
  const oldest = (sigs: SignatureInfo[] | undefined): SignatureInfo | null =>
    sigs && sigs.length > 0 && sigs.length < HISTORY_LIMIT ? sigs[sigs.length - 1]! : null;

  // Sinal 1: slot da PRIMEIRA aquisição de cada conta de token.
  const accountHistories = await mapLimit(top, 5, (h) => history(h.address));

  // Sinais 2 e 3: quem PAGOU a primeira transação de cada dono (carteira-mãe),
  // e quantos donos quase não têm histórico.
  const owners = [...new Set(top.map((h) => h.owner))];
  const ownerHistories = await mapLimit(owners, 5, history);
  const funders = await mapLimit(owners, 5, async (owner) => {
    const first = oldest(ownerHistories[owners.indexOf(owner)]);
    if (!first) return null;
    const tx = await rpc<FunderTx>('getTransaction', [
      first.signature,
      {
        encoding: 'jsonParsed',
        commitment: 'confirmed',
        maxSupportedTransactionVersion: MAX_TX_VERSION,
      },
    ]).catch(() => null);
    const feePayer = tx?.transaction.message.accountKeys[0]?.pubkey ?? null;
    // A própria carteira pagando a primeira tx = auto-fundada por fora (CEX
    // etc.) — sem mãe rastreável por este caminho.
    return feePayer !== owner ? feePayer : null;
  });

  const answered = (list: (SignatureInfo[] | undefined)[]): number =>
    list.filter((sigs) => sigs !== undefined).length;
  if (
    answered(accountHistories) < top.length * MIN_COVERAGE ||
    answered(ownerHistories) < owners.length * MIN_COVERAGE
  ) {
    return null;
  }

  return {
    checkedWallets: answered(ownerHistories),
    sameSlotCluster: maxCluster(
      accountHistories.flatMap((sigs) => oldest(sigs)?.slot ?? []),
      opts.slotTolerance,
    ),
    sharedFunderCluster: maxSharedCount(funders),
    freshWallets: ownerHistories.filter((sigs) => oldest(sigs) !== null).length,
  };
}
