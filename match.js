'use strict';

/**
 * REFINED MATCHING SCRIPT - Conservative Approach
 * 
 * Priority order:
 * 1. Exact supplier_code match (HIGHEST confidence)
 * 2. Normalized supplier_code match (HIGH confidence)
 * 3. TecDoc number match (MEDIUM confidence)
 * 4. Brand prefix stripping (MEDIUM-LOW confidence)
 * 
 * REMOVED: Fuzzy matching (Levenshtein) - causes false positives
 * REMOVED: Over-aggressive normalizations (numbers-only, etc.)
 * 
 * Usage:
 *   node match.js                    # Run analysis and generate reports
 *   node match.js --apply            # Apply matched.csv to database
 *   node match.js --stats            # Show matching statistics
 *   node match.js --debug <id>       # Debug a specific autopart ID
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { BRAND_PREFIXES } = require('./normalizer');

// Load .env
require('dotenv').config({ path: path.join(__dirname, '.env') });

const OUTPUT_DIR = path.join(__dirname, 'output');

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'autoparts',
  user: process.env.DB_USER || 'postgres_admin',
  password: process.env.DB_PASSWORD || 'postgres_password',
  max: 5,
});

// ── Conservative Matching Strategies ────────────────────────────────────────

/**
 * Common brand suffixes that are often appended to catalog numbers.
 * These will be stripped during normalization.
 */
const COMMON_BRAND_SUFFIXES = [
  'WIX', 'GATEX', 'OE', 'STABILUS', 'LPR', 'NGK', 
  'FEBI', 'VALEO', 'NRF', 'MONROE', 'HEPU'
  // Note: 'C' excluded as it's too generic and could be part of actual catalog number
];

/**
 * Generate ONLY conservative normalization variants.
 * No fuzzy matching, no aggressive transformations.
 */
function generateConservativeVariants(catalogNumber, brandName) {
  if (!catalogNumber || !catalogNumber.trim()) return [];

  const variants = [];
  const base = catalogNumber.trim().toUpperCase();
  const normalizedBrand = brandName ? brandName.trim().toUpperCase() : '';

  // 1. Exact (normalized whitespace + uppercase)
  const collapsed = base.replace(/\s+/g, ' ').trim();
  variants.push({ value: collapsed, description: 'exact', confidence: 'high' });

  // 2. Strip common brand suffixes (WIX, GATEX, OE, etc.)
  const variantsWithoutSuffixes = [];
  let withoutWix = collapsed; // For use in step 4 (trailing A from suffix-stripped)
  for (const suffix of COMMON_BRAND_SUFFIXES) {
    const withoutSuffix = stripSuffix(collapsed, suffix);
    if (withoutSuffix !== collapsed && !variantsWithoutSuffixes.includes(withoutSuffix)) {
      variantsWithoutSuffixes.push(withoutSuffix);
      variants.push({ value: withoutSuffix, description: `strip_${suffix.toLowerCase()}_suffix`, confidence: 'high' });
      if (suffix === 'WIX') withoutWix = withoutSuffix;
    }
  }

  // 3. Strip brand suffix (if brand known and not already stripped)
  let withoutBrandSuffix = collapsed; // Default for use in step 6
  if (normalizedBrand) {
    withoutBrandSuffix = stripSuffix(collapsed, normalizedBrand);
    if (withoutBrandSuffix !== collapsed && !variantsWithoutSuffixes.includes(withoutBrandSuffix)) {
      variants.push({ value: withoutBrandSuffix, description: 'strip_brand_suffix', confidence: 'high' });
    }
  }

  // 4. Strip trailing 'A' (duplicate indicator)
  if (collapsed.endsWith('A') && collapsed.length > 1 && !isNaN(collapsed.charAt(collapsed.length - 2))) {
    // Only strip 'A' if it follows a digit (e.g., "7501A" -> "7501")
    const withoutA = collapsed.slice(0, -1).trim();
    variants.push({ value: withoutA, description: 'strip_trailing_A', confidence: 'high' });
    
    // Also try without WIX and trailing A
    if (withoutWix !== collapsed) {
      const withoutWixAndA = withoutWix.endsWith('A') && withoutWix.length > 1
        ? withoutWix.slice(0, -1).trim()
        : withoutWix;
      if (withoutWixAndA !== withoutWix) {
        variants.push({ value: withoutWixAndA, description: 'strip_wix+trailing_A', confidence: 'high' });
      }
    }
  }

  // 5. Remove spaces (common variation)
  const noSpaces = collapsed.replace(/ /g, '');
  if (noSpaces !== collapsed) {
    variants.push({ value: noSpaces, description: 'no_spaces', confidence: 'high' });
  }

  // 6. Brand prefix stripping (ONLY if brand is in BRAND_PREFIXES map)
  if (normalizedBrand && BRAND_PREFIXES[normalizedBrand]) {
    const prefix = BRAND_PREFIXES[normalizedBrand];
    const withoutPrefix = stripPrefix(collapsed, prefix);
    if (withoutPrefix !== collapsed) {
      variants.push({ value: withoutPrefix, description: 'strip_brand_prefix', confidence: 'medium' });
    }
    
    // Also try: strip prefix from suffix-stripped version
    const withoutSuffix = withoutBrandSuffix || withoutWix;
    if (withoutSuffix !== collapsed) {
      const withoutBoth = stripPrefix(withoutSuffix, prefix);
      if (withoutBoth !== withoutSuffix) {
        variants.push({ value: withoutBoth, description: 'strip_prefix+suffix', confidence: 'medium' });
      }
    }
  }

  return variants;
}

