-- Portfol.io 0043 - BPI Dinamico + BPI Universal: the 31 Oct 2026 reports,
-- classified position by position (asset class, geography, currency), the
-- fund facts and costs from the factsheets, and a currency look-through that
-- understands hedging.
--
-- What changes
--   1. detailed_portfolio_holdings gets asset_class, sub_class and
--      currency_exposure per position. The 31 Oct 2026 Carteira Detalhada of
--      BPI Dinamico (106 positions) and BPI Universal (24) is loaded with
--      every position classified (js/importer/geoClassifier.js is the single
--      source of those labels; each row below is its output). Bottom-up the
--      asset classes reconcile with BPI's own factsheet split: Universal
--      exactly, Dinamico within 0.3 pp per class.
--   2. Currency: a position keeps its own currency when it is NOT just the
--      look-through of its countries - EUR-hedged share classes and euro bond
--      funds are EUR, gold / commodities / USD paper are USD. Everything else
--      still follows the country look-through. geography_contributions() now
--      carries that currency; public_portfolio_geography() and
--      portfolio_geography_detail() return it as a new column.
--   3. Geography labels for funds that are neither one country nor "World":
--      Euro Area (MSCI EMU country weights, 2026-10-30: euro bond funds are
--      not UK/Swiss), Latin America (MSCI Latin America 10/40, 2026-04-30),
--      Asia ex Japan and Iberia (spread over the portfolio's own reported
--      countries of that group, like Asia / Emerging Markets).
--   4. security_details for the two funds: fees, risk class, returns, asset
--      mix, AUM, settlement, minimums and the early-exit fee, from the
--      31 Oct 2026 Ficha Mensal. top_holdings / all_holdings are refreshed.
--   5. costs: BPI Dinamico's "TER 0.835%" was really the MANAGEMENT fee
--      (Ficha Mensal: Comissao de Gestao 0.835%) - relabelled, and the
--      31 Oct 2026 figures added. Direct fees only: a fund-of-funds' own
--      underlying funds charge on top of this and the monthly factsheet does
--      not itemise that.
--
-- Idempotent (re-running replaces the same 31 Oct snapshot, never duplicates).
-- Run once in the Supabase SQL Editor.

-- =========================================================================
-- 1. Columns
-- =========================================================================
alter table detailed_portfolio_holdings add column if not exists asset_class text;
alter table detailed_portfolio_holdings add column if not exists sub_class text;
alter table detailed_portfolio_holdings add column if not exists currency_exposure text;
comment on column detailed_portfolio_holdings.asset_class is
  'Equities | Bonds | Alternatives | Cash | Unclassified - the app''s four classes (matches the BPI factsheet split).';
comment on column detailed_portfolio_holdings.sub_class is
  'Finer class, e.g. Government bonds, Corporate bonds, High-yield credit, Long/short equity, Gold & commodities, Money market.';
comment on column detailed_portfolio_holdings.currency_exposure is
  'ISO currency the position is really exposed to when that is not the look-through of its countries (EUR for EUR-hedged classes and euro bond funds, USD for gold/commodities/USD paper). NULL = unhedged, follow the country look-through.';

alter table security_details add column if not exists risk_class smallint;
alter table security_details add column if not exists return_ytd_pct numeric;
alter table security_details add column if not exists min_subscription_eur numeric;
alter table security_details add column if not exists min_additional_eur numeric;
alter table security_details add column if not exists subscription_settlement_days smallint;
alter table security_details add column if not exists redemption_settlement_days smallint;
alter table security_details add column if not exists early_exit_fee_note text;
alter table security_details add column if not exists cost_notes text;
comment on column security_details.risk_class is 'Summary risk indicator, 1 (lowest) to 7 (highest), as printed on the factsheet.';
comment on column security_details.cost_notes is 'Plain-language caveat on how complete the cost figures are (e.g. direct fees only, underlying funds extra).';

-- =========================================================================
-- 2. Geography + currency
-- =========================================================================
-- Countries needed for the Latin America proxy.
insert into geo_countries (country, iso, region, groups) values
  ('Chile',    152, 'Emerging Markets', '{"Emerging Markets","Latin America"}'),
  ('Peru',     604, 'Emerging Markets', '{"Emerging Markets","Latin America"}'),
  ('Colombia', 170, 'Emerging Markets', '{"Emerging Markets","Latin America"}')
on conflict (country) do nothing;

-- Group tags the pro-rata spreads use.
update geo_countries set groups = '{"Emerging Markets","Latin America"}' where country in ('Brazil', 'Mexico');
update geo_countries set groups = '{Asia,"Emerging Markets","Asia ex Japan"}' where country in ('China', 'Taiwan', 'South Korea', 'India');
update geo_countries set groups = '{Europe,Iberia,"Euro Area"}' where country in ('Spain', 'Portugal');
update geo_countries set groups = '{Europe,"Euro Area"}' where country in ('Germany', 'France', 'Italy', 'Netherlands', 'Belgium', 'Finland', 'Ireland');

delete from geography_proxy_weights where label = 'Latin America';
insert into geography_proxy_weights (label, country, weight_pct, source) values
  ('Latin America', 'Brazil',   61.96, 'MSCI Latin America 10/40 factsheet, 2026-04-30 (benchmark of iShares MSCI EM Latin America UCITS ETF)'),
  ('Latin America', 'Mexico',   24.75, 'MSCI Latin America 10/40 factsheet, 2026-04-30'),
  ('Latin America', 'Chile',     6.54, 'MSCI Latin America 10/40 factsheet, 2026-04-30'),
  ('Latin America', 'Peru',      4.88, 'MSCI Latin America 10/40 factsheet, 2026-04-30'),
  ('Latin America', 'Colombia',  1.87, 'MSCI Latin America 10/40 factsheet, 2026-04-30');

-- Euro-denominated bond / equity funds sit in the euro area, not in all of
-- Europe (no UK / Switzerland). MSCI EMU country mix; its "other" 9.64% is
-- spread over the other euro countries the portfolio is reported in.
delete from geography_proxy_weights where label = 'Euro Area';
insert into geography_proxy_weights (label, country, weight_pct, source) values
  ('Euro Area', 'France',      27.60, 'MSCI EMU Index factsheet, 2026-10-30'),
  ('Euro Area', 'Germany',     26.08, 'MSCI EMU Index factsheet, 2026-10-30'),
  ('Euro Area', 'Netherlands', 16.29, 'MSCI EMU Index factsheet, 2026-10-30'),
  ('Euro Area', 'Spain',       11.16, 'MSCI EMU Index factsheet, 2026-10-30'),
  ('Euro Area', 'Italy',        9.23, 'MSCI EMU Index factsheet, 2026-10-30'),
  ('Euro Area', null,           9.64, 'MSCI EMU Index factsheet, 2026-10-30: all other countries');

drop function if exists public_portfolio_geography();
drop function if exists portfolio_geography_detail();
drop function if exists geography_contributions();

