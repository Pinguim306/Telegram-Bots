import { describe, expect, it } from 'vitest';
import { loadTraderConfig } from '../src/config.js';
import { assessRisk, type RiskInput } from '../src/risk.js';
import type { OnchainTokenInfo, RugcheckSummary } from '../src/types.js';

const cfg = loadTraderConfig().risk;

const cleanOnchain: OnchainTokenInfo = {
  mintAuthorityActive: false,
  freezeAuthorityActive: false,
  token2022: false,
  dangerousExtensions: [],
  taxingExtensions: [],
  decimals: 6,
  supplyRaw: 1_000_000_000_000n,
  supplyUi: 1_000_000,
};

const cleanRugcheck: RugcheckSummary = {
  available: true,
  rugged: false,
  scoreNormalized: 5,
  dangerFlags: [],
  lpDangerFlags: [],
  warnFlags: [],
  lpLockedPct: 95,
  holderCount: 5_000,
  top10Pct: 22,
};

function input(overrides: Partial<RiskInput> = {}): RiskInput {
  return {
    onchain: cleanOnchain,
    holders: { top1Pct: 4, top10Pct: 25, holderCount: null, source: 'onchain' },
    rugcheck: cleanRugcheck,
    ...overrides,
  };
}

describe('assessRisk', () => {
  it('aprova token limpo', () => {
    const report = assessRisk(input(), cfg);
    expect(report.verdict).toBe('approved');
    expect(report.score).toBe(0);
    expect(report.flags).toHaveLength(0);
  });

  it('veta freeze authority ativa — nenhum score compensa honeypot', () => {
    const report = assessRisk(
      input({ onchain: { ...cleanOnchain, freezeAuthorityActive: true } }),
      cfg,
    );
    expect(report.verdict).toBe('vetoed');
    expect(report.flags.some((f) => f.id === 'freeze_authority' && f.severity === 'veto')).toBe(true);
  });

  it('veta moeda em mayhem mode — e só quando o operador quer', () => {
    const mayhem = input({ onchain: { ...cleanOnchain, mayhem: true } });
    expect(assessRisk(mayhem, cfg).verdict).toBe('vetoed');
    expect(assessRisk(mayhem, { ...cfg, vetoMayhem: false }).verdict).toBe('approved');
  });

  it('veta post do X recente — no limite configurado e só quando ligado', () => {
    const veto = (ageMin: number | null, minPostAgeMin = 60) =>
      assessRisk(input({ post: { ageMin } }), { ...cfg, minPostAgeMin }).verdict;
    expect(cfg.minPostAgeMin).toBe(60);
    expect(veto(23)).toBe('vetoed');
    expect(veto(59.9)).toBe('vetoed');
    expect(veto(60)).toBe('approved');
    expect(veto(null)).toBe('approved'); // não aponta para post nenhum
    expect(veto(23, 0)).toBe('approved');
    expect(assessRisk(input({ post: { ageMin: 59.9 } }), cfg).flags[0]!.label).toContain('59 min');
  });

  it('post ilegível não veta nem pontua, mas aparece', () => {
    const report = assessRisk(input({ post: null }), cfg);
    expect(report).toMatchObject({ verdict: 'approved', score: 0 });
    expect(report.flags.map((f) => f.id)).toEqual(['post_missing']);
  });

  it('veta mint authority ativa', () => {
    const report = assessRisk(input({ onchain: { ...cleanOnchain, mintAuthorityActive: true } }), cfg);
    expect(report.verdict).toBe('vetoed');
  });

  it('veta quando o mint account não pôde ser lido (requireOnchain)', () => {
    const report = assessRisk(input({ onchain: null }), cfg);
    expect(report.verdict).toBe('vetoed');
    expect(report.flags[0]!.id).toBe('onchain_missing');
  });

  it('veta danger do RugCheck (não relacionado a LP)', () => {
    const report = assessRisk(
      input({ rugcheck: { ...cleanRugcheck, dangerFlags: ['Copycat token'] } }),
      cfg,
    );
    expect(report.verdict).toBe('vetoed');
  });

  it('veta token já marcado como rugged', () => {
    const report = assessRisk(input({ rugcheck: { ...cleanRugcheck, rugged: true } }), cfg);
    expect(report.verdict).toBe('vetoed');
    expect(report.flags.some((f) => f.id === 'rugged')).toBe(true);
  });

  it('flag danger de LP NÃO veta — pontua pouco (duplica o sinal de lpLockedPct)', () => {
    const report = assessRisk(
      input({ rugcheck: { ...cleanRugcheck, lpDangerFlags: ['LP Vault unlocked'] } }),
      cfg,
    );
    expect(report.verdict).toBe('approved');
    expect(report.score).toBeLessThanOrEqual(12);
  });

  it('Token-2022 sem extensões perigosas é limpo — é o padrão do pump.fun', () => {
    const report = assessRisk(input({ onchain: { ...cleanOnchain, token2022: true } }), cfg);
    expect(report.verdict).toBe('approved');
    expect(report.score).toBe(0);
  });

  it('extensão honeypot (permanentDelegate/transferHook) veta', () => {
    const report = assessRisk(
      input({
        onchain: { ...cleanOnchain, token2022: true, dangerousExtensions: ['permanentDelegate'] },
      }),
      cfg,
    );
    expect(report.verdict).toBe('vetoed');
    expect(report.flags.some((f) => f.id === 'dangerous_extension')).toBe(true);
  });

  it('extensão de taxa pontua alto mas não veta sozinha', () => {
    const report = assessRisk(
      input({
        onchain: { ...cleanOnchain, token2022: true, taxingExtensions: ['transferFeeConfig'] },
      }),
      cfg,
    );
    expect(report.verdict).toBe('approved');
    expect(report.score).toBe(20);
  });

  it('rejeita concentração de holders acima do teto', () => {
    const report = assessRisk(
      input({
        rugcheck: { ...cleanRugcheck, top10Pct: 80, warnFlags: ['High ownership'] },
        holders: { top1Pct: 40, top10Pct: 85, holderCount: null, source: 'onchain' },
      }),
      cfg,
    );
    expect(report.verdict).toBe('rejected');
    expect(report.flags.some((f) => f.id === 'top10_concentrated')).toBe(true);
  });

  it('curve: circulante concentrado (vault já excluído) REJEITA — era o buraco que deixava bundle passar', () => {
    const report = assessRisk(
      input({
        curve: true,
        rugcheck: { ...cleanRugcheck, top10Pct: null, holderCount: null },
        // Percentuais sobre o CIRCULANTE: uma carteira com 45%, top10 com 88%.
        holders: { top1Pct: 45, top10Pct: 88, holderCount: null, source: 'onchain' },
      }),
      cfg,
    );
    expect(report.verdict).toBe('rejected');
    expect(report.flags.some((f) => f.id === 'curve_top10_concentrated')).toBe(true);
    expect(report.flags.some((f) => f.id === 'curve_top1_concentrated')).toBe(true);
  });

  it('curve: circulante razoavelmente distribuído passa — early buyers dominarem um pouco é normal', () => {
    const report = assessRisk(
      input({
        curve: true,
        rugcheck: { ...cleanRugcheck, top10Pct: null, holderCount: null },
        holders: { top1Pct: 12, top10Pct: 48, holderCount: null, source: 'onchain' },
      }),
      cfg,
    );
    expect(report.verdict).toBe('approved');
    expect(report.flags.filter((f) => f.id.startsWith('curve_top'))).toHaveLength(0);
  });

  it('curve sem leitura de holders é vetada por padrão — não se compra sem saber quem segura', () => {
    const missing = input({
      curve: true,
      holders: null,
      rugcheck: { ...cleanRugcheck, top10Pct: null, holderCount: null },
    });
    const report = assessRisk(missing, cfg);
    expect(report.flags.some((f) => f.id === 'curve_holders_missing')).toBe(true);
    expect(report.verdict).toBe('vetoed');
    // Quem preferir o comportamento antigo desliga no config.
    expect(assessRisk(missing, { ...cfg, requireHolderDistribution: false }).verdict).toBe('approved');
  });

  it('curve: histórico das carteiras que falhou aparece e pontua; não coletado não pontua', () => {
    const base = {
      curve: true,
      rugcheck: { ...cleanRugcheck, top10Pct: null, holderCount: null },
      holders: { top1Pct: 9, top10Pct: 55, holderCount: null, source: 'onchain' as const },
    };
    const ids = (report: { flags: { id: string }[] }) => report.flags.map((f) => f.id);
    expect(ids(assessRisk(input({ ...base, linkage: null }), cfg))).toContain('linkage_missing');
    expect(ids(assessRisk(input(base), cfg))).not.toContain('linkage_missing');
  });

  it('curve: carteiras descartáveis demais no topo rejeitam sozinhas', () => {
    const withFresh = (freshWallets: number) =>
      assessRisk(
        input({
          curve: true,
          rugcheck: { ...cleanRugcheck, top10Pct: null, holderCount: null },
          holders: { top1Pct: 9, top10Pct: 55, holderCount: null, source: 'onchain' },
          linkage: { checkedWallets: 10, sameSlotCluster: 1, sharedFunderCluster: 1, freshWallets },
        }),
        cfg,
      );
    expect(withFresh(cfg.maxFreshWallets).verdict).toBe('approved');
    const report = withFresh(cfg.maxFreshWallets + 1);
    expect(report.verdict).toBe('rejected');
    expect(report.flags.map((f) => f.id)).toEqual(['fresh_wallets']);
  });

  it('curve: carteiras compradas no MESMO bloco (bundle) rejeitam mesmo com concentração ok', () => {
    const report = assessRisk(
      input({
        curve: true,
        rugcheck: { ...cleanRugcheck, top10Pct: null, holderCount: null },
        holders: { top1Pct: 9, top10Pct: 55, holderCount: null, source: 'onchain' },
        linkage: { checkedWallets: 10, sameSlotCluster: 6, sharedFunderCluster: 1, freshWallets: 8 },
      }),
      cfg,
    );
    expect(report.verdict).toBe('rejected');
    expect(report.flags.some((f) => f.id === 'bundle_same_slot')).toBe(true);
  });

  it('curve: carteiras com a mesma carteira-mãe rejeitam; ligação fraca não pontua', () => {
    const linked = assessRisk(
      input({
        curve: true,
        rugcheck: { ...cleanRugcheck, top10Pct: null, holderCount: null },
        holders: { top1Pct: 9, top10Pct: 55, holderCount: null, source: 'onchain' },
        linkage: { checkedWallets: 10, sameSlotCluster: 2, sharedFunderCluster: 5, freshWallets: 7 },
      }),
      cfg,
    );
    expect(linked.verdict).toBe('rejected');
    expect(linked.flags.some((f) => f.id === 'shared_funder')).toBe(true);

    const ok = assessRisk(
      input({
        curve: true,
        rugcheck: { ...cleanRugcheck, top10Pct: null, holderCount: null },
        holders: { top1Pct: 9, top10Pct: 55, holderCount: null, source: 'onchain' },
        linkage: { checkedWallets: 10, sameSlotCluster: 2, sharedFunderCluster: 2, freshWallets: 2 },
      }),
      cfg,
    );
    expect(ok.flags.filter((f) => f.id === 'bundle_same_slot' || f.id === 'shared_funder')).toHaveLength(0);
    expect(ok.verdict).toBe('approved');
  });

  it('na curve, mint/freeze/extensões continuam vetando — são a defesa real', () => {
    const report = assessRisk(
      input({ curve: true, onchain: { ...cleanOnchain, freezeAuthorityActive: true } }),
      cfg,
    );
    expect(report.verdict).toBe('vetoed');
  });

  it('prefere o top10 do RugCheck (que exclui vaults) ao do RPC cru', () => {
    // RPC cru mostra 60% (inclui o vault do pool); RugCheck mostra 20%.
    const report = assessRisk(
      input({
        rugcheck: { ...cleanRugcheck, top10Pct: 20 },
        holders: { top1Pct: 45, top10Pct: 60, holderCount: null, source: 'onchain' },
      }),
      cfg,
    );
    expect(report.flags.some((f) => f.id === 'top10_concentrated')).toBe(false);
    // E o top1 do RPC não é usado quando o RugCheck cobre a concentração.
    expect(report.flags.some((f) => f.id === 'top1_concentrated')).toBe(false);
  });

  it('RugCheck fora do ar penaliza score mas não bloqueia (requireRugcheck=false)', () => {
    const report = assessRisk(input({ rugcheck: { available: false, reason: 'timeout' } }), cfg);
    expect(report.verdict).toBe('approved');
    expect(report.score).toBeGreaterThan(0);
  });

  it('acumula sinais médios até rejeitar', () => {
    const report = assessRisk(
      input({
        onchain: { ...cleanOnchain, taxingExtensions: ['transferFeeConfig'] },
        holders: null,
        rugcheck: {
          available: true,
          rugged: false,
          scoreNormalized: 70,
          dangerFlags: [],
          lpDangerFlags: [],
          warnFlags: ['Mutable metadata', 'New token'],
          lpLockedPct: 10,
          holderCount: 50,
          top10Pct: null,
        },
      }),
      { ...cfg, requireHolderDistribution: false },
    );
    // 10 (t22) + 10 (holders) + 20 (score alto) + 10 (warns) + 12 (LP) + 12 (poucos holders) > 40
    expect(report.verdict).toBe('rejected');
    expect(report.score).toBeGreaterThan(cfg.maxScore);
  });
});