function stripSuffix(catalogNumber, suffix) {
  const upper = suffix.toUpperCase();
  // Try with space separator
  if (catalogNumber.endsWith(' ' + upper)) {
    return catalogNumber.slice(0, catalogNumber.length - upper.length - 1).trim();
  }
  // Try without space (suffix glued to number)
  if (catalogNumber.endsWith(upper) && catalogNumber.length > upper.length) {
    return catalogNumber.slice(0, catalogNumber.length - upper.length).trim();
  }
  return catalogNumber;
}

function stripPrefix(catalogNumber, prefix) {
  const upper = prefix.toUpperCase();
  if (catalogNumber.startsWith(upper) && catalogNumber.length > upper.length) {
    return catalogNumber.slice(upper.length).trim();
  }
  return catalogNumber;
}

// ── Database Operations ────────────────────────────────────────────────────────

const BATCH_SIZE = 1500;       // Larger batches = fewer DB round-trips
const MAX_VARIANTS_PER_QUERY = 8000; // Larger chunks = fewer queries (PostgreSQL handles this fine)

/**
 * Query supplier catalog for matching variants (memory-efficient - no full load).
 * Returns a map: variant -> [{ tecdoc_number, tecdoc_supplier_id, brand, ... }]
 * Uses indexes idx_spc_supplier_code_upper, idx_spc_article_number_upper, idx_spc_tecdoc_number_upper
 */