-- Internal: per-security rows. Not callable by anon/authenticated directly.
-- `currency` is the explicit currency exposure (NULL = look through the
-- country); it travels with the weight through every proxy spread.
create function geography_contributions()
returns table(security_id uuid, country text, region text, currency text, contribution numeric, method text)
language sql
security definer
set search_path = public
stable
as $$
  with latest_val as (
    select distinct on (v.security_id) v.security_id, v.value_eur
    from valuations v
    order by v.security_id, v.date desc, v.created_at desc
  ),
  invested as (
    select lv.security_id, lv.value_eur
    from latest_val lv join securities s on s.id = lv.security_id
    where s.type <> 'Cash' and lv.value_eur > 0
  ),
  total as (select coalesce(sum(value_eur), 0) as t from invested),
  weights as (
    select i.security_id, i.value_eur / nullif(t.t, 0) as w
    from invested i cross join total t
  ),
  bpi_latest as (
    select distinct on (h.security_id) h.security_id, h.report_date
    from detailed_portfolio_holdings h
    order by h.security_id, h.report_date desc
  ),
  bpi as (
    select h.security_id,
           coalesce(h.exposure_country, 'Unknown') as label,
           h.currency_exposure as ccy,
           sum(h.market_value) as mv,
           sum(sum(h.market_value)) over (partition by h.security_id) as tot
    from detailed_portfolio_holdings h
    join bpi_latest b on b.security_id = h.security_id and b.report_date = h.report_date
    group by h.security_id, h.exposure_country, h.currency_exposure
  ),
  etf_latest as (
    select distinct on (e.security_id) e.security_id, e.as_of
    from security_country_exposure e
    order by e.security_id, e.as_of desc
  ),
  etf as (
    select e.security_id, e.country as label, e.weight_pct / 100.0 as share
    from security_country_exposure e
    join etf_latest l on l.security_id = e.security_id and l.as_of = e.as_of
  ),
  shares as (
    select b.security_id, b.label, b.ccy, b.mv / nullif(b.tot, 0) as share, 'bpi'::text as src from bpi b
    union all
    select e.security_id, e.label, null::text, e.share, 'index'::text from etf e
    union all
    select w.security_id, 'Unknown', null::text, 1.0, 'none'::text
    from weights w
    where w.security_id not in (select security_id from bpi)
      and w.security_id not in (select security_id from etf)
  ),
  raw as (
    select s.security_id, s.label, s.ccy, s.src, w.w * s.share as amt, (g.country is not null) as is_real
    from weights w
    join shares s on s.security_id = w.security_id
    left join geo_countries g on g.country = s.label
    where w.w * s.share > 0
  ),
  direct as (
    select r.security_id, r.label as country, r.ccy, r.src, sum(r.amt) as contribution
    from raw r where r.is_real
    group by r.security_id, r.label, r.ccy, r.src
  ),
  pool as (
    select d.country, sum(d.contribution) as p, g.groups
    from direct d join geo_countries g on g.country = d.country
    group by d.country, g.groups
  ),
  pool_index as (
    select d.country, sum(d.contribution) as p, g.groups
    from direct d join geo_countries g on g.country = d.country
    where d.src = 'index'
    group by d.country, g.groups
  ),
  global_pool as (
    select * from pool_index
    union all
    select * from pool where not exists (select 1 from pool_index)
  ),
  pending as (
    select r.security_id, r.label, r.ccy, sum(r.amt) as amt
    from raw r where not r.is_real
    group by r.security_id, r.label, r.ccy
  ),
  other_reported as (
    -- reported countries of the label's group NOT itemised in the proxy table:
    -- they share the proxy's own "all other countries" slice, pro rata
    select l.label, pl.country, pl.p
    from (values ('Europe'), ('Euro Area')) l(label)
    join pool pl on l.label = any(pl.groups)
    where pl.country not in (select w.country from geography_proxy_weights w where w.label = l.label and w.country is not null)
  ),
  spread as (
    -- Labels with their own country mix in geography_proxy_weights (Europe:
    -- MSCI Europe; Euro Area: MSCI EMU; Latin America: MSCI Latin America 10/40)
    select pe.security_id, wp.country, pe.ccy, pe.amt * wp.weight_pct / 100.0 as contribution
    from pending pe
    join geography_proxy_weights wp on wp.label = pe.label and wp.country is not null
    where pe.label in ('Europe', 'Euro Area', 'Latin America')
    union all
    -- The un-itemised remainder of Europe / Euro Area over the other reported
    -- countries of that group
    select pe.security_id, orp.country, pe.ccy,
           pe.amt * (select w.weight_pct from geography_proxy_weights w where w.label = pe.label and w.country is null) / 100.0
             * orp.p / sum(orp.p) over (partition by pe.security_id, pe.label, pe.ccy)
    from pending pe
    join other_reported orp on orp.label = pe.label
    where pe.label in ('Europe', 'Euro Area')
    union all
    -- Emerging Markets / Asia / Asia ex Japan / Iberia: the portfolio's own
    -- reported countries of that group, pro rata
    select pe.security_id, pl.country, pe.ccy,
           pe.amt * pl.p / sum(pl.p) over (partition by pe.security_id, pe.label, pe.ccy) as contribution
    from pending pe
    join pool pl on pe.label in ('Emerging Markets', 'Asia', 'Asia ex Japan', 'Iberia')
                and case
                      when exists (select 1 from pool p2 where pe.label = any(p2.groups))
                        then pe.label = any(pl.groups)
                      else true
                    end
    union all
    -- World / Global / Unknown / un-itemised remainder: the index-ETF mix
    select pe.security_id, gp.country, pe.ccy,
           pe.amt * gp.p / sum(gp.p) over (partition by pe.security_id, pe.label, pe.ccy) as contribution
    from pending pe
    join global_pool gp on pe.label not in ('Europe', 'Euro Area', 'Latin America', 'Emerging Markets', 'Asia', 'Asia ex Japan', 'Iberia')
  )
  select d.security_id, d.country, g.region, d.ccy, sum(d.contribution), 'reported'::text
  from direct d join geo_countries g on g.country = d.country
  group by d.security_id, d.country, g.region, d.ccy
  union all
  select s.security_id, s.country, g.region, s.ccy, sum(s.contribution), 'proxy'::text
  from spread s join geo_countries g on g.country = s.country
  group by s.security_id, s.country, g.region, s.ccy;
$$;
revoke all on function geography_contributions() from public, anon, authenticated;

-- Public aggregate (no security identity): (country, region, currency,
-- weight, how much of it is a proxy), as % of the invested portfolio.
create function public_portfolio_geography()
returns table(country text, region text, weight_pct numeric, proxy_pct numeric, currency text)
language sql
security definer
set search_path = public
stable
as $$
  select c.country, c.region,
         round((sum(c.contribution) * 100)::numeric, 2) as weight_pct,
         round((sum(case when c.method = 'proxy' then c.contribution else 0 end) * 100)::numeric, 2) as proxy_pct,
         c.currency
  from geography_contributions() c
  group by c.country, c.region, c.currency
  having sum(c.contribution) > 0
  order by 3 desc;
