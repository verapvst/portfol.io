/* ============================================================
   geoClassifier.js - automated Exposure Country / Exposure Region
   classification for every security the importer sees, so the manual
   research pass done once for BPI Dinâmico's 118 real holdings never
   has to be repeated by hand on future monthly imports.

   Cascade, in order (never skipped, never reordered per-call):
     1. Exact match   - SECURITY_DICTIONARY, keyed by the exact real
                         Security Name string. This is the "already
                         seen it, know the answer" tier - it's what
                         makes future imports fast: a security only
                         ever needs tiers 2-4 the FIRST time it shows up.
     2. Pattern match  - keyword rules on the security name (index
                         tracked, thematic mandate, ...).
     3. Issuer detection - corporate bond issuer -> country.
     4. Government bond detection - sovereign/supranational issuer -> country.
     5. Unknown        - never guessed. Flagged for the Unclassified
                         Securities list, same honesty rule as the manual
                         pass this replaces (17 of 118 real holdings were
                         genuinely Unknown - that's a correct outcome,
                         not a classifier failure).

   Deliberately NOT in scope here: writing back to the workbook. Manual
   classifications collected via the Data Hub UI become "pending
   dictionary additions" the user reviews and copies into the real
   Security Classifications sheet themselves - same "nothing writes
   itself" principle as the rest of Data Hub (see data-hub.js).
   ============================================================ */

/**
 * Seeded from the manual classification pass over BPI Dinâmico's real
 * Detailed Portfolio (02_Portfolio Workbook.xlsx, "Security
 * Classifications" sheet - that sheet is the actual source of truth;
 * this object is a transcription of it, same "real but not live"
 * pattern as repository.js). Exact Security Name string -> classification.
 * "Unknown" entries ARE the dictionary remembering a security couldn't
 * be classified with confidence - that's still worth caching, so the
 * next import doesn't re-run the same failed pattern/issuer search.
 */