async function queryCatalogForVariants(client, variantStrings) {
  if (variantStrings.length === 0) return { supplierCode: new Map(), articleNumber: new Map(), tecdoc: new Map() };

  const unique = [...new Set(variantStrings)].filter(Boolean);
  if (unique.length === 0) return { supplierCode: new Map(), articleNumber: new Map(), tecdoc: new Map() };

  const results = { supplierCode: new Map(), articleNumber: new Map(), tecdoc: new Map() };

  for (let i = 0; i < unique.length; i += MAX_VARIANTS_PER_QUERY) {
    const chunk = unique.slice(i, i + MAX_VARIANTS_PER_QUERY);

    const { rows } = await client.query(
      `SELECT supplier_source, supplier_code, article_number, tecdoc_number, tecdoc_supplier_id, brand,
              name, description, barcode, buy_price, sell_price
       FROM supplier_product_catalog
       WHERE (supplier_code IS NOT NULL AND UPPER(TRIM(supplier_code)) = ANY($1::text[]))
          OR (article_number IS NOT NULL AND article_number != '' AND UPPER(TRIM(article_number)) = ANY($1::text[]))
          OR (tecdoc_number IS NOT NULL AND tecdoc_number != '' AND UPPER(TRIM(tecdoc_number)) = ANY($1::text[]))`,
      [chunk]
    );

    for (const row of rows) {
      const lean = {
        tecdoc_number: row.tecdoc_number ? row.tecdoc_number.trim() : null,
        tecdoc_supplier_id: row.tecdoc_supplier_id ? row.tecdoc_supplier_id.trim() : null,
        brand: row.brand || '',
        supplier_source: row.supplier_source,
        supplier_code: row.supplier_code,
        article_number: row.article_number ? row.article_number.trim() : null,
        name: row.name ? row.name.trim() : null,
        description: row.description ? row.description.trim() : null,
        barcode: row.barcode ? row.barcode.trim() : null,
        buy_price: row.buy_price,
        sell_price: row.sell_price,
      };

      if (row.supplier_code && row.supplier_code.trim()) {
        const key = row.supplier_code.trim().toUpperCase();
        if (!results.supplierCode.has(key)) results.supplierCode.set(key, []);
        results.supplierCode.get(key).push(lean);
      }
      if (row.article_number && row.article_number.trim()) {
        const key = row.article_number.trim().toUpperCase();
        if (!results.articleNumber.has(key)) results.articleNumber.set(key, []);
        results.articleNumber.get(key).push(lean);
      }
      if (row.tecdoc_number && row.tecdoc_number.trim()) {
        const key = row.tecdoc_number.trim().toUpperCase();
        if (!results.tecdoc.has(key)) results.tecdoc.set(key, []);
        results.tecdoc.get(key).push(lean);
      }
    }
  }

  return results;
}

async function loadUnenrichedAutoparts(client) {
  const result = await client.query(`
    SELECT id, catalog_number, catalog_id, name
    FROM autoparts
    WHERE tecdoc_number IS NULL OR tecdoc_number = ''
    ORDER BY id
  `);
  return result.rows;
}

async function loadCatalogBrands(client) {
  const result = await client.query('SELECT id, name FROM catalogs');
  const map = new Map();
  for (const row of result.rows) {
    map.set(row.id, row.name);
  }
  return map;
}

// ── Conservative Matching Engine ───────────────────────────────────────────────

/**
 * Find matches using conservative strategy.
 * Priority: supplier_code → article_number → tecdoc_number → brand prefix stripping
 */
function findMatches(catalogNumber, brandName, indexes) {
  const supplierCodeIndex = indexes?.supplierCode ?? new Map();
  const articleNumberIndex = indexes?.articleNumber ?? new Map();
  const tecdocIndex = indexes?.tecdoc ?? new Map();
  const seenKeys = new Set(); // Track unique TecDoc pairs
  
  // Generate conservative variants
  const variants = generateConservativeVariants(catalogNumber, brandName);
  
  // Priority 1: Match by supplier_code (Autoplus uses this for part numbers)
  for (const variant of variants) {
    const candidates = supplierCodeIndex.get(variant.value) || [];
    
    if (candidates.length > 0) {
      const matches = deduplicateAndCreateMatches(
        candidates,
        'supplier_code',
        variant.description,
        variant.confidence,
        seenKeys
      );
      
      if (matches.length > 0) {
        return { matches, matchSource: 'supplier_code' };
      }
    }
  }
  
  // Priority 2: Match by article_number (Intercars uses this for part numbers)
  for (const variant of variants) {
    const candidates = articleNumberIndex.get(variant.value) || [];
    
    if (candidates.length > 0) {
      const matches = deduplicateAndCreateMatches(
        candidates,
        'article_number',
        variant.description,
        variant.confidence,
        seenKeys
      );
      
      if (matches.length > 0) {
        return { matches, matchSource: 'article_number' };
      }
    }
  }
  
  // Priority 3: Match by tecdoc_number (if no supplier_code or article_number match)
  for (const variant of variants) {
    const candidates = tecdocIndex.get(variant.value) || [];
    
    if (candidates.length > 0) {
      const matches = deduplicateAndCreateMatches(
        candidates,
        'tecdoc',
        variant.description,
        variant.confidence,
        seenKeys
      );
      
      if (matches.length > 0) {
        return { matches, matchSource: 'tecdoc' };
      }
    }
  }
  
  return { matches: [], matchSource: 'none' };
}