$$;
revoke all on function public_portfolio_geography() from public;
grant execute on function public_portfolio_geography() to anon, authenticated;

-- Per-security detail ("which securities are exposed to Portugal"): the
-- owner only. Returns nothing unless the caller is a signed-in portfolio owner.
create function portfolio_geography_detail()
returns table(security_id uuid, country text, region text, weight_pct numeric, method text, currency text)
language sql
security definer
set search_path = public
stable
as $$
  select c.security_id, c.country, c.region,
         round((c.contribution * 100)::numeric, 3) as weight_pct, c.method, c.currency
  from geography_contributions() c
  where auth.uid() is not null
    and exists (select 1 from portfolios p where p.user_id = auth.uid());
$$;
revoke all on function portfolio_geography_detail() from public, anon;
grant execute on function portfolio_geography_detail() to authenticated;

-- =========================================================================
-- 3. The 31 Oct 2026 detailed portfolios, classified
-- =========================================================================

-- ---------------------------------------------------------------------
-- BPI Dinâmico: 106 positions, fund NAV EUR 144,620,564.45
-- ---------------------------------------------------------------------
delete from detailed_portfolio_holdings where security_id = '4bf58d69-b47b-4a02-8153-bde834e126ee' and report_date = '2026-10-31';
insert into detailed_portfolio_holdings (security_id, report_date, category_path, holding_name, currency, quantity, price, price_type, market_value, weight_pct, exposure_country, exposure_region, asset_class, sub_class, currency_exposure, source) values
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados nacionais > Obrigações diversas', 'BANCO COMERC PORTUGUES 8.75% 05.03.33 CALL', 'EUR', 200000, 105.03, 'pct_of_nominal', 221562.85, 0.1532, 'Portugal', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados nacionais > Obrigações diversas', 'CRL CREDITO AGRICOLA MUT 3.625% 29.01.30 CALL', 'EUR', 100000, 98.75, 'pct_of_nominal', 101484.16, 0.0702, 'Portugal', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados nacionais > Unidades de participação/ações de OIC que não OII', 'BPI IMPACTO CLIMA - AÇÕES CLASE M', 'EUR', 158569.206, 8.07, 'unit_price', 1279908.79, 0.885, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados nacionais > Unidades de participação/ações de OIC que não OII', 'BPI IMPACTO CLIMA - OBRIGAÇÕES CLASE M', 'EUR', 60106.851, 5.3, 'unit_price', 318782.1, 0.2204, 'World', 'World', 'Bonds', 'Aggregate bonds', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados nacionais > Unidades de participação/ações de OIC que não OII', 'BPI OBRIGACOES MUNDIAIS O DE INVESTIMENTO ABERTO-M', 'EUR', 166145.59, 5.72, 'unit_price', 950565.44, 0.6573, 'World', 'World', 'Bonds', 'Aggregate bonds', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Títulos de dívida pública', 'BUNDESREPUB. DEUTSCHLAND 2.5% 15.02.35', 'EUR', 1056538.69, 94.62, 'pct_of_nominal', 1018335.55, 0.7041, 'Germany', 'Europe', 'Bonds', 'Government bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Títulos de dívida pública', 'BUNDESREPUB. DEUTSCHLAND 2.6% 15.05.41', 'EUR', 2708409.08, 89.28, 'pct_of_nominal', 2450618.25, 1.6945, 'Germany', 'Europe', 'Bonds', 'Government bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Títulos de dívida pública', 'DEUTSCHLAND I/L BOND I/L 0.5% 15.04.30', 'EUR', 4258181.83, 99.24, 'pct_of_nominal', 5674524.97, 3.9237, 'Germany', 'Europe', 'Bonds', 'Inflation-linked bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Títulos de dívida pública', 'NETHERLANDS GOVERNMENT 0.5% 15.01.40', 'EUR', 2320351, 67.83, 'pct_of_nominal', 1583126.54, 1.0947, 'Netherlands', 'Europe', 'Bonds', 'Government bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Títulos de dívida pública', 'SPAIN LETRAS DEL TESORO 0% 15.01.27', 'EUR', 1633000, 99.48, 'pct_of_nominal', 1624557.39, 1.1233, 'Spain', 'Europe', 'Cash', 'Treasury bills (<1y)', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Outros fundos públicos e equiparados', 'EUROPEAN INVESTMENT BANK 3.75% 14.02.33', 'USD', 701000, 94.21, 'pct_of_nominal', 596173.67, 0.4122, 'Europe', 'Europe', 'Bonds', 'Supranational bonds', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Outros fundos públicos e equiparados', 'EUROPEAN UNION 0.4% 04.02.37', 'EUR', 1249024, 70.43, 'pct_of_nominal', 883369.65, 0.6108, 'Europe', 'Europe', 'Bonds', 'Supranational bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Obrigações diversas', 'ABN AMRO BANK NV FRN 15.01.27', 'EUR', 100000, 100.08, 'pct_of_nominal', 100223.73, 0.0693, 'Netherlands', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Obrigações diversas', 'BANCA INTESA SPA 0% 17.02.28', 'EUR', 0.69, 95.33, 'pct_of_nominal', 0.66, 0, 'Italy', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Obrigações diversas', 'EDP SERVICIOS FIN ESP SA 3.5% 16.07.30 CALL', 'EUR', 100000, 98.58, 'pct_of_nominal', 99609.03, 0.0689, 'Portugal', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Obrigações diversas', 'ING-DIBA AG 3.25% 15.02.28', 'EUR', 300000, 99.88, 'pct_of_nominal', 306536.28, 0.212, 'Germany', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Obrigações diversas', 'REN FINANCE BV 3.375% 18.02.34 CALL', 'EUR', 100000, 95.09, 'pct_of_nominal', 97444.88, 0.0674, 'Portugal', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Obrigações diversas', 'REN FINANCE BV 3.5% 27.02.32 CALL', 'EUR', 200000, 97.38, 'pct_of_nominal', 199474.81, 0.1379, 'Portugal', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Ações', 'ISHARES PHYSICAL GOLD ETC', 'USD', 55426, 75.64, 'unit_price', 3752492.02, 2.5947, 'Global', 'Global', 'Alternatives', 'Gold & commodities', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'AB FCP II EMERGMKTS VALUE PTF-S1 EUR ACC', 'EUR', 8305.88, 86.54, 'unit_price', 718790.86, 0.497, 'Emerging Markets', 'Emerging Markets', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'AMUNDI CORE EURO GOVERNMENT BOND UCITS ETF', 'EUR', 13205, 48.34, 'unit_price', 638263.68, 0.4413, 'Euro Area', 'Europe', 'Bonds', 'Government bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'AMUNDI EUR CORPORATE BOND ESG UCITS ETF', 'EUR', 70096, 53.7, 'unit_price', 3764155.2, 2.6028, 'Euro Area', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'AMUNDI US BND-I EUR ACC HDGD', 'EUR', 534.377, 971.21, 'unit_price', 518992.29, 0.3589, 'United States', 'North America', 'Bonds', 'Aggregate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'AQR UCITS IIAQR ADAPTIVE EQ MKTNEUTRAL-RAU USD ACC', 'USD', 5018.099, 129.34, 'unit_price', 580955.7, 0.4017, 'World', 'World', 'Alternatives', 'Market neutral', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'BDL REMPART EUROPE-I EUR ACC', 'EUR', 2866, 191.03, 'unit_price', 547491.98, 0.3786, 'Europe', 'Europe', 'Alternatives', 'Long/short equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'BLACKROCK GLB GLB HY BND-I2 EUR ACC', 'EUR', 28741.56, 12.35, 'unit_price', 354958.27, 0.2454, 'World', 'World', 'Bonds', 'High-yield credit', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'BLACKROCK GLB WRLD HEALTHSCIENCE-I2 EUR ACC', 'EUR', 80342.74, 18.34, 'unit_price', 1473485.85, 1.0189, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'BLUEBAY BLUEBAY IG EURO AGGREGATE BND-Q EUR ACC', 'EUR', 9562.39, 113.86, 'unit_price', 1088773.73, 0.7528, 'Euro Area', 'Europe', 'Bonds', 'Aggregate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'BNY MELLON GLB PLCBNY MELLON US MUN-W EUR ACC HDGD', 'EUR', 362889, 1.02, 'unit_price', 370872.56, 0.2564, 'United States', 'North America', 'Bonds', 'Municipal bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'BPI OPORT.-M', 'EUR', 124041.469, 11.8, 'unit_price', 1464185.5, 1.0124, 'Unknown', 'Unknown', 'Unclassified', 'Not identified', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'CAIXABANK GLB INVESTMENT BPI ALTERNATIVE-M EUR ACC', 'EUR', 494128.466, 10.65, 'unit_price', 5260985.78, 3.6378, 'Iberia', 'Europe', 'Alternatives', 'Long/short equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'CAIXABANK GLB INVESTMENT BPI EUROPE FINA-M EUR ACC', 'EUR', 116457.85, 11.33, 'unit_price', 1319583.9, 0.9124, 'Europe', 'Europe', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'CAIXABANK GLB INVESTMENT BPI HIGH INCOME-I EUR ACC', 'EUR', 45801.803, 12.44, 'unit_price', 569682.83, 0.3939, 'World', 'World', 'Bonds', 'High-yield credit', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'CAIXABANK GLB INVESTMENT BPI IBERIA-M EUR ACC', 'EUR', 139424.249, 17.49, 'unit_price', 2438390.69, 1.6861, 'Iberia', 'Europe', 'Equities', 'Equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'CAIXABANK GLB INVESTMENT BPI TECH REVOLU-M EUR ACC', 'EUR', 84879.345, 14.79, 'unit_price', 1255280.63, 0.868, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'DNCA INVEST ALPHA BNDS-F EUR ACC', 'EUR', 31333.143, 140.34, 'unit_price', 4397293.3, 3.0406, 'Euro Area', 'Europe', 'Alternatives', 'Absolute-return bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'EDMOND DE ROTHSCHILD BIG DATA-P EUR ACC', 'EUR', 1775.122, 205.09, 'unit_price', 364059.77, 0.2517, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ELEVA UCITS ELEVA ABS RET EUROPE-R EUR ACC', 'EUR', 2082.03, 168, 'unit_price', 349781.04, 0.2419, 'Europe', 'Europe', 'Alternatives', 'Long/short equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'GMO INVESTMENTS ICAV GMO EQ DISLOCATION -K EUR ACC', 'EUR', 39885.622, 28.12, 'unit_price', 1121583.69, 0.7755, 'World', 'World', 'Alternatives', 'Long/short equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'GOLDMAN SACHS EMERGMKTS ENHANCED IDX SUS-I EUR ACC', 'EUR', 24, 8379.42, 'unit_price', 201106.08, 0.1391, 'Emerging Markets', 'Emerging Markets', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'GOLDMAN SACHS GOLDMAN SACHS EUROPE CORE-IS EUR ACC', 'EUR', 102432.842, 21.97, 'unit_price', 2250449.54, 1.5561, 'Europe', 'Europe', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'GOLDMAN SACHS SICAV GOLDMAN SA-IS EURHDGD SNAP ACC', 'EUR', 46915.09, 19.21, 'unit_price', 901238.88, 0.6232, 'World', 'World', 'Alternatives', 'Absolute-return bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES CORE MSCI EM IMI UCITS ETF', 'EUR', 38873, 44.85, 'unit_price', 1743454.05, 1.2055, 'Emerging Markets', 'Emerging Markets', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES CORE MSCI JAPAN IMI UCITS ETF', 'EUR', 5825, 71.59, 'unit_price', 417011.75, 0.2883, 'Japan', 'Asia', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES CORE S&P 500 UCITS ETF', 'EUR', 8710, 734.86, 'unit_price', 6400630.6, 4.4258, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES EDGE MSCI WORLD QUALITY FACTOR UCITS ETF', 'EUR', 24814, 80.62, 'unit_price', 2000504.68, 1.3833, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES EUR AGGREGATE BOND ESG SRI UCITS ETF', 'EUR', 273332, 5.35, 'unit_price', 1462380.87, 1.0112, 'Euro Area', 'Europe', 'Bonds', 'Aggregate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES EUR CORP BOND ESG SRI UCITS ETF', 'EUR', 40872, 5.35, 'unit_price', 218640.68, 0.1512, 'Euro Area', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES USD TREASURY BOND 7-10YR UCITS ETF', 'EUR', 292059, 4.97, 'unit_price', 1452117.35, 1.0041, 'United States', 'North America', 'Bonds', 'Government bonds', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES V PLC - ISHARES S&P 500 EUR HEDGED UCITS E', 'EUR', 5462, 155.72, 'unit_price', 850542.64, 0.5881, 'United States', 'North America', 'Equities', 'Equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JANUS H ABS RET-G EUR ACC', 'EUR', 48123.128, 7.23, 'unit_price', 347728.1, 0.2404, 'United Kingdom', 'Europe', 'Alternatives', 'Long/short equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JPM EU GOVERNMENT BND-I2 EUR ACC', 'EUR', 36017.741, 96.27, 'unit_price', 3467355.89, 2.3976, 'Euro Area', 'Europe', 'Bonds', 'Government bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JPM EUROPE EQ ABS ALPHA-I2PERF EUR ACC', 'EUR', 19702.004, 178.87, 'unit_price', 3524097.46, 2.4368, 'Europe', 'Europe', 'Alternatives', 'Long/short equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JPM EUROPE STGIC VALUE-I2 EUR ACC', 'EUR', 9360.971, 225.51, 'unit_price', 2110992.57, 1.4597, 'Europe', 'Europe', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JPM GLB FOCUS-I EUR ACC HDGD', 'EUR', 3199.468, 225.03, 'unit_price', 719976.28, 0.4978, 'World', 'World', 'Equities', 'Equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JPM JAPAN EQ-I2 EUR ACC', 'EUR', 4154, 188.99, 'unit_price', 785064.46, 0.5428, 'Japan', 'Asia', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JPM JPM ASIA PACIFIC EQ-I2 EUR ACC', 'EUR', 3619, 232.92, 'unit_price', 842937.48, 0.5829, 'Asia', 'Asia', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JPM JPM US AGGREGATE BND-I2 EUR ACC HDGD', 'EUR', 4019.994, 97.2, 'unit_price', 390743.42, 0.2702, 'United States', 'North America', 'Bonds', 'Aggregate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JPM US VALUE-I2 EUR ACC', 'EUR', 5570.77, 241.48, 'unit_price', 1345229.54, 0.9302, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'JUPITER MERIAN GLB EQ ABS RET-I EUR HDGD ACC', 'EUR', 992562.401, 2.44, 'unit_price', 2423440.36, 1.6757, 'World', 'World', 'Alternatives', 'Market neutral', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'LAZARD RATHMORE ALTERNATIVE-S EUR ACC HDGD', 'EUR', 13190, 137.26, 'unit_price', 1810496.33, 1.2519, 'United States', 'North America', 'Alternatives', 'Convertible arbitrage', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'LUMYNA-MW TOPS MKTNEUTRAL UCITS-B EUR ACC', 'EUR', 8356.217, 204.43, 'unit_price', 1708273.04, 1.1812, 'World', 'World', 'Alternatives', 'Market neutral', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'LUMYNAMARSHALL WACE UCITS SICAVLUMYNA-MW-G EUR INC', 'EUR', 7685.861, 213.64, 'unit_price', 1641995.73, 1.1354, 'World', 'World', 'Alternatives', 'Long/short equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'M&G LUX LUX GLB FLOATING RATE HY-JI H EUR ACC', 'EUR', 14295.737, 15.34, 'unit_price', 219336.63, 0.1517, 'World', 'World', 'Bonds', 'High-yield credit', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'MAN PLCMAN JAPAN COREALPHA EQ-I EUR ACC', 'EUR', 3841.095, 472.77, 'unit_price', 1815954.48, 1.2557, 'Japan', 'Asia', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'MSTANLEY EURO CORPORATE BND-Z EUR ACC', 'EUR', 42431.376, 48.23, 'unit_price', 2046465.26, 1.4151, 'Euro Area', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'MSTANLEY SUST EMERGMKTS EQ-Z EUR ACC', 'EUR', 28485.685, 42.7, 'unit_price', 1216338.75, 0.8411, 'Emerging Markets', 'Emerging Markets', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'MUZINICH SHORT DUR HY-H EUR ACC', 'EUR', 3993.34, 126.16, 'unit_price', 503799.77, 0.3484, 'World', 'World', 'Bonds', 'High-yield credit', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'NEUBERGER SHORT DUR EURO BND-I EUR ACC', 'EUR', 13640.981, 117.87, 'unit_price', 1607862.43, 1.1118, 'Euro Area', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'NOMURA IRELAND PUBLIC LIMITED COMPANY JA-R EUR ACC', 'EUR', 6604.216, 271.56, 'unit_price', 1793440.79, 1.2401, 'Japan', 'Asia', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'NORDEA GLB CLIMATE AND ENVIRONMENT-BI EUR', 'EUR', 13858.96, 46.22, 'unit_price', 640576.38, 0.4429, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'PICTET EUR ST HY-J EUR ACC', 'EUR', 9289.217, 154.18, 'unit_price', 1432211.54, 0.9903, 'Euro Area', 'Europe', 'Bonds', 'High-yield credit', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'PICTET TR ATLAS-I EUR ACC', 'EUR', 8244.71, 147.79, 'unit_price', 1218485.69, 0.8425, 'World', 'World', 'Alternatives', 'Multi-strategy', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'PICTET TR MANDARIN-HI EUR ACC', 'EUR', 3821.41, 183.65, 'unit_price', 701801.96, 0.4853, 'China', 'Asia', 'Equities', 'Equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'PIMCO GIS EURO BND-INST EUR ACC', 'EUR', 93915.019, 24.05, 'unit_price', 2258656.21, 1.5618, 'Euro Area', 'Europe', 'Bonds', 'Aggregate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ROBECO BP GLB PREMIUM EQ-K EUR ACC', 'EUR', 18892.875, 118.35, 'unit_price', 2235971.71, 1.5461, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ROBECO BP GLB PREMIUM EQ-KH EUR ACC', 'EUR', 1372.71, 113.44, 'unit_price', 155720.22, 0.1077, 'World', 'World', 'Equities', 'Equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ROBECO EURO SDG CREDITS-I EUR ACC', 'EUR', 9658.43, 145.99, 'unit_price', 1410034.2, 0.975, 'Euro Area', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'SCHRODER INT SELECTION EURO HY-IZ EUR ACC', 'EUR', 1801.36, 196.31, 'unit_price', 353632.01, 0.2445, 'Euro Area', 'Europe', 'Bonds', 'High-yield credit', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'SCHRODER ISF EMERGMKTS-C EUR ACC', 'EUR', 75650.32, 29.47, 'unit_price', 2229271.19, 1.5415, 'Emerging Markets', 'Emerging Markets', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'SCHRODER ISF EURO CORPORATE BND-IZ EUR ACC', 'EUR', 165642.38, 27.49, 'unit_price', 4553674.67, 3.1487, 'Euro Area', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'SCHRODER ISF EURO EQ-K1 EUR ACC', 'EUR', 7314.73, 80.38, 'unit_price', 587928.74, 0.4065, 'Euro Area', 'Europe', 'Equities', 'Equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'SCHRODER ISF GLB GOLD-C EUR ACC', 'EUR', 894.86, 298.04, 'unit_price', 266700.58, 0.1844, 'Global', 'Global', 'Equities', 'Equity (gold miners)', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'SS SPDR MSCI WORLD UCITS ETF', 'EUR', 56693, 47.46, 'unit_price', 2690423.01, 1.8603, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'SS SPDR S&P 500 UCITS ETF', 'EUR', 70, 18.39, 'unit_price', 1287.37, 0.0009, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'T ROWE SICAV US SMALL COMP EQ-IN1 EUR ACC', 'EUR', 45622, 12.9, 'unit_price', 588523.8, 0.4069, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'TIKEHAU SHORT DUR-SF EUR ACC', 'EUR', 14796.79, 114.18, 'unit_price', 1689497.48, 1.1682, 'Euro Area', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'UBAM GLB HY SOLUTION-IH EUR ACC', 'EUR', 1352.03, 215.8, 'unit_price', 291768.07, 0.2017, 'World', 'World', 'Bonds', 'High-yield credit', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'UBS BBG JAPAN GOV 1-3 UCITS ETF', 'EUR', 288420, 6.6, 'unit_price', 1903572, 1.3163, 'Japan', 'Asia', 'Bonds', 'Government bonds', 'JPY', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'UBS S&P 500 SCORED & SCREENED UCITS ETF', 'EUR', 3053, 41.82, 'unit_price', 127676.46, 0.0883, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'VANGUARD EURO GOVERNMENT BND IDX-IPLUS EUR ACC', 'EUR', 6165.41, 111.98, 'unit_price', 690390.28, 0.4774, 'Euro Area', 'Europe', 'Bonds', 'Government bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'VANGUARD US GOVERNMENT BND IDX-INST PLUS EUR ACC', 'EUR', 82358, 91.6, 'unit_price', 7544338.7, 5.2166, 'United States', 'North America', 'Bonds', 'Government bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'WISDOMTREE EUROPE DEFENCE UCITS ETF', 'EUR', 32079, 31.78, 'unit_price', 1019470.62, 0.7049, 'Europe', 'Europe', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'XTRACKERS MSCI WORLD UCITS ETF', 'EUR', 52303, 141.94, 'unit_price', 7424149.34, 5.1335, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'XTRACKERS S&P 500 EQUAL WEIGHT UCITS ETF', 'EUR', 7309, 109.4, 'unit_price', 799604.6, 0.5529, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'XTRACKERS STOXX EUROPE 600 UCITS ETF', 'EUR', 4222, 169, 'unit_price', 713518, 0.4934, 'Europe', 'Europe', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de países terceiros > Títulos de dívida pública', 'US TREASURY N/B 1.875% 15.02.41', 'USD', 527300, 66.81, 'pct_of_nominal', 317195.94, 0.2193, 'United States', 'North America', 'Bonds', 'Government bonds', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de países terceiros > Títulos de dívida pública', 'US TREASURY N/B 2.75% 15.08.42', 'USD', 661400, 73.23, 'pct_of_nominal', 436965.4, 0.3021, 'United States', 'North America', 'Bonds', 'Government bonds', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de países terceiros > Títulos de dívida pública', 'US TREASURY N/B 3.375% 15.05.33', 'USD', 491400, 92.07, 'pct_of_nominal', 411771.31, 0.2847, 'United States', 'North America', 'Bonds', 'Government bonds', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de países terceiros > Obrigações diversas', 'SKANDINAVISKA ENSKILDA 3.75% 07.02.28', 'EUR', 200000, 100.02, 'pct_of_nominal', 205509.75, 0.1421, 'Sweden', 'Europe', 'Bonds', 'Corporate bonds', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (EUR) en BANCO BPI', 'EUR', null, null, null, 7939.29, 0.0055, 'Portugal', 'Europe', 'Cash', 'Bank deposits', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (EUR) en CECABANK', 'EUR', null, null, null, 1478764.28, 1.0225, 'Spain', 'Europe', 'Cash', 'Bank deposits', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (JPY) en CECABANK', 'JPY', null, null, null, 622.32, 0.0004, 'Spain', 'Europe', 'Cash', 'Bank deposits', 'JPY', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (USD) en CECABANK', 'USD', null, null, null, 216635.63, 0.1498, 'Spain', 'Europe', 'Cash', 'Bank deposits', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Outros valores a regularizar', 'Valores Ativos', 'EUR', null, null, null, 324931.58, 0.2247, 'Unknown', 'Unknown', 'Cash', 'Other receivables & payables', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Outros valores a regularizar', 'Valores Passivos', 'EUR', null, null, null, -384619.79, -0.266, 'Unknown', 'Unknown', 'Cash', 'Other receivables & payables', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js');