const SECURITY_DICTIONARY = {
  "BANCO COMERC PORTUGUES 1.75% 07.04.28 CALL": { country: "Portugal", region: "Europe" },
  "BANCO COMERC PORTUGUES 4% 17.05.32 CALL": { country: "Portugal", region: "Europe" },
  "BANCO COMERC PORTUGUES 8.75% 05.03.33 CALL": { country: "Portugal", region: "Europe" },
  "CAIXA GERAL DE DEPOSITOS 5.75% 31.10.28 CALL": { country: "Portugal", region: "Europe" },
  "CRL CREDITO AGRICOLA MUT 3.625% 29.01.30 CALL": { country: "Portugal", region: "Europe" },
  "BPI IMPACTO CLIMA - AÇÕES CLASE M": { country: "Unknown", region: "Unknown" },
  "BPI IMPACTO CLIMA - OBRIGAÇÕES CLASE M": { country: "Unknown", region: "Unknown" },
  "BPI OBRIGACOES MUNDIAIS O DE INVESTIMENTO ABERTO-M": { country: "World", region: "World" },
  "BUNDESREPUB. DEUTSCHLAND 2.5% 15.02.35": { country: "Germany", region: "Europe" },
  "DEUTSCHLAND I/L BOND I/L 0.5% 15.04.30": { country: "Germany", region: "Europe" },
  "SPAIN LETRAS DEL TESORO 0% 15.01.27": { country: "Spain", region: "Europe" },
  "EUROPEAN INVESTMENT BANK 3.75% 14.02.33": { country: "Europe", region: "Europe" },
  "EUROPEAN UNION 0.1% 04.10.40": { country: "Europe", region: "Europe" },
  "EUROPEAN UNION 0.4% 04.02.37": { country: "Europe", region: "Europe" },
  "EUROPEAN UNION 1.25% 04.02.43": { country: "Europe", region: "Europe" },
  "EUROPEAN UNION 2.625% 04.02.48": { country: "Europe", region: "Europe" },
  "ABN AMRO BANK NV FRN 15.01.27": { country: "Netherlands", region: "Europe" },
  "AYVENS SA 4.25% 18.01.27": { country: "France", region: "Europe" },
  "BANCA INTESA SPA 0% 17.02.28": { country: "Italy", region: "Europe" },
  "CELLNEX FINANCE CO SA 1.5% 08.06.28 CALL": { country: "Spain", region: "Europe" },
  "EDP SERVICIOS FIN ESP SA 3.5% 16.07.30 CALL": { country: "Portugal", region: "Europe" },
  "ING-DIBA AG 3.25% 15.02.28": { country: "Germany", region: "Europe" },
  "REN FINANCE BV 3.375% 18.02.34 CALL": { country: "Portugal", region: "Europe" },
  "REN FINANCE BV 3.5% 27.02.32 CALL": { country: "Portugal", region: "Europe" },
  "ISHARES PHYSICAL GOLD ETC": { country: "Global", region: "Global" },
  "AB FCP II EMERGMKTS VALUE PTF-S1 EUR ACC": { country: "Emerging Markets", region: "Emerging Markets" },
  "AMUNDI ALTERNATIVE II PLC AMUNDI CHENA-SSI EUR ACC": { country: "Unknown", region: "Unknown" },
  "AMUNDI CORE EURO GOVERNMENT BOND UCITS ETF": { country: "Europe", region: "Europe" },
  "AMUNDI EUR CORPORATE BOND ESG UCITS ETF": { country: "Europe", region: "Europe" },
  "AMUNDI S&P WORLD HEALTH CARE SCREENED UCITS ETF": { country: "World", region: "World" },
  "AMUNDI US BND-I EUR ACC HDGD": { country: "United States", region: "North America" },
  "AQR UCITS IIAQR ADAPTIVE EQ MKTNEUTRAL-RAU USD ACC": { country: "Unknown", region: "Unknown" },
  "BDL REMPART EUROPE-I EUR ACC": { country: "Europe", region: "Europe" },
  "BLACKROCK GLB GLB HY BND-I2 EUR ACC": { country: "World", region: "World" },
  "BLACKROCK GLB WRLD HEALTHSCIENCE-I2 EUR ACC": { country: "World", region: "World" },
  "BLUEBAY BLUEBAY IG EURO AGGREGATE BND-Q EUR ACC": { country: "Europe", region: "Europe" },
  "BNY MELLON GLB PLCBNY MELLON US MUN-W EUR ACC HDGD": { country: "United States", region: "North America" },
  "BPI OPORT.-M": { country: "Unknown", region: "Unknown" },
  "CAIXABANK GLB INVESTMENT BPI ALTERNATIVE IBERIAN-M": { country: "Europe", region: "Europe" },
  "CAIXABANK GLB INVESTMENT BPI EUROPE FINA-M EUR ACC": { country: "Europe", region: "Europe" },
  "CAIXABANK GLB INVESTMENT BPI HIGH INCOME-I EUR ACC": { country: "Unknown", region: "Unknown" },
  "CAIXABANK GLB INVESTMENT BPI IBERIA-M": { country: "Europe", region: "Europe" },
  "CAIXABANK GLB INVESTMENT BPI TECH REVOLU-M EUR ACC": { country: "World", region: "World" },
  "DNCA INVEST ALPHA BNDS-F EUR ACC": { country: "Europe", region: "Europe" },
  "EDMOND DE ROTHSCHILD BIG DATA-P EUR ACC": { country: "World", region: "World" },
  "ELEVA UCITS ELEVA ABS RET EUROPE-R EUR ACC": { country: "Europe", region: "Europe" },
  "GOLDMAN SACHS EMERGMKTS ENHANCED IDX SUS-I EUR ACC": { country: "Emerging Markets", region: "Emerging Markets" },
  "GOLDMAN SACHS GOLDMAN SACHS EUROPE CORE-IS EUR ACC": { country: "Europe", region: "Europe" },
  "GOLDMAN SACHS SICAV GOLDMAN SA-IS EURHDGD SNAP ACC": { country: "Unknown", region: "Unknown" },
  "ISHARES AUTOMATION & ROBOTICS UCITS ETF": { country: "World", region: "World" },
  "ISHARES CORE MSCI EM IMI UCITS ETF": { country: "Emerging Markets", region: "Emerging Markets" },
  "ISHARES CORE MSCI JAPAN IMI UCITS ETF": { country: "Japan", region: "Asia" },
  "ISHARES CORE S&P 500 UCITS ETF": { country: "United States", region: "North America" },
  "ISHARES EDGE MSCI USA VALUE FACTOR UCITS ETF": { country: "United States", region: "North America" },
  "ISHARES EDGE MSCI WORLD QUALITY FACTOR UCITS ETF": { country: "World", region: "World" },
  "ISHARES EDGE MSCI WORLD VALUE FACTOR UCITS ETF": { country: "World", region: "World" },
  "ISHARES EUR CORP BOND ESG SRI UCITS ETF": { country: "Europe", region: "Europe" },
  "ISHARES MSCI WORLD EUR HEDGED UCITS ETF ACC": { country: "World", region: "World" },
  "ISHARES USD TREASURY BOND 7-10YR UCITS ETF": { country: "United States", region: "North America" },
  "ISHARES V PLC - ISHARES S&P 500 EUR HEDGED UCITS E": { country: "United States", region: "North America" },
  "JANUS H ABS RET-G EUR ACC": { country: "Unknown", region: "Unknown" },
  "JPM EU GOVERNMENT BND-I EUR ACC": { country: "Europe", region: "Europe" },
  "JPM EUROPE EQ ABS ALPHA-I2 EUR ACC": { country: "Europe", region: "Europe" },
  "JPM EUROPE STGIC VALUE-I EUR ACC": { country: "Europe", region: "Europe" },
  "JPM GLB FOCUS-I EUR ACC HDGD": { country: "World", region: "World" },
  "JPM JAPAN EQ-I2 EUR ACC": { country: "Japan", region: "Asia" },
  "JPM JPM ASIA PACIFIC EQ-I2 EUR ACC": { country: "Asia", region: "Asia" },
  "JPM JPM US AGGREGATE BND-I EUR ACC HDGD": { country: "United States", region: "North America" },
  "JPM JPM US AGGREGATE BND-I2 EUR ACC HDGD": { country: "United States", region: "North America" },
  "JPM US VALUE-I EUR ACC": { country: "United States", region: "North America" },
  "JUPITER MERIAN GLB EQ ABS RET-I EUR HDGD ACC": { country: "World", region: "World" },
  "LAZARD RATHMORE ALTERNATIVE-S EUR ACC HDGD": { country: "Unknown", region: "Unknown" },
  "LUMYNA-MW TOPS MKTNEUTRAL UCITS-B EUR ACC": { country: "Unknown", region: "Unknown" },
  "LUMYNAMARSHALL WACE UCITS SICAVLUMYNA-MW-G EUR INC": { country: "Unknown", region: "Unknown" },
  "M&G LUX LUX GLB FLOATING RATE HY-JI H EUR ACC": { country: "World", region: "World" },
  "MAN PLCMAN JAPAN COREALPHA EQ-I EUR ACC": { country: "Japan", region: "Asia" },
  "MSTANLEY EURO CORPORATE BND-Z EUR ACC": { country: "Europe", region: "Europe" },
  "MSTANLEY SUST EMERGMKTS EQ-Z EUR ACC": { country: "Emerging Markets", region: "Emerging Markets" },
  "MUZINICH SHORT DUR HY-H EUR ACC": { country: "Unknown", region: "Unknown" },
  "NEUBERGER BERMAN SHORT DUR EURO BND-I EUR ACC": { country: "Europe", region: "Europe" },
  "NOMURA IRELAND PUBLIC LIMITED COMPANY JA-R EUR ACC": { country: "Unknown", region: "Unknown" },
  "NORDEA GLB CLIMATE AND ENVIRONMENT-I EUR ACC": { country: "World", region: "World" },
  "PICTET EUR ST HY-J EUR ACC": { country: "Europe", region: "Europe" },
  "PICTET TR ATLAS-I EUR ACC": { country: "Unknown", region: "Unknown" },
  "PICTET TR MANDARIN-HI EUR ACC": { country: "China", region: "Asia" },
  "PIMCO GIS EURO BND-INST EUR ACC": { country: "Europe", region: "Europe" },
  "ROBECO BP GLB PREMIUM EQ-K EUR ACC": { country: "World", region: "World" },
  "ROBECO BP GLB PREMIUM EQ-KH EUR ACC": { country: "World", region: "World" },
  "ROBECO EURO SDG CREDITS-I EUR ACC": { country: "Europe", region: "Europe" },
  "SCHRODER INT SELECTION EURO HY-IZ EUR ACC": { country: "Europe", region: "Europe" },
  "SCHRODER ISF EMERGMKTS-C EUR ACC": { country: "Emerging Markets", region: "Emerging Markets" },
  "SCHRODER ISF EURO CORPORATE BND-IZ EUR ACC": { country: "Europe", region: "Europe" },
  "SCHRODER ISF EURO EQ-K1 EUR ACC": { country: "Europe", region: "Europe" },
  "SCHRODER ISF GLB GOLD-C EUR ACC": { country: "Global", region: "Global" },
  "SS SPDR MSCI WORLD UCITS ETF": { country: "World", region: "World" },
  "SS SPDR S&P 500 UCITS ETF": { country: "United States", region: "North America" },
  "T ROWE SICAV US SMALL COMP EQ-IN1 EUR ACC": { country: "United States", region: "North America" },
  "TIKEHAU SHORT DUR-SF EUR ACC": { country: "Unknown", region: "Unknown" },
  "UBAM GLB HY SOLUTION-IH EUR ACC": { country: "World", region: "World" },
  "UBS BBG JAPAN GOV 1-3 UCITS ETF": { country: "Japan", region: "Asia" },
  "UBS S&P 500 SCORED & SCREENED UCITS ETF": { country: "United States", region: "North America" },
  "VANGUARD EURO GOVERNMENT BND IDX-EUR ACC": { country: "Europe", region: "Europe" },
  "WISDOMTREE EUROPE DEFENCE UCITS ETF": { country: "Europe", region: "Europe" },
  "XTRACKERS MSCI WORLD UCITS ETF": { country: "World", region: "World" },
  "XTRACKERS S&P 500 EQUAL WEIGHT UCITS ETF": { country: "United States", region: "North America" },
  "XTRACKERS STOXX EUROPE 600 UCITS ETF": { country: "Europe", region: "Europe" },
  "US TREASURY N/B 1.875% 15.02.41": { country: "United States", region: "North America" },
  "US TREASURY N/B 2.75% 15.08.42": { country: "United States", region: "North America" },
  "US TREASURY N/B 3.375% 15.05.33": { country: "United States", region: "North America" },
  "SKANDINAVISKA ENSKILDA 0.75% 09.08.27": { country: "Sweden", region: "Europe" },
  "SKANDINAVISKA ENSKILDA 3.75% 07.02.28": { country: "Sweden", region: "Europe" },
  "CC (EUR) en BANCO BPI": { country: "Portugal", region: "Europe" },
  "CC (EUR) en CECABANK": { country: "Spain", region: "Europe" },
  "CC (JPY) en CECABANK": { country: "Spain", region: "Europe" },
  "CC (USD) en CECABANK": { country: "Spain", region: "Europe" },
  "Valores Ativos": { country: "Unknown", region: "Unknown" },
  "Valores Passivos": { country: "Unknown", region: "Unknown" },
  // Trading212 ETFs (Assets sheet AST-002..005), classified from their
  // own real benchmark index, not from a Detailed Portfolio row.
  "UBS Core MSCI World (Acc)": { country: "World", region: "World" },
  "Avantis Global Small Cap Value (Acc)": { country: "World", region: "World" },
  "Xtrackers MSCI World Quality (Acc)": { country: "World", region: "World" },
  "SPDR MSCI Emerging Markets (Acc)": { country: "Emerging Markets", region: "Emerging Markets" },
};

