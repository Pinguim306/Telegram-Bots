/**
 * JSON-RPC cru da Solana, para o que o web3.js 1.x não consegue ler.
 *
 * O web3.js só aceita transações `legacy` e `v0`. O pump.fun passou a usar a
 * versão 1: em 578 transações recentes lidas da rede, 555 eram v1. Pedir uma
 * delas com `maxSupportedTransactionVersion: 0` devolve erro, e era esse erro
 * que anulava em silêncio a análise de ligação entre carteiras.
 */

export type RpcCall = <T>(method: string, params: unknown[]) => Promise<T | null>;

/** Maior versão de transação que sabemos interpretar (só lemos contas e saldos). */
export const MAX_TX_VERSION = 1;

/**
 * RPC público usado só como reserva das leituras de análise. Cada nó gratuito
 * recusa coisas diferentes: o oficial corta o histórico de assinaturas depois
 * de ~20 chamadas seguidas, este não lista holders. Um cobre o outro.
 */
export const ANALYSIS_FALLBACK_RPC = 'https://solana-rpc.publicnode.com';
/** Contas que ele aceita por getMultipleAccounts. Acima disso responde 403. */
export const ANALYSIS_FALLBACK_BATCH = 10;

export interface RpcOptions {
  timeoutMs?: number;
  /** Voltas ADICIONAIS por todos os endpoints. */
  retries?: number;
}

/**
 * Cliente mínimo que tenta os endpoints em ordem. A URL do RPC costuma carregar a chave de API, então ela NUNCA
 * entra na mensagem de erro: erro vai para o log, e log é colado em chat.
 */
export function createRpc(endpoints: string[], opts: RpcOptions = {}): RpcCall {
  const { timeoutMs = 5_000, retries = 1 } = opts;
  return async <T>(method: string, params: unknown[]): Promise<T | null> => {
    let reason = 'sem resposta';
    for (let round = 0; round <= retries; round++) {
      if (round > 0) await new Promise((r) => setTimeout(r, 500 * round));
      for (const endpoint of endpoints) {
        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          const json = (await res.json().catch(() => null)) as {
            result?: T;
            error?: { message?: string };
          } | null;
          if (json && json.error === undefined && 'result' in json) return json.result ?? null;
          reason = json?.error?.message?.slice(0, 120) ?? `HTTP ${res.status}`;
        } catch {
          reason = 'falha de rede ou timeout';
        }
      }
    }
    throw new Error(`RPC ${method} falhou: ${reason}`);
  };
}