-- ---------------------------------------------------------------------
-- BPI Universal (Fundo): 24 positions, fund NAV EUR 20,822,760.02
-- ---------------------------------------------------------------------
delete from detailed_portfolio_holdings where security_id = 'b76f7b8c-13d5-41d8-8a87-35192b6f31f1' and report_date = '2026-10-31';
insert into detailed_portfolio_holdings (security_id, report_date, category_path, holding_name, currency, quantity, price, price_type, market_value, weight_pct, exposure_country, exposure_region, asset_class, sub_class, currency_exposure, source) values
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'AXA IM EURO LIQUIDITY SRI-C EUR ACC', 'EUR', 53.401, 49681.57, 'unit_price', 2653055.62, 12.7411, 'Euro Area', 'Europe', 'Cash', 'Money market', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'FIRST TRUST NASDAQ CYBERSECURITY UCITS ETF', 'EUR', 11120, 55.96, 'unit_price', 622275.2, 2.9884, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'INVESCO USD AT1 COCO BOND UCITS ETF', 'EUR', 41874, 26.74, 'unit_price', 1119710.76, 5.3773, 'World', 'World', 'Bonds', 'Bank capital (AT1)', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES AUTOMATION & ROBOTICS UCITS ETF', 'USD', 72622, 20.44, 'unit_price', 1328835.7, 6.3817, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES DIGITAL SECURITY UCITS ETF', 'USD', 43404, 14.46, 'unit_price', 561858.8, 2.6983, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES DIVERSIFIED COMMODITY SWAP UCITS ETF', 'USD', 174883, 10.57, 'unit_price', 1654594.8, 7.9461, 'Global', 'Global', 'Alternatives', 'Gold & commodities', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES EDGE MSCI WORLD QUALITY FACTOR UCITS ETF', 'USD', 22659, 89.92, 'unit_price', 1823753.38, 8.7585, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES EURO STOXX BANKS 30-15 UCITS ETF DE', 'EUR', 47346, 26.79, 'unit_price', 1268399.34, 6.0914, 'Euro Area', 'Europe', 'Equities', 'Equity', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES GOLD PRODUCERS UCITS ETF', 'USD', 35406, 35.96, 'unit_price', 1139634.59, 5.473, 'Global', 'Global', 'Equities', 'Equity (gold miners)', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES MSCI EM LATIN AMERICA UCITS ETF', 'USD', 54773, 19.56, 'unit_price', 958968.74, 4.6054, 'Latin America', 'Emerging Markets', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES MSCI GLOBAL SEMICONDUCTORS UCITS ETF', 'EUR', 66094, 15.91, 'unit_price', 1051555.54, 5.05, 'World', 'World', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES NASDAQ-100 UCITS ETF DE', 'EUR', 3691, 248, 'unit_price', 915368, 4.396, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'ISHARES USD TREASURY BOND 0-1YR UCITS ETF', 'USD', 9856, 122.42, 'unit_price', 1079995.99, 5.1866, 'United States', 'North America', 'Bonds', 'Government bonds', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'SS SPDR FTSE GLOBAL CONVERTIBLE BOND UCITS ETF', 'EUR', 13677, 50.7, 'unit_price', 693423.9, 3.3301, 'World', 'World', 'Bonds', 'Convertible bonds', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de Estado-Membro > Unidades de participação/ações de OIC que não OII', 'UBS LUX MONEY MARKET USD-PREFERRED USD ACC', 'USD', 867, 1210.41, 'unit_price', 939335.37, 4.5111, 'United States', 'North America', 'Cash', 'Money market', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de países terceiros > Unidades de participação/ações de OIC que não OII', 'ISHARES MSCI ALL COUNTRY ASIA EX JAPAN ETF', 'USD', 10746, 106.17, 'unit_price', 1021216.27, 4.9043, 'Asia ex Japan', 'Asia', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Instrumentos financeiros > Mercados regulamentados de países terceiros > Unidades de participação/ações de OIC que não OII', 'ISHARES S&P 500 GROWTH ETF', 'USD', 13156, 134.46, 'unit_price', 1583383.24, 7.6041, 'United States', 'North America', 'Equities', 'Equity', null, 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (EUR) en BANCO BPI', 'EUR', null, null, null, 4913.95, 0.0236, 'Portugal', 'Europe', 'Cash', 'Bank deposits', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (EUR) en CECABANK', 'EUR', null, null, null, 241677.75, 1.1606, 'Spain', 'Europe', 'Cash', 'Bank deposits', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (GBP) en CECABANK', 'GBP', null, null, null, 566.31, 0.0027, 'Spain', 'Europe', 'Cash', 'Bank deposits', 'GBP', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (JPY) en CECABANK', 'JPY', null, null, null, 33.04, 0.0002, 'Spain', 'Europe', 'Cash', 'Bank deposits', 'JPY', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Liquidez > Mercados regulamentados nacionais > Depósitos à ordem', 'CC (USD) en CECABANK', 'USD', null, null, null, 1821.29, 0.0087, 'Spain', 'Europe', 'Cash', 'Bank deposits', 'USD', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Outros valores a regularizar', 'Valores Ativos', 'EUR', null, null, null, 185784.22, 0.8922, 'Unknown', 'Unknown', 'Cash', 'Other receivables & payables', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js'),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '2026-10-31', 'Outros valores a regularizar', 'Valores Passivos', 'EUR', null, null, null, -27401.78, -0.1316, 'Unknown', 'Unknown', 'Cash', 'Other receivables & payables', 'EUR', 'BPI Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026) - classified in js/importer/geoClassifier.js');