/**
 * Ordered - first match wins, so more specific rules (GOLD) must come
 * before broader ones (WORLD/GLOBAL) that would otherwise shadow them.
 * `test` matches anywhere in the (uppercased) security name.
 */
const PATTERN_RULES = [
  { test: /GOLD/, country: "Global", region: "Global" },
  // Added 2026-10 (BPI Universal's formerly-Unknown ETFs). Each is
  // classified from the instrument's OWN stated index/mandate, never from
  // the fund family: a US small-cap index, a Mexico country fund, USD
  // Treasury/TIPS/USD money-market paper, a EUR-corporate/EUR-HY bond
  // fund, a diversified-commodity swap (no country, like gold above), and
  // global thematic / global-bank-capital mandates.
  { test: /RUSSELL 2000/, country: "United States", region: "North America" },
  { test: /MSCI MEXICO/, country: "Mexico", region: "Emerging Markets" },
  { test: /USD TREASURY|USD TIPS|MONEY MARKET USD/, country: "United States", region: "North America" },
  { test: /COMMODITY/, country: "Global", region: "Global" },
  { test: /EUR HIGH YIELD|EUR CORPORATE/, country: "Europe", region: "Europe" },
  { test: /DIGITAL SECURITY|USD AT1/, country: "World", region: "World" },
  { test: /S&P\s?500|NASDAQ|US SMALL|US VALUE|US MUN\b/, country: "United States", region: "North America" },
  { test: /EMERGING|\bEM\b/, country: "Emerging Markets", region: "Emerging Markets" },
  { test: /ASIA/, country: "Asia", region: "Asia" },
  { test: /\bJAPAN\b/, country: "Japan", region: "Asia" },
  { test: /\bCHINA\b|MANDARIN/, country: "China", region: "Asia" },
  { test: /\bIBERIA(N)?\b/, country: "Europe", region: "Europe" },
  { test: /\bEUROPE\b|STOXX EUROPE|\bEURO\b|EURO GOVERNMENT/, country: "Europe", region: "Europe" },
  { test: /\bGERMANY\b|DEUTSCHLAND|\bBUND\b/, country: "Germany", region: "Europe" },
  { test: /\bFRANCE\b/, country: "France", region: "Europe" },
  { test: /\bPORTUGAL\b/, country: "Portugal", region: "Europe" },
  { test: /\bSPAIN\b/, country: "Spain", region: "Europe" },
  { test: /\bWORLD\b|\bGLB\b|\bGLOBAL\b/, country: "World", region: "World" },
];