/**
 * Deduplicate candidates by TecDoc pair and create match objects.
 */
function deduplicateAndCreateMatches(candidates, matchType, strategy, confidence, seenKeys) {
  const pairMap = new Map();
  
  for (const c of candidates) {
    // Use tecdoc_number as primary key if available
    const hasValidTecdoc = c.tecdoc_number && c.tecdoc_number.trim();
    const key = hasValidTecdoc
      ? `${c.tecdoc_number.trim()}||${(c.tecdoc_supplier_id || '').trim()}`
      : `${c.supplier_source}||${c.supplier_code}`;
    
    if (!seenKeys.has(key) && !pairMap.has(key)) {
      pairMap.set(key, {
        tecdoc_number: hasValidTecdoc ? c.tecdoc_number.trim() : null,
        tecdoc_supplier_id: hasValidTecdoc && c.tecdoc_supplier_id ? c.tecdoc_supplier_id.trim() : null,
        brand: c.brand || '',
        supplier_source: c.supplier_source,
        supplier_code: c.supplier_code,
        article_number: c.article_number || null,
        name: c.name || null,
        description: c.description || null,
        barcode: c.barcode || null,
        buy_price: c.buy_price,
        sell_price: c.sell_price,
        confidence,
        strategy: `${matchType}:${strategy}`,
        matchType,
      });
      seenKeys.add(key);
    }
  }
  
  return Array.from(pairMap.values());
}

/**
 * Run enrichment analysis with conservative matching.
 * Uses batched SQL queries instead of loading full catalog into memory.
 */