-- =========================================================================
-- 4. Fund facts from the 31 Oct 2026 Fichas Mensais
-- =========================================================================
update securities set provider_id = (select id from institutions where name = 'BPI Gestão de Ativos' limit 1)
where id = '4bf58d69-b47b-4a02-8153-bde834e126ee' and provider_id is null;

-- BPI Dinamico (Classe R). Ficha Mensal 31 Oct 2026. Management 0.835% +
-- depositary 0.09%; the all-in ongoing charge (incl. underlying funds) is NOT
-- on the monthly factsheet, so ter_pct is cleared rather than left holding the
-- management fee under the wrong name.
update security_details set
  launched_date = '2015-07-13',
  ter_pct = null,
  management_fee_pct = 0.835,
  depositary_fee_pct = 0.09,
  subscription_fee_pct = 0,
  redemption_fee_pct = 0,
  early_exit_fee_note = 'No redemption fee in the fee table, but the footnote says exits within 90 days of subscription pay 1% and within 91-180 days 0.5%.',
  cost_notes = 'Direct fund fees only (management 0.835% + depositary 0.09%). BPI Dinamico is a fund of funds: the ~100 underlying funds and ETFs charge their own fees on top, which the monthly factsheet does not itemise. The all-in "custos correntes" figure is in the fund''s annual KID/DIF.',
  aum_eur_millions = 138.45,
  min_subscription_eur = 250, min_additional_eur = 25,
  subscription_settlement_days = 1, redemption_settlement_days = 5,
  risk_class = 4,
  return_ytd_pct = 5.48, return_1y_pct = 5.78, return_3y_pct = 9.10, return_5y_pct = 3.38,
  annual_returns = '{"2021": 5.98, "2022": -10.92, "2023": 7.36, "2024": 8.25, "2025": 7.36}'::jsonb,
  performance_as_of = '2026-10-31',
  alloc_stocks_pct = 37.15, alloc_bonds_pct = 39.08, alloc_other_pct = 21.23, alloc_cash_pct = 2.53,
  allocation_as_of = '2026-10-31',
  concentration_top10 = 0.3612,
  top_holdings = '[
    {"asset": "Vanguard Us Government Bnd Idx-Inst Plus Eur Acc", "weight_pct": 5.21},
    {"asset": "Xtrackers Msci World Ucits Etf", "weight_pct": 5.13},
    {"asset": "Ishares Core S&P 500 Ucits Etf", "weight_pct": 4.42},
    {"asset": "Deutschland I/L Bond I/L 0.5% 15.04.30", "weight_pct": 3.92},
    {"asset": "Caixabank Glb Investment Bpi Alternative-M Eur Acc", "weight_pct": 3.63},
    {"asset": "Schroder Isf Euro Corporate Bnd-Iz Eur Acc", "weight_pct": 3.15},
    {"asset": "Dnca Invest Alpha Bnds-F Eur Acc", "weight_pct": 3.04},
    {"asset": "Amundi Eur Corporate Bond Esg Ucits Etf", "weight_pct": 2.60},
    {"asset": "Ishares Physical Gold Etc", "weight_pct": 2.59},
    {"asset": "Jpm Europe Eq Abs Alpha-I2perf Eur Acc", "weight_pct": 2.43}
  ]'::jsonb,
  composition_as_of = '2026-10-31',
  costs_as_of = '2026-10-31',
  philosophy = 'Flexible fund of funds (class R): balances money market, fixed-rate / inflation-linked / floating bonds and alternatives (max 10% hedge funds) against equities. Medium volatility, recommended minimum holding period 5 years.',
  source = 'BPI Ficha Mensal + Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026)',
  last_verified = '2026-10-31',
  updated_at = now()