/** Corporate bond issuer -> country. Substring match on the issuer
    portion of the security name (before the coupon/maturity). Kept
    deliberately short and specific - a generic "BPI -> Portugal" rule
    is NOT here on purpose: BPI Gestão de Ativos issues funds with
    genuinely global mandates too, so being BPI-branded is not real
    evidence of Portuguese geographic exposure (see BPI Oport./BPI
    Impacto Clima in the dictionary above, both Unknown for exactly
    this reason). Only add an issuer here when the issuer's country
    IS the primary geographic exposure, not just its listing/domicile. */
const ISSUER_RULES = [
  { test: /BANCO COMERC PORTUGUES|CAIXA GERAL DE DEPOSITOS|CREDITO AGRICOLA|\bREN FINANCE\b|\bEDP\b/, country: "Portugal", region: "Europe" },
  { test: /CELLNEX/, country: "Spain", region: "Europe" },
  { test: /ABN AMRO/, country: "Netherlands", region: "Europe" },
  { test: /SKANDINAVISKA ENSKILDA/, country: "Sweden", region: "Europe" },
  { test: /CECABANK/, country: "Spain", region: "Europe" },
];

/** Government / supranational bond issuer -> country. Checked after
    corporate issuers so a corporate name containing a country word
    isn't mistaken for a sovereign issuer. */
const GOVERNMENT_BOND_RULES = [
  { test: /BUNDESREPUB|DEUTSCHLAND/, country: "Germany", region: "Europe" },
  { test: /US TREASURY|TREASURY N\/B/, country: "United States", region: "North America" },
  { test: /SPAIN LETRAS|LETRAS DEL TESORO/, country: "Spain", region: "Europe" },
  { test: /EUROPEAN UNION|EUROPEAN INVESTMENT BANK/, country: "Europe", region: "Europe" },
  { test: /NETHERLANDS GOVERNMENT/, country: "Netherlands", region: "Europe" },
];


/* ------------------------------------------------------------------
   Instrument dictionary (2026-10): asset class, sub-class, geography AND
   currency exposure for every position the two BPI fund-of-funds held on
   the 31 Oct 2026 Carteira Detalhada. Keyed by the exact name BPI prints.
   Row = [assetClass, subClass, country/label, region, currencyExposure].

   assetClass mirrors the app's four classes (and BPI's own factsheet
   split, which the reconciliation in migration 0043 checks):
     Equities | Bonds | Alternatives | Cash   ("Unclassified" if unknown).
   country is a real country, or a region label that the database spreads
   by a documented proxy (World, Global, Europe, "Euro Area", Emerging Markets,
   Asia, "Asia ex Japan", "Latin America", Iberia).
   currencyExposure is the currency the holding is really exposed to when
   that is NOT just the look-through of its countries: "EUR" for euro bond
   funds and for EUR-HEDGED share classes (the hedge removes the foreign
   currency), "USD" for gold / commodities / USD-denominated paper. null =
   unhedged, so the currency follows the country look-through.
   A name that is not here falls through to inferInstrument() (name rules).
   ------------------------------------------------------------------ */