async function runAnalysis(client) {
  console.log('\n── Loading unenriched autoparts...');
  const autoparts = await loadUnenrichedAutoparts(client);
  console.log(`  Found ${autoparts.length} autoparts without TecDoc IDs`);

  console.log('── Loading brand names...');
  const catalogBrands = await loadCatalogBrands(client);

  console.log(`── Running conservative matching (batch size: ${BATCH_SIZE}, memory-efficient)...\n`);

  const matched = [];
  const unmatched = [];
  const stats = {
    supplier_code_exact: 0,
    supplier_code_normalized: 0,
    article_number_exact: 0,
    article_number_normalized: 0,
    tecdoc_exact: 0,
    tecdoc_normalized: 0,
    brand_filtered: 0,
    matched_no_tecdoc: 0,
  };

  for (let batchStart = 0; batchStart < autoparts.length; batchStart += BATCH_SIZE) {
    const batch = autoparts.slice(batchStart, batchStart + BATCH_SIZE);

    if (batchStart % 5000 === 0 && batchStart > 0) {
      console.log(`  Processed ${batchStart}/${autoparts.length} autoparts...`);
    }

    const allVariants = new Set();
    for (const autopart of batch) {
      const brandName = autopart.catalog_id ? catalogBrands.get(autopart.catalog_id) || null : null;
      const variants = generateConservativeVariants(autopart.catalog_number, brandName);
      for (const v of variants) {
        if (v.value && v.value.trim()) allVariants.add(v.value);
      }
    }

    const indexes = await queryCatalogForVariants(client, [...allVariants]);

    for (const autopart of batch) {
      const brandName = autopart.catalog_id ? catalogBrands.get(autopart.catalog_id) || null : null;
      const catalogNumber = autopart.catalog_number;

      if (!catalogNumber || !catalogNumber.trim()) {
        unmatched.push({
          autopart_id: autopart.id,
          catalog_number: catalogNumber || '',
          brand: brandName || '',
          reason: 'empty_catalog_number',
        });
        continue;
      }

      const { matches: rawMatches, matchSource } = findMatches(catalogNumber, brandName, indexes);

      if (rawMatches.length === 0) {
        unmatched.push({
          autopart_id: autopart.id,
          catalog_number: catalogNumber,
          brand: brandName || '',
          reason: 'no_match_found',
        });
        continue;
      }

      let filteredMatches = rawMatches;
      if (brandName && brandName.trim()) {
        const normalizedBrand = brandName.trim().toUpperCase();
        const brandFiltered = rawMatches.filter(
          (m) => m.brand && m.brand.trim().toUpperCase().includes(normalizedBrand)
        );
        if (brandFiltered.length > 0) {
          filteredMatches = brandFiltered;
          stats.brand_filtered++;
        }
      }

      const highConfidence = filteredMatches.filter(m => m.confidence === 'high');
      const finalMatches = highConfidence.length > 0 ? highConfidence : filteredMatches;

      if (finalMatches.length === 1) {
        const match = finalMatches[0];
        // All single matches go to matched.csv (with or without tecdoc) - we enrich with supplier data
        matched.push({
          autopart_id: autopart.id,
          catalog_number: catalogNumber,
          autopart_brand: brandName || '',
          tecdoc_number: match.tecdoc_number || null,
          tecdoc_supplier_id: match.tecdoc_supplier_id || null,
          matched_brand: match.brand,
          supplier_source: match.supplier_source,
          supplier_code: match.supplier_code,
          supplier_article_number: match.article_number,
          supplier_name: match.name,
          supplier_description: match.description,
          supplier_barcode: match.barcode,
          supplier_buy_price: match.buy_price,
          supplier_sell_price: match.sell_price,
          strategy: match.strategy,
          confidence: match.confidence,
          matchType: match.matchType,
        });

        if (match.tecdoc_number) {
          if (matchSource === 'supplier_code') {
            if (match.strategy.includes('exact')) stats.supplier_code_exact++;
            else stats.supplier_code_normalized++;
          } else if (matchSource === 'article_number') {
            if (match.strategy.includes('exact')) stats.article_number_exact++;
            else stats.article_number_normalized++;
          } else {
            if (match.strategy.includes('exact')) stats.tecdoc_exact++;
            else stats.tecdoc_normalized++;
          }
        } else {
          stats.matched_no_tecdoc = (stats.matched_no_tecdoc || 0) + 1;
        }
      } else if (finalMatches.length > 1) {
        const validCandidates = finalMatches.filter(m => m.tecdoc_number);

        if (validCandidates.length > 0) {
          // Multiple candidates - treat as unmatched. Manual review of 22k+ rows not feasible.
          // During delivery, duplicates may occur but that is accepted.
          unmatched.push({
            autopart_id: autopart.id,
            catalog_number: catalogNumber,
            brand: brandName || '',
            reason: 'ambiguous_multiple_candidates',
          });
        } else {
          unmatched.push({
            autopart_id: autopart.id,
            catalog_number: catalogNumber,
            brand: brandName || '',
            reason: 'multiple_matches_but_no_tecdoc',
          });
        }
      } else {
        unmatched.push({
          autopart_id: autopart.id,
          catalog_number: catalogNumber,
          brand: brandName || '',
          reason: 'all_matches_filtered_by_brand',
        });
      }
    }
  }

  console.log(`\n  Matching statistics:`);
  console.log(`    Supplier code (exact):      ${stats.supplier_code_exact}`);
  console.log(`    Supplier code (normalized): ${stats.supplier_code_normalized}`);
  console.log(`    Article number (exact):     ${stats.article_number_exact}`);
  console.log(`    Article number (normalized):${stats.article_number_normalized}`);
  console.log(`    TecDoc (exact):             ${stats.tecdoc_exact}`);
  console.log(`    TecDoc (normalized):        ${stats.tecdoc_normalized}`);
  console.log(`    Matched (no TecDoc):        ${stats.matched_no_tecdoc}`);
  console.log(`    Brand-filtered:             ${stats.brand_filtered}`);

  return { matched, unmatched, total: autoparts.length, stats };
}