where security_id = '4bf58d69-b47b-4a02-8153-bde834e126ee';

-- BPI Universal. Ficha Mensal 31 Oct 2026. The old 32.16% 1-year figure and the
-- 7.1% 5-year one came from the legacy workbook; replaced by the factsheet's.
-- ter_pct 1.81 (legacy, undated) is kept and labelled - the factsheet gives
-- only the direct fees (0.975% + 0.025%).
update security_details set
  launched_date = '1995-06-26',
  management_fee_pct = 0.975,
  depositary_fee_pct = 0.025,
  subscription_fee_pct = 0,
  redemption_fee_pct = 0,
  early_exit_fee_note = 'No redemption fee in the fee table, but the footnote says exits within 90 days of subscription pay 1% and within 91-180 days 0.5%.',
  cost_notes = 'The factsheet lists direct fees only (management 0.975% + depositary 0.025% = 1.00%). The 1.81% TER is from the legacy product database (undated) and is the closest thing to an all-in figure; the underlying ETFs charge their own fees inside it.',
  aum_eur_millions = 20.82,
  min_subscription_eur = 250, min_additional_eur = 25,
  subscription_settlement_days = 1, redemption_settlement_days = 5,
  risk_class = 5,
  return_ytd_pct = 13.80, return_1y_pct = 15.08, return_3y_pct = 15.55, return_5y_pct = 6.77,
  annual_returns = '{"2021": 5.97, "2022": -7.51, "2023": 4.92, "2024": 10.81, "2025": 14.50}'::jsonb,
  performance_as_of = '2026-10-31',
  alloc_stocks_pct = 58.95, alloc_bonds_pct = 13.89, alloc_other_pct = 7.95, alloc_cash_pct = 19.21,
  allocation_as_of = '2026-10-31',
  concentration_top10 = 0.7177,
  top_holdings = '[
    {"asset": "Axa Im Euro Liquidity Sri-C Eur Acc", "weight_pct": 12.95},
    {"asset": "Ishares Edge Msci World Quality Factor Ucits Etf", "weight_pct": 8.90},
    {"asset": "Ishares Diversified Commodity Swap Ucits Etf", "weight_pct": 8.08},
    {"asset": "Ishares S&P 500 Growth Etf", "weight_pct": 7.73},
    {"asset": "Ishares Automation & Robotics Ucits Etf", "weight_pct": 6.49},
    {"asset": "Ishares Euro Stoxx Banks 30-15 Ucits Etf De", "weight_pct": 6.19},
    {"asset": "Ishares Gold Producers Ucits Etf", "weight_pct": 5.56},
    {"asset": "Invesco Usd At1 Coco Bond Ucits Etf", "weight_pct": 5.47},
    {"asset": "Ishares Usd Treasury Bond 0-1Yr Ucits Etf", "weight_pct": 5.27},
    {"asset": "Ishares Msci Global Semiconductors Ucits Etf", "weight_pct": 5.13}
  ]'::jsonb,
  composition_as_of = '2026-10-31',
  costs_as_of = '2026-10-31',
  philosophy = 'Flexible, global fund of funds run on a dynamic process that tries to capture short- and medium-term trends through asset allocation and fund selection. Invests at least 40% in equity funds. For investors with high risk tolerance and a medium/long-term horizon.',
  source = 'BPI Ficha Mensal + Carteira Detalhada, 31 Oct 2026 (issued 6 Nov 2026)',
  last_verified = '2026-10-31',
  updated_at = now()