const INSTRUMENT_DICTIONARY = {
  // ---- direct bonds
  "BANCO COMERC PORTUGUES 8.75% 05.03.33 CALL": ["Bonds", "Corporate bonds", "Portugal", "Europe", "EUR"],
  "CRL CREDITO AGRICOLA MUT 3.625% 29.01.30 CALL": ["Bonds", "Corporate bonds", "Portugal", "Europe", "EUR"],
  "BUNDESREPUB. DEUTSCHLAND 2.5% 15.02.35": ["Bonds", "Government bonds", "Germany", "Europe", "EUR"],
  "BUNDESREPUB. DEUTSCHLAND 2.6% 15.05.41": ["Bonds", "Government bonds", "Germany", "Europe", "EUR"],
  "DEUTSCHLAND I/L BOND I/L 0.5% 15.04.30": ["Bonds", "Inflation-linked bonds", "Germany", "Europe", "EUR"],
  "NETHERLANDS GOVERNMENT 0.5% 15.01.40": ["Bonds", "Government bonds", "Netherlands", "Europe", "EUR"],
  "SPAIN LETRAS DEL TESORO 0% 15.01.27": ["Cash", "Treasury bills (<1y)", "Spain", "Europe", "EUR"],
  "EUROPEAN INVESTMENT BANK 3.75% 14.02.33": ["Bonds", "Supranational bonds", "Europe", "Europe", "USD"],
  "EUROPEAN UNION 0.4% 04.02.37": ["Bonds", "Supranational bonds", "Europe", "Europe", "EUR"],
  "ABN AMRO BANK NV FRN 15.01.27": ["Bonds", "Corporate bonds", "Netherlands", "Europe", "EUR"],
  "BANCA INTESA SPA 0% 17.02.28": ["Bonds", "Corporate bonds", "Italy", "Europe", "EUR"],
  "EDP SERVICIOS FIN ESP SA 3.5% 16.07.30 CALL": ["Bonds", "Corporate bonds", "Portugal", "Europe", "EUR"],
  "ING-DIBA AG 3.25% 15.02.28": ["Bonds", "Corporate bonds", "Germany", "Europe", "EUR"],
  "REN FINANCE BV 3.375% 18.02.34 CALL": ["Bonds", "Corporate bonds", "Portugal", "Europe", "EUR"],
  "REN FINANCE BV 3.5% 27.02.32 CALL": ["Bonds", "Corporate bonds", "Portugal", "Europe", "EUR"],
  "SKANDINAVISKA ENSKILDA 3.75% 07.02.28": ["Bonds", "Corporate bonds", "Sweden", "Europe", "EUR"],
  "US TREASURY N/B 1.875% 15.02.41": ["Bonds", "Government bonds", "United States", "North America", "USD"],
  "US TREASURY N/B 2.75% 15.08.42": ["Bonds", "Government bonds", "United States", "North America", "USD"],
  "US TREASURY N/B 3.375% 15.05.33": ["Bonds", "Government bonds", "United States", "North America", "USD"],
  "ISHARES PHYSICAL GOLD ETC": ["Alternatives", "Gold & commodities", "Global", "Global", "USD"],
  // ---- BPI funds
  "BPI IMPACTO CLIMA - AÇÕES CLASE M": ["Equities", "Equity", "World", "World", null],
  "BPI IMPACTO CLIMA - OBRIGAÇÕES CLASE M": ["Bonds", "Aggregate bonds", "World", "World", null],
  "BPI OBRIGACOES MUNDIAIS O DE INVESTIMENTO ABERTO-M": ["Bonds", "Aggregate bonds", "World", "World", null],
  "BPI OPORT.-M": ["Unclassified", "Not identified", "Unknown", "Unknown", null],
  "CAIXABANK GLB INVESTMENT BPI ALTERNATIVE-M EUR ACC": ["Alternatives", "Long/short equity", "Iberia", "Europe", "EUR"],
  "CAIXABANK GLB INVESTMENT BPI EUROPE FINA-M EUR ACC": ["Equities", "Equity", "Europe", "Europe", null],
  "CAIXABANK GLB INVESTMENT BPI HIGH INCOME-I EUR ACC": ["Bonds", "High-yield credit", "World", "World", null],
  "CAIXABANK GLB INVESTMENT BPI IBERIA-M EUR ACC": ["Equities", "Equity", "Iberia", "Europe", "EUR"],
  "CAIXABANK GLB INVESTMENT BPI TECH REVOLU-M EUR ACC": ["Equities", "Equity", "World", "World", null],
  // ---- active funds (Dinamico)
  "AB FCP II EMERGMKTS VALUE PTF-S1 EUR ACC": ["Equities", "Equity", "Emerging Markets", "Emerging Markets", null],
  "AMUNDI CORE EURO GOVERNMENT BOND UCITS ETF": ["Bonds", "Government bonds", "Euro Area", "Europe", "EUR"],
  "AMUNDI EUR CORPORATE BOND ESG UCITS ETF": ["Bonds", "Corporate bonds", "Euro Area", "Europe", "EUR"],
  "AMUNDI US BND-I EUR ACC HDGD": ["Bonds", "Aggregate bonds", "United States", "North America", "EUR"],
  "AQR UCITS IIAQR ADAPTIVE EQ MKTNEUTRAL-RAU USD ACC": ["Alternatives", "Market neutral", "World", "World", "USD"],
  "BDL REMPART EUROPE-I EUR ACC": ["Alternatives", "Long/short equity", "Europe", "Europe", "EUR"],
  "BLACKROCK GLB GLB HY BND-I2 EUR ACC": ["Bonds", "High-yield credit", "World", "World", null],
  "BLACKROCK GLB WRLD HEALTHSCIENCE-I2 EUR ACC": ["Equities", "Equity", "World", "World", null],
  "BLUEBAY BLUEBAY IG EURO AGGREGATE BND-Q EUR ACC": ["Bonds", "Aggregate bonds", "Euro Area", "Europe", "EUR"],
  "BNY MELLON GLB PLCBNY MELLON US MUN-W EUR ACC HDGD": ["Bonds", "Municipal bonds", "United States", "North America", "EUR"],
  "DNCA INVEST ALPHA BNDS-F EUR ACC": ["Alternatives", "Absolute-return bonds", "Euro Area", "Europe", "EUR"],
  "EDMOND DE ROTHSCHILD BIG DATA-P EUR ACC": ["Equities", "Equity", "World", "World", null],
  "ELEVA UCITS ELEVA ABS RET EUROPE-R EUR ACC": ["Alternatives", "Long/short equity", "Europe", "Europe", "EUR"],
  "GMO INVESTMENTS ICAV GMO EQ DISLOCATION -K EUR ACC": ["Alternatives", "Long/short equity", "World", "World", null],
  "GOLDMAN SACHS EMERGMKTS ENHANCED IDX SUS-I EUR ACC": ["Equities", "Equity", "Emerging Markets", "Emerging Markets", null],
  "GOLDMAN SACHS GOLDMAN SACHS EUROPE CORE-IS EUR ACC": ["Equities", "Equity", "Europe", "Europe", null],
  "GOLDMAN SACHS SICAV GOLDMAN SA-IS EURHDGD SNAP ACC": ["Alternatives", "Absolute-return bonds", "World", "World", "EUR"],
  "ISHARES CORE MSCI EM IMI UCITS ETF": ["Equities", "Equity", "Emerging Markets", "Emerging Markets", null],
  "ISHARES CORE MSCI JAPAN IMI UCITS ETF": ["Equities", "Equity", "Japan", "Asia", null],
  "ISHARES CORE S&P 500 UCITS ETF": ["Equities", "Equity", "United States", "North America", null],
  "ISHARES EDGE MSCI WORLD QUALITY FACTOR UCITS ETF": ["Equities", "Equity", "World", "World", null],
  "ISHARES EUR AGGREGATE BOND ESG SRI UCITS ETF": ["Bonds", "Aggregate bonds", "Euro Area", "Europe", "EUR"],
  "ISHARES EUR CORP BOND ESG SRI UCITS ETF": ["Bonds", "Corporate bonds", "Euro Area", "Europe", "EUR"],
  "ISHARES USD TREASURY BOND 7-10YR UCITS ETF": ["Bonds", "Government bonds", "United States", "North America", "USD"],
  "ISHARES V PLC - ISHARES S&P 500 EUR HEDGED UCITS E": ["Equities", "Equity", "United States", "North America", "EUR"],
  "JANUS H ABS RET-G EUR ACC": ["Alternatives", "Long/short equity", "United Kingdom", "Europe", "EUR"],
  "JPM EU GOVERNMENT BND-I2 EUR ACC": ["Bonds", "Government bonds", "Euro Area", "Europe", "EUR"],
  "JPM EUROPE EQ ABS ALPHA-I2PERF EUR ACC": ["Alternatives", "Long/short equity", "Europe", "Europe", "EUR"],
  "JPM EUROPE STGIC VALUE-I2 EUR ACC": ["Equities", "Equity", "Europe", "Europe", null],
  "JPM GLB FOCUS-I EUR ACC HDGD": ["Equities", "Equity", "World", "World", "EUR"],
  "JPM JAPAN EQ-I2 EUR ACC": ["Equities", "Equity", "Japan", "Asia", null],
  "JPM JPM ASIA PACIFIC EQ-I2 EUR ACC": ["Equities", "Equity", "Asia", "Asia", null],
  "JPM JPM US AGGREGATE BND-I2 EUR ACC HDGD": ["Bonds", "Aggregate bonds", "United States", "North America", "EUR"],
  "JPM US VALUE-I2 EUR ACC": ["Equities", "Equity", "United States", "North America", null],
  "JUPITER MERIAN GLB EQ ABS RET-I EUR HDGD ACC": ["Alternatives", "Market neutral", "World", "World", "EUR"],
  "LAZARD RATHMORE ALTERNATIVE-S EUR ACC HDGD": ["Alternatives", "Convertible arbitrage", "United States", "North America", "EUR"],
  "LUMYNA-MW TOPS MKTNEUTRAL UCITS-B EUR ACC": ["Alternatives", "Market neutral", "World", "World", null],
  "LUMYNAMARSHALL WACE UCITS SICAVLUMYNA-MW-G EUR INC": ["Alternatives", "Long/short equity", "World", "World", null],
  "M&G LUX LUX GLB FLOATING RATE HY-JI H EUR ACC": ["Bonds", "High-yield credit", "World", "World", "EUR"],
  "MAN PLCMAN JAPAN COREALPHA EQ-I EUR ACC": ["Equities", "Equity", "Japan", "Asia", null],
  "MSTANLEY EURO CORPORATE BND-Z EUR ACC": ["Bonds", "Corporate bonds", "Euro Area", "Europe", "EUR"],
  "MSTANLEY SUST EMERGMKTS EQ-Z EUR ACC": ["Equities", "Equity", "Emerging Markets", "Emerging Markets", null],
  "MUZINICH SHORT DUR HY-H EUR ACC": ["Bonds", "High-yield credit", "World", "World", "EUR"],
  "NEUBERGER SHORT DUR EURO BND-I EUR ACC": ["Bonds", "Corporate bonds", "Euro Area", "Europe", "EUR"],
  "NOMURA IRELAND PUBLIC LIMITED COMPANY JA-R EUR ACC": ["Equities", "Equity", "Japan", "Asia", null],
  "NORDEA GLB CLIMATE AND ENVIRONMENT-BI EUR": ["Equities", "Equity", "World", "World", null],
  "PICTET EUR ST HY-J EUR ACC": ["Bonds", "High-yield credit", "Euro Area", "Europe", "EUR"],
  "PICTET TR ATLAS-I EUR ACC": ["Alternatives", "Multi-strategy", "World", "World", null],
  "PICTET TR MANDARIN-HI EUR ACC": ["Equities", "Equity", "China", "Asia", "EUR"],
  "PIMCO GIS EURO BND-INST EUR ACC": ["Bonds", "Aggregate bonds", "Euro Area", "Europe", "EUR"],
  "ROBECO BP GLB PREMIUM EQ-K EUR ACC": ["Equities", "Equity", "World", "World", null],
  "ROBECO BP GLB PREMIUM EQ-KH EUR ACC": ["Equities", "Equity", "World", "World", "EUR"],
  "ROBECO EURO SDG CREDITS-I EUR ACC": ["Bonds", "Corporate bonds", "Euro Area", "Europe", "EUR"],
  "SCHRODER INT SELECTION EURO HY-IZ EUR ACC": ["Bonds", "High-yield credit", "Euro Area", "Europe", "EUR"],
  "SCHRODER ISF EMERGMKTS-C EUR ACC": ["Equities", "Equity", "Emerging Markets", "Emerging Markets", null],
  "SCHRODER ISF EURO CORPORATE BND-IZ EUR ACC": ["Bonds", "Corporate bonds", "Euro Area", "Europe", "EUR"],
  "SCHRODER ISF EURO EQ-K1 EUR ACC": ["Equities", "Equity", "Euro Area", "Europe", "EUR"],
  "SCHRODER ISF GLB GOLD-C EUR ACC": ["Equities", "Equity (gold miners)", "Global", "Global", null],
  "SS SPDR MSCI WORLD UCITS ETF": ["Equities", "Equity", "World", "World", null],
  "SS SPDR S&P 500 UCITS ETF": ["Equities", "Equity", "United States", "North America", null],
  "T ROWE SICAV US SMALL COMP EQ-IN1 EUR ACC": ["Equities", "Equity", "United States", "North America", null],
  "TIKEHAU SHORT DUR-SF EUR ACC": ["Bonds", "Corporate bonds", "Euro Area", "Europe", "EUR"],
  "UBAM GLB HY SOLUTION-IH EUR ACC": ["Bonds", "High-yield credit", "World", "World", "EUR"],
  "UBS BBG JAPAN GOV 1-3 UCITS ETF": ["Bonds", "Government bonds", "Japan", "Asia", "JPY"],
  "UBS S&P 500 SCORED & SCREENED UCITS ETF": ["Equities", "Equity", "United States", "North America", null],
  "VANGUARD EURO GOVERNMENT BND IDX-IPLUS EUR ACC": ["Bonds", "Government bonds", "Euro Area", "Europe", "EUR"],
  "VANGUARD US GOVERNMENT BND IDX-INST PLUS EUR ACC": ["Bonds", "Government bonds", "United States", "North America", "EUR"],
  "WISDOMTREE EUROPE DEFENCE UCITS ETF": ["Equities", "Equity", "Europe", "Europe", null],
  "XTRACKERS MSCI WORLD UCITS ETF": ["Equities", "Equity", "World", "World", null],
  "XTRACKERS S&P 500 EQUAL WEIGHT UCITS ETF": ["Equities", "Equity", "United States", "North America", null],
  "XTRACKERS STOXX EUROPE 600 UCITS ETF": ["Equities", "Equity", "Europe", "Europe", null],
  // ---- ETFs / funds (Universal)
  "AXA IM EURO LIQUIDITY SRI-C EUR ACC": ["Cash", "Money market", "Euro Area", "Europe", "EUR"],
  "FIRST TRUST NASDAQ CYBERSECURITY UCITS ETF": ["Equities", "Equity", "United States", "North America", null],
  "INVESCO USD AT1 COCO BOND UCITS ETF": ["Bonds", "Bank capital (AT1)", "World", "World", "USD"],
  "ISHARES AUTOMATION & ROBOTICS UCITS ETF": ["Equities", "Equity", "World", "World", null],
  "ISHARES DIGITAL SECURITY UCITS ETF": ["Equities", "Equity", "World", "World", null],
  "ISHARES DIVERSIFIED COMMODITY SWAP UCITS ETF": ["Alternatives", "Gold & commodities", "Global", "Global", "USD"],
  "ISHARES EURO STOXX BANKS 30-15 UCITS ETF DE": ["Equities", "Equity", "Euro Area", "Europe", "EUR"],
  "ISHARES GOLD PRODUCERS UCITS ETF": ["Equities", "Equity (gold miners)", "Global", "Global", null],
  "ISHARES MSCI EM LATIN AMERICA UCITS ETF": ["Equities", "Equity", "Latin America", "Emerging Markets", null],
  "ISHARES MSCI GLOBAL SEMICONDUCTORS UCITS ETF": ["Equities", "Equity", "World", "World", null],
  "ISHARES NASDAQ-100 UCITS ETF DE": ["Equities", "Equity", "United States", "North America", null],
  "ISHARES USD TREASURY BOND 0-1YR UCITS ETF": ["Bonds", "Government bonds", "United States", "North America", "USD"],
  "SS SPDR FTSE GLOBAL CONVERTIBLE BOND UCITS ETF": ["Bonds", "Convertible bonds", "World", "World", null],
  "UBS LUX MONEY MARKET USD-PREFERRED USD ACC": ["Cash", "Money market", "United States", "North America", "USD"],
  "ISHARES MSCI ALL COUNTRY ASIA EX JAPAN ETF": ["Equities", "Equity", "Asia ex Japan", "Asia", null],
  "ISHARES S&P 500 GROWTH ETF": ["Equities", "Equity", "United States", "North America", null],
  // ---- liquidity
  "CC (EUR) en BANCO BPI": ["Cash", "Bank deposits", "Portugal", "Europe", "EUR"],
  "CC (EUR) en CECABANK": ["Cash", "Bank deposits", "Spain", "Europe", "EUR"],
  "CC (GBP) en CECABANK": ["Cash", "Bank deposits", "Spain", "Europe", "GBP"],
  "CC (JPY) en CECABANK": ["Cash", "Bank deposits", "Spain", "Europe", "JPY"],
  "CC (USD) en CECABANK": ["Cash", "Bank deposits", "Spain", "Europe", "USD"],
  "Valores Ativos": ["Cash", "Other receivables & payables", "Unknown", "Unknown", "EUR"],
  "Valores Passivos": ["Cash", "Other receivables & payables", "Unknown", "Unknown", "EUR"],
};