// ── Report Output ──────────────────────────────────────────────────────────────

function escapeCsvField(value) {
  if (value == null) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function writeMatchedCsv(matched, filePath) {
  const header = 'autopart_id,catalog_number,autopart_brand,tecdoc_number,tecdoc_supplier_id,matched_brand,supplier_source,supplier_code,supplier_article_number,supplier_name,supplier_description,supplier_barcode,supplier_buy_price,supplier_sell_price,strategy,confidence,match_type';
  const lines = matched.map((m) =>
    [
      m.autopart_id,
      m.catalog_number,
      m.autopart_brand,
      m.tecdoc_number,
      m.tecdoc_supplier_id,
      m.matched_brand,
      m.supplier_source,
      m.supplier_code,
      m.supplier_article_number || '',
      m.supplier_name || '',
      m.supplier_description || '',
      m.supplier_barcode || '',
      m.supplier_buy_price ?? '',
      m.supplier_sell_price ?? '',
      m.strategy,
      m.confidence,
      m.matchType,
    ]
      .map(escapeCsvField)
      .join(',')
  );
  fs.writeFileSync(filePath, [header, ...lines].join('\n'), 'utf-8');
}

function writeUnmatchedCsv(unmatched, filePath) {
  const header = 'autopart_id,catalog_number,brand,reason';
  const lines = unmatched.map((u) =>
    [u.autopart_id, u.catalog_number, u.brand, u.reason]
      .map(escapeCsvField)
      .join(',')
  );
  fs.writeFileSync(filePath, [header, ...lines].join('\n'), 'utf-8');
}

// ── Apply Logic ────────────────────────────────────────────────────────────────

async function applyMatchesFromFile(client, filePath) {
  if (!fs.existsSync(filePath)) {
    console.error(`File not found: ${filePath}`);
    process.exit(1);
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split('\n').filter((l) => l.trim());

  if (lines.length < 2) {
    console.log('No matches to apply (file is empty or header-only).');
    return 0;
  }

  // Skip header
  const dataLines = lines.slice(1);
  const matches = [];

  for (const line of dataLines) {
    // Parse CSV line handling quoted fields
    const fields = [];
    let inQuotes = false;
    let current = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (c === ',' && !inQuotes) {
        fields.push(current);
        current = '';
      } else {
        current += c;
      }
    }
    fields.push(current);

    if (fields.length < 6) continue;

    const autopartId = parseInt(fields[0], 10);
    if (isNaN(autopartId)) continue;

    // All matched rows (with or without tecdoc) - we enrich with supplier data
    matches.push({
      autopart_id: autopartId,
      tecdoc_number: (fields[3] != null && fields[3].trim()) ? fields[3].trim() : null,
      tecdoc_supplier_id: (fields[4] != null && fields[4].trim()) ? fields[4].trim() : null,
      matched_brand: (fields[5] != null && fields[5].trim()) ? fields[5].trim() : null,
      supplier_source: (fields[6] != null && fields[6].trim()) ? fields[6].trim() : null,
      supplier_code: (fields[7] != null && fields[7].trim()) ? fields[7].trim() : null,
      description: (fields[10] != null && fields[10].trim()) ? fields[10].trim() : null,
      barcode: (fields[11] != null && fields[11].trim()) ? fields[11].trim() : null,
    });
  }

  console.log(`  Loaded ${matches.length} matches from ${filePath}`);

  let totalUpdated = 0;
  const BATCH_SIZE = 1000;

  for (let i = 0; i < matches.length; i += BATCH_SIZE) {
    const batch = matches.slice(i, i + BATCH_SIZE);

    await client.query('BEGIN');
    for (const m of batch) {
      const result = await client.query(
        `UPDATE autoparts 
         SET tecdoc_number = NULLIF(TRIM($1), ''),
             tecdoc_supplier_id = NULLIF(TRIM($2), ''),
             brand = $3,
             description = NULLIF(TRIM($4), ''),
             barcode = NULLIF(TRIM($5), ''),
             supplier_sku = NULLIF(TRIM($6), ''),
             supplier_source = NULLIF(TRIM($7), '')
         WHERE id = $8 AND (tecdoc_number IS NULL OR tecdoc_number = '')`,
        [
          m.tecdoc_number || '',
          m.tecdoc_supplier_id || '',
          m.matched_brand || '',
          m.description || '',
          m.barcode || '',
          m.supplier_code || '',
          m.supplier_source || '',
          m.autopart_id,
        ]
      );
      totalUpdated += result.rowCount;
    }
    await client.query('COMMIT');

    if (i % 10000 === 0 && i > 0) {
      console.log(`    Applied ${totalUpdated} updates so far...`);
    }
  }

  return totalUpdated;
}

// ── Debug Mode ─────────────────────────────────────────────────────────────────

async function debugAutopart(client, autopartId) {
  const autopart = await client.query(
    'SELECT id, catalog_number, catalog_id, name FROM autoparts WHERE id = $1',
    [autopartId]
  );

  if (autopart.rows.length === 0) {
    console.error(`Autopart ${autopartId} not found`);
    return;
  }

  const ap = autopart.rows[0];
  const catalogBrands = await loadCatalogBrands(client);
  const brandName = ap.catalog_id ? catalogBrands.get(ap.catalog_id) || null : null;

  const variants = generateConservativeVariants(ap.catalog_number, brandName);
  const variantStrings = variants.map((v) => v.value).filter(Boolean);
  const indexes = await queryCatalogForVariants(client, variantStrings);

  console.log(`\n── Debugging Autopart ID: ${ap.id}`);
  console.log(`  Catalog Number: ${ap.catalog_number}`);
  console.log(`  Brand: ${brandName || '(none)'}`);
  console.log(`  Name: ${ap.name || '(none)'}`);

  console.log(`\n  Generated ${variants.length} conservative variants:`);
  variants.forEach((v, i) => {
    console.log(`    ${i + 1}. "${v.value}" - ${v.description} (${v.confidence})`);
  });

  const { matches, matchSource } = findMatches(ap.catalog_number, brandName, indexes);
  console.log(`\n  Match source: ${matchSource}`);
  console.log(`  Found ${matches.length} potential matches:`);
  matches.forEach((m, i) => {
    console.log(`    ${i + 1}. TecDoc: ${m.tecdoc_number || '(none)'} | Supplier ID: ${m.tecdoc_supplier_id || '(none)'}`);
    console.log(`       Brand: ${m.brand || '(none)'} | Source: ${m.supplier_source} | Code: ${m.supplier_code}`);
    console.log(`       ${m.confidence} confidence | Strategy: ${m.strategy}`);
  });
}

// ── CLI ────────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const applyMode = args.includes('--apply');
  const statsMode = args.includes('--stats');
  const debugIdx = args.indexOf('--debug');
  const debugId = debugIdx >= 0 ? parseInt(args[debugIdx + 1], 10) : null;

  if (debugId) {
    const client = await pool.connect();
    try {
      await debugAutopart(client, debugId);
    } finally {
      client.release();
    }
    await pool.end();
    return;
  }

  if (applyMode) {
    const filePath = path.join(OUTPUT_DIR, 'matched.csv');
    console.log(`\n── Applying matches from: ${filePath}`);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await applyMatchesFromFile(client, filePath);
      await client.query('COMMIT');
      console.log(`\n  ✅ Done! Updated ${updated} autoparts with TecDoc IDs.`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('❌ Error applying matches:', err.message);
      process.exit(1);
    } finally {
      client.release();
    }

    await pool.end();
    return;
  }

  if (statsMode) {
    const client = await pool.connect();
    try {
      const catalogStats = await client.query(`
        SELECT supplier_source, COUNT(*) as count
        FROM supplier_product_catalog
        GROUP BY supplier_source
      `);
      const autopartStats = await client.query(`
        SELECT 
          COUNT(*) as total,
          COUNT(CASE WHEN tecdoc_number IS NOT NULL AND tecdoc_number != '' THEN 1 END) as with_tecdoc,
          COUNT(CASE WHEN tecdoc_number IS NULL OR tecdoc_number = '' THEN 1 END) as without_tecdoc
        FROM autoparts
      `);

      console.log('\n══════════════════════════════════════════════');
      console.log('  DATABASE STATISTICS');
      console.log('══════════════════════════════════════════════');
      console.log('\n  Supplier Catalog:');
      for (const row of catalogStats.rows) {
        console.log(`    ${row.supplier_source}: ${parseInt(row.count, 10).toLocaleString()} entries`);
      }
      console.log('\n  Autoparts:');
      const ap = autopartStats.rows[0];
      console.log(`    Total: ${parseInt(ap.total, 10).toLocaleString()}`);
      console.log(`    With TecDoc: ${parseInt(ap.with_tecdoc, 10).toLocaleString()}`);
      console.log(`    Without TecDoc: ${parseInt(ap.without_tecdoc, 10).toLocaleString()}`);
      const matchRate = ap.total > 0 ? ((ap.with_tecdoc / ap.total) * 100).toFixed(1) : '0.0';
      console.log(`    Current Match Rate: ${matchRate}%`);
      console.log('══════════════════════════════════════════════\n');
    } finally {
      client.release();
    }

    await pool.end();
    return;
  }

  // Run analysis
  const client = await pool.connect();
  const startTime = Date.now();

  try {
    const { matched, unmatched, total, stats } = await runAnalysis(client);

    const elapsed = Date.now() - startTime;
    const matchRate = total > 0 ? ((matched.length / total) * 100).toFixed(1) : '0.0';

    console.log('\n══════════════════════════════════════════════');
    console.log('  ENRICHMENT RESULTS');
    console.log('══════════════════════════════════════════════');
    console.log(`  Total autoparts analyzed:        ${total.toLocaleString()}`);
    console.log(`  Matched (confident):             ${matched.length.toLocaleString()}`);
    console.log(`  Unmatched:                       ${unmatched.length.toLocaleString()}`);
    console.log(`  Match rate:                      ${matchRate}%`);
    console.log(`  Elapsed time:                    ${(elapsed / 1000).toFixed(1)}s`);
    console.log('══════════════════════════════════════════════\n');

    // Write reports
    if (!fs.existsSync(OUTPUT_DIR)) {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    }

    const matchedPath = path.join(OUTPUT_DIR, 'matched.csv');
    const unmatchedPath = path.join(OUTPUT_DIR, 'unmatched.csv');

    writeMatchedCsv(matched, matchedPath);
    writeUnmatchedCsv(unmatched, unmatchedPath);

    console.log(`  ✅ Reports written to:`);
    console.log(`     ${matchedPath}`);
    console.log(`     ${unmatchedPath}`);
    console.log(`\n  📋 Next steps:`);
    console.log(`     1. Review matched.csv - these are confident matches`);
    console.log(`     2. Run: node match.js --apply (to apply matched.csv)`);
    console.log(`     3. Run: node match.js --debug <id> (to debug specific parts)\n`);

  } finally {
    client.release();
  }

  await pool.end();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