where security_id = 'b76f7b8c-13d5-41d8-8a87-35192b6f31f1';

-- Full current holdings list, enriched with the classification (replaces the
-- old unclassified list; the dated history stays in detailed_portfolio_holdings).
update security_details d set
  all_holdings = (
    select jsonb_agg(jsonb_build_object(
             'name', h.holding_name, 'weight_pct', h.weight_pct, 'market_value', h.market_value,
             'listing_currency', h.currency, 'asset_class', h.asset_class, 'sub_class', h.sub_class,
             'country', h.exposure_country, 'region', h.exposure_region, 'currency_exposure', h.currency_exposure
           ) order by h.weight_pct desc)
    from detailed_portfolio_holdings h
    where h.security_id = d.security_id and h.report_date = '2026-10-31'),
  all_holdings_as_of = '2026-10-31',
  holdings_count = (
    select count(*) from detailed_portfolio_holdings h
    where h.security_id = d.security_id and h.report_date = '2026-10-31'
      and h.category_path like 'Instrumentos financeiros%')
where d.security_id in ('4bf58d69-b47b-4a02-8153-bde834e126ee', 'b76f7b8c-13d5-41d8-8a87-35192b6f31f1');

-- =========================================================================
-- 5. Costs (what the Costs page reads)
-- =========================================================================
-- Relabel: the old "TER 0.835%" row IS the management fee.
update costs c set cost_name = 'Management Fee', cost_category = 'Management'
where c.security_id = '4bf58d69-b47b-4a02-8153-bde834e126ee'
  and c.cost_name = 'TER' and c.value = 0.835 and c.nav_embedded;