/** Fallback for a position that is not in INSTRUMENT_DICTIONARY (a new name
    next month): infer asset class, sub-class and a hedge flag from the NAME
    and the report section. Never throws; "Unclassified" when nothing fits. */
function inferInstrument(name, categoryPath) {
  const u = String(name || "").toUpperCase();
  const path = String(categoryPath || "");
  const hedged = /HDGD|HEDGED|\bHGD\b|-\w*H EUR\b|\bH EUR\b|-HI EUR|-IH EUR|-KH EUR/.test(u);
  let assetClass = "Unclassified", subClass = "Not identified";
  if (/Dep[óo]sitos|Liquidez/i.test(path) || /^CC \(/.test(u)) { assetClass = "Cash"; subClass = "Bank deposits"; }
  else if (/regularizar/i.test(path) || /^VALORES (ATIVOS|PASSIVOS)/.test(u)) { assetClass = "Cash"; subClass = "Other receivables & payables"; }
  else if (/MONEY MARKET|LIQUIDITY|LIQUIDEZ/.test(u)) { assetClass = "Cash"; subClass = "Money market"; }
  else if (/PHYSICAL GOLD|GOLD ETC|COMMODIT/.test(u)) { assetClass = "Alternatives"; subClass = "Gold & commodities"; }
  else if (/ABS RET|MKTNEUTRAL|MARKET NEUTRAL|ALTERNATIVE|DISLOCATION|LONG.?SHORT/.test(u)) { assetClass = "Alternatives"; subClass = "Absolute return"; }
  else if (/TREASURY|GOVERNMENT|GOV\b|BUND|LETRAS|\bGILT|OAT\b/.test(u) && !/CORP/.test(u)) { assetClass = "Bonds"; subClass = /I\/L|TIPS|INFLATION/.test(u) ? "Inflation-linked bonds" : "Government bonds"; }
  else if (/\bHY\b|HIGH YIELD|HIGH INCOME/.test(u)) { assetClass = "Bonds"; subClass = "High-yield credit"; }
  else if (/CORP|CREDIT|IG\b/.test(u)) { assetClass = "Bonds"; subClass = "Corporate bonds"; }
  else if (/BOND|BND|AGGREGATE|FRN|\d+(\.\d+)?%\s+\d\d\.\d\d\.\d\d/.test(u)) { assetClass = "Bonds"; subClass = "Aggregate bonds"; }
  else if (/ETF|UCITS|FUND|EQ\b|EQUITY|ACC\b|\bINC\b/.test(u)) { assetClass = "Equities"; subClass = "Equity"; }
  return { assetClass, subClass, currencyExposure: hedged ? "EUR" : null, hedged };
}

/**
 * Classifies one security. Returns { country, region, method } where
 * method is one of "exact" | "pattern" | "issuer" | "government" |
 * "unknown" - surfaced in the UI so a user reviewing results can tell
 * a confident exact-match apart from a fresh pattern guess.
 */
function classifySecurity(name, categoryPath) {
  const inferred = inferInstrument(name, categoryPath);
  const base = { assetClass: inferred.assetClass, subClass: inferred.subClass, currency: inferred.currencyExposure };
  if (!name) return { country: "Unknown", region: "Unknown", ...base, method: "unknown" };

  const inst = INSTRUMENT_DICTIONARY[name];
  if (inst) {
    return { country: inst[2], region: inst[3], assetClass: inst[0], subClass: inst[1], currency: inst[4], method: "exact" };
  }

  if (SECURITY_DICTIONARY[name]) {
    return { ...SECURITY_DICTIONARY[name], ...base, method: "exact" };
  }

  const upper = name.toUpperCase();

  for (const rule of PATTERN_RULES) {
    if (rule.test.test(upper)) return { country: rule.country, region: rule.region, ...base, method: "pattern" };
  }
  for (const rule of ISSUER_RULES) {
    if (rule.test.test(upper)) return { country: rule.country, region: rule.region, ...base, method: "issuer" };
  }
  for (const rule of GOVERNMENT_BOND_RULES) {
    if (rule.test.test(upper)) return { country: rule.country, region: rule.region, ...base, method: "government" };
  }

  return { country: "Unknown", region: "Unknown", ...base, method: "unknown" };
}

/**
 * Classifies every holding in a fundHoldings-shaped array (see
 * consolidate.js: [fundName, period, categoryPath, name, currency,
 * qty, price, priceType, marketValue, weightPct]). Returns the same
 * rows with country/region/method appended, plus a separate list of
 * just the ones that came back Unknown (method === "unknown") for the
 * Unclassified Securities view.
 */
function classifyHoldings(fundHoldings) {
  const classified = fundHoldings.map((row) => {
    const name = row[3];
    const result = classifySecurity(name, row[2]);
    return { row, name, ...result };
  });
  const unclassified = classified.filter((c) => c.method === "unknown");
  return { classified, unclassified };
}

/** Records a manual correction in the in-memory dictionary for the
    rest of this session (so the same security classified twice in one
    import batch stays consistent), and returns the entry that should
    be queued as a "pending dictionary addition" for the user to copy
    into the real Security Classifications sheet - this module never
    writes to the workbook itself. */
function recordManualClassification(name, country, region) {
  SECURITY_DICTIONARY[name] = { country, region };
  return { name, country, region, method: "manual", date: new Date().toISOString().slice(0, 10) };
}

/** The full allowed-value enum for manual classification, each mapped
    to its region - lets the Data Hub UI offer a single Country dropdown
    and derive Region automatically, rather than asking for both. */
const ALLOWED_VALUES_TO_REGION = {
  Portugal: "Europe", Spain: "Europe", Germany: "Europe", France: "Europe", Italy: "Europe",
  Netherlands: "Europe", Belgium: "Europe", Switzerland: "Europe", Sweden: "Europe", Norway: "Europe",
  Denmark: "Europe", Finland: "Europe", Ireland: "Europe", "United Kingdom": "Europe", Europe: "Europe",
  "United States": "North America", Canada: "North America",
  Japan: "Asia", China: "Asia", India: "Asia", Asia: "Asia",
  Brazil: "South America", Australia: "Oceania", Mexico: "Emerging Markets", Iberia: "Europe", "Euro Area": "Europe", "Latin America": "Emerging Markets", "Asia ex Japan": "Asia",
  "Emerging Markets": "Emerging Markets", Global: "Global", World: "World",
};

window.BPIGeoClassifier = {
  classifySecurity,
  classifyHoldings,
  recordManualClassification,
  SECURITY_DICTIONARY,
  INSTRUMENT_DICTIONARY,
  inferInstrument,
  ALLOWED_VALUES_TO_REGION,
};