insert into costs (portfolio_id, security_id, date, cost_category, cost_name, frequency, unit, value, source, nav_embedded, notes)
select p.id, '4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Management', 'Management Fee', 'Annual', '%', 0.835,
  'BPI Ficha Mensal, 31 Oct 2026 (Comissao de Gestao)', true,
  'Direct fund fee. Underlying funds charge their own fees on top (fund of funds) - not itemised in the monthly factsheet.'
from portfolios p
where not exists (select 1 from costs c where c.security_id = '4bf58d69-b47b-4a02-8153-bde834e126ee'
                  and c.cost_name = 'Management Fee' and c.date = '2026-10-31' and c.portfolio_id = p.id);

insert into costs (portfolio_id, security_id, date, cost_category, cost_name, frequency, unit, value, source, nav_embedded, notes)
select p.id, '4bf58d69-b47b-4a02-8153-bde834e126ee', '2026-10-31', 'Custody', 'Depositary Fee', 'Annual', '%', 0.090,
  'BPI Ficha Mensal, 31 Oct 2026 (Comissao de Depositario)', true, null
from portfolios p
where not exists (select 1 from costs c where c.security_id = '4bf58d69-b47b-4a02-8153-bde834e126ee'
                  and c.cost_name = 'Depositary Fee' and c.date = '2026-10-31' and c.portfolio_id = p.id);

-- BPI Universal: nothing new to insert on purpose. Its cost rows are TER 1.81%
-- (the all-in figure) + depositary 0.025%; adding the 0.975% management fee
-- on top would count the management fee twice (it is a component of the TER).

-- =========================================================================
-- 6. Check: bottom-up asset class per fund (should be close to BPI's split)
-- =========================================================================
select s.name, h.asset_class,
       round(sum(h.market_value) / sum(sum(h.market_value)) over (partition by h.security_id) * 100, 2) as bottom_up_pct,
       case h.asset_class
         when 'Equities'     then d.alloc_stocks_pct
         when 'Bonds'        then d.alloc_bonds_pct
         when 'Alternatives' then d.alloc_other_pct
         when 'Cash'         then d.alloc_cash_pct
       end as factsheet_pct
from detailed_portfolio_holdings h
join securities s on s.id = h.security_id
join security_details d on d.security_id = h.security_id
where h.report_date = '2026-10-31'
group by s.name, h.security_id, h.asset_class, d.alloc_stocks_pct, d.alloc_bonds_pct, d.alloc_other_pct, d.alloc_cash_pct
order by s.name, bottom_up_pct desc;
