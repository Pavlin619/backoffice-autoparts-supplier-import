'use strict';

/**
 * Standalone enrichment tool for autoparts TecDoc matching.
 *
 * Usage:
 *   # Step 1: Load supplier CSVs into supplier_product_catalog + run analysis
 *   node enrich.js --intercars path/to/ProductInformation.csv --intercars-prices path/to/StockPrice.csv --autoplus path/to/autoplus.csv
 *
 *   # Step 1b: Load stock prices only (update prices for existing INTERCARS entries)
 *   node enrich.js --intercars-prices path/to/StockPrice.csv
 *
 *   # Step 1c: Run analysis only (if CSVs are already loaded)
 *   node enrich.js --analyze-only
 *
 *   # Step 2: Review output/matched.csv, output/unmatched.csv
 *
 *   # Step 3: Apply all matched results to autoparts table
 *   node enrich.js --apply
 *
 *   # Step 3b: Apply from a custom CSV file
 *   node enrich.js --apply-file output/manual-resolved.csv
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { Pool } = require('pg');
const { generateNormalizedVariants, describeVariant } = require('./normalizer');

// Load .env from script directory
require('dotenv').config({ path: path.join(__dirname, '.env') });

// ── Config ───────────────────────────────────────────────────────────────────

const OUTPUT_DIR = path.join(__dirname, 'output');
const BATCH_SIZE = 5000;

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'autoparts',
  user: process.env.DB_USER || 'postgres_admin',
  password: process.env.DB_PASSWORD || 'postgres_password',
  max: 5,
});

// ── CSV Parsing ──────────────────────────────────────────────────────────────


function cleanField(field) {
  if (!field) return '';
  let cleaned = field.trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
    cleaned = cleaned.slice(1, -1);
  }
  return cleaned.trim();
}

/**
 * Truncate a string to max length, preserving null/empty handling.
 */
function truncateField(value, maxLength) {
  if (value == null || value === '') return value;
  const str = String(value);
  if (str.length <= maxLength) return str;
  return str.substring(0, maxLength);
}

function safeGet(fields, index) {
  return index < fields.length ? fields[index] : '';
}

function parseBigDecimal(value) {
  if (!value || !value.trim()) return null;
  const num = parseFloat(value.trim().replace(',', '.'));
  return isNaN(num) ? null : num;
}

/**
 * Split a CSV line by semicolon or tab, handling quoted fields.
 */
function splitCsvLine(line, delimiter) {
  const fields = [];
  let inQuotes = false;
  let current = '';

  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
        current += '"';
        i++; // skip escaped quote
      } else {
        inQuotes = !inQuotes;
      }
    } else if ((c === delimiter) && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * Parse Intercars ProductInformation CSV (semicolon or tab-delimited).
 * Columns: TOW_KOD, IC_INDEX, TEC_DOC, TEC_DOC_PROD, ARTICLE_NUMBER, MANUFACTURER,
 *          SHORT_DESCRIPTION, DESCRIPTION, BARCODES, PACKAGE_WEIGHT, PACKAGE_LENGTH,
 *          PACKAGE_WIDTH, PACKAGE_HEIGHT, CUSTOM_CODE
 */
async function parseIntercarsCsv(filePath) {
  const entries = [];
  const stream = fs.createReadStream(filePath, 'utf-8');
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let isHeader = true;
  let delimiter = ';'; // Default to semicolon (Intercars uses ;)
  let lineNumber = 0;
  let errorCount = 0;

  for await (const line of rl) {
    lineNumber++;
    if (isHeader) {
      isHeader = false;
      // Detect delimiter from header
      if (line.includes(';')) {
        delimiter = ';';
      } else if (line.includes('\t')) {
        delimiter = '\t';
      }
      console.log(`  Intercars header: ${line.substring(0, 200)}...`);
      console.log(`  Detected delimiter: ${delimiter === ';' ? 'SEMICOLON' : 'TAB'}`);
      continue;
    }

    try {
      const fields = splitCsvLine(line, delimiter);
      if (fields.length < 6) continue;

      const towKod = cleanField(fields[0]);
      if (!towKod) continue;

      entries.push({
        supplier_source: 'INTERCARS',
        supplier_code: truncateField(towKod, 100), // varchar(100)
        article_number: truncateField(cleanField(safeGet(fields, 1)), 100), // varchar(100)
        tecdoc_number: truncateField(cleanField(safeGet(fields, 2)), 50), // varchar(50)
        tecdoc_supplier_id: truncateField(cleanField(safeGet(fields, 3)), 50), // varchar(50)
        brand: truncateField(cleanField(safeGet(fields, 5)), 100), // varchar(100)
        name: truncateField(cleanField(safeGet(fields, 6)), 500), // varchar(500)
        description: cleanField(safeGet(fields, 7)), // text - no truncation
        barcode: truncateField(cleanField(safeGet(fields, 8)), 50), // varchar(50)
        buy_price: null,
        sell_price: null,
        custom_code: truncateField(cleanField(safeGet(fields, 13)), 20), // varchar(20)
      });
    } catch (e) {
      errorCount++;
      if (errorCount <= 10) {
        console.warn(`  Warning: line ${lineNumber}: ${e.message}`);
      }
    }
  }

  if (errorCount > 0) console.warn(`  Total Intercars parse errors: ${errorCount}`);
  console.log(`  Parsed ${entries.length} entries from Intercars CSV`);
  return entries;
}

/**
 * Parse Autoplus nomenclature CSV.
 * Expected columns: place_id, catalogue_number, name, brand, tecdoc_number,
 *                   tecdoc_supplier_id, buy_price_with_vat, sell_price_with_vat,
 *                   place, quantity, deposit_price, deposit_autopart_number
 */
async function parseAutoplusCsv(filePath) {
  const entries = [];
  const stream = fs.createReadStream(filePath, 'utf-8');
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let isHeader = true;
  let delimiter = '\t';
  let lineNumber = 0;
  let errorCount = 0;
  let skippedEmpty = 0;
  let skippedInvalid = 0;

  for await (const line of rl) {
    lineNumber++;
    if (isHeader) {
      isHeader = false;
      // Detect delimiter: check for tab, semicolon, or comma
      if (line.includes('\t')) {
        delimiter = '\t';
      } else if (line.includes(';')) {
        delimiter = ';';
      } else {
        delimiter = ',';
      }
      console.log(`  Autoplus header: ${line.substring(0, 200)}...`);
      console.log(`  Detected delimiter: ${delimiter === '\t' ? 'TAB' : delimiter === ';' ? 'SEMICOLON' : 'COMMA'}`);
      console.log(`  Header field count: ${line.split(delimiter).length}`);
      continue;
    }

    if (!line.trim()) {
      skippedEmpty++;
      continue;
    }

    try {
      // Use splitCsvLine for proper quoted field handling, or simple split if no quotes
      const fields = line.includes('"') 
        ? splitCsvLine(line, delimiter)
        : line.split(delimiter);
      
      if (fields.length < 8) {
        skippedInvalid++;
        if (skippedInvalid <= 5) {
          console.warn(`  Warning: line ${lineNumber} has only ${fields.length} fields (expected at least 8), skipping`);
        }
        continue;
      }

      const catalogueNumber = cleanField(fields[1]);
      if (!catalogueNumber || catalogueNumber.trim() === '') {
        skippedEmpty++;
        continue;
      }

      entries.push({
        supplier_source: 'AUTOPLUS',
        supplier_code: truncateField(catalogueNumber, 100), // varchar(100)
        tecdoc_number: truncateField(cleanField(safeGet(fields, 4)), 50), // varchar(50)
        tecdoc_supplier_id: truncateField(cleanField(safeGet(fields, 5)), 50), // varchar(50)
        article_number: null,
        brand: truncateField(cleanField(safeGet(fields, 3)), 100), // varchar(100)
        name: truncateField(cleanField(safeGet(fields, 2)), 500), // varchar(500)
        description: null,
        barcode: null,
        buy_price: parseBigDecimal(safeGet(fields, 6)),
        sell_price: parseBigDecimal(safeGet(fields, 7)),
        custom_code: null,
      });
    } catch (e) {
      errorCount++;
      if (errorCount <= 10) {
        console.warn(`  Warning: line ${lineNumber}: ${e.message}`);
      }
    }
  }

  if (errorCount > 0) console.warn(`  Total Autoplus parse errors: ${errorCount}`);
  if (skippedEmpty > 0) console.warn(`  Skipped ${skippedEmpty} empty lines`);
  if (skippedInvalid > 0) console.warn(`  Skipped ${skippedInvalid} lines with insufficient fields`);
  console.log(`  Parsed ${entries.length} entries from Autoplus CSV`);
  
  if (entries.length === 0) {
    console.error(`\n  ⚠️  WARNING: No Autoplus entries were parsed!`);
    console.error(`     Please check:`);
    console.error(`     1. CSV file format matches expected columns`);
    console.error(`     2. Delimiter detection (current: ${delimiter === '\t' ? 'TAB' : delimiter === ';' ? 'SEMICOLON' : 'COMMA'})`);
    console.error(`     3. File encoding (should be UTF-8)\n`);
  }
  
  return entries;
}

/**
 * Parse Intercars StockPrice CSV (semicolon or tab-delimited).
 * Columns: TOW_KOD, WAREHOUSE, AVAILABILITY, WHOLESALE_PRICE, CORE_PRICE, SUM_PRICE, RETAIL_PRICE
 *
 * Multiple rows may exist per TOW_KOD (one per warehouse).
 * Returns a Map<TOW_KOD, { buy_price, sell_price }> keeping only the first occurrence.
 */
async function parseIntercarsStockPriceCsv(filePath) {
  const priceMap = new Map();
  const stream = fs.createReadStream(filePath, 'utf-8');
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let isHeader = true;
  let delimiter = ';';
  let lineNumber = 0;
  let errorCount = 0;
  let duplicatesSkipped = 0;

  for await (const line of rl) {
    lineNumber++;
    if (isHeader) {
      isHeader = false;
      if (line.includes(';')) {
        delimiter = ';';
      } else if (line.includes('\t')) {
        delimiter = '\t';
      }
      console.log(`  StockPrice header: ${line.substring(0, 200)}...`);
      console.log(`  Detected delimiter: ${delimiter === ';' ? 'SEMICOLON' : 'TAB'}`);
      continue;
    }

    try {
      const fields = splitCsvLine(line, delimiter);
      if (fields.length < 7) continue;

      const towKod = cleanField(fields[0]);
      if (!towKod) continue;

      if (priceMap.has(towKod)) {
        duplicatesSkipped++;
        continue;
      }

      const wholesalePrice = parseBigDecimal(safeGet(fields, 3));
      const retailPrice = parseBigDecimal(safeGet(fields, 6));

      if (wholesalePrice == null && retailPrice == null) continue;

      priceMap.set(towKod, {
        buy_price: wholesalePrice,
        sell_price: retailPrice,
      });
    } catch (e) {
      errorCount++;
      if (errorCount <= 10) {
        console.warn(`  Warning: line ${lineNumber}: ${e.message}`);
      }
    }
  }

  if (errorCount > 0) console.warn(`  Total StockPrice parse errors: ${errorCount}`);
  if (duplicatesSkipped > 0) console.log(`  Skipped ${duplicatesSkipped} duplicate TOW_KOD rows (kept first occurrence per warehouse)`);
  console.log(`  Parsed ${priceMap.size} unique product prices from StockPrice CSV`);
  return priceMap;
}

// ── Database Operations ──────────────────────────────────────────────────────

function emptyToNull(value) {
  return value && value.trim() ? value : null;
}

/**
 * Collect duplicate entries (same supplier_source + supplier_code appearing more than once)
 * and write them to a CSV for review.
 */
function writeDuplicatesCsv(entries, supplierSource) {
  const seen = new Map();
  const duplicates = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const key = `${e.supplier_source}||${e.supplier_code}`;
    if (seen.has(key)) {
      if (seen.get(key).count === 1) {
        duplicates.push({ ...seen.get(key).first, occurrence: 1 });
      }
      seen.get(key).count++;
      duplicates.push({ ...e, occurrence: seen.get(key).count });
    } else {
      seen.set(key, { first: e, count: 1 });
    }
  }

  if (duplicates.length === 0) {
    console.log(`  No duplicates found for ${supplierSource}`);
    return;
  }

  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  const filePath = path.join(OUTPUT_DIR, `duplicates-${supplierSource.toLowerCase()}.csv`);
  const header = 'occurrence,supplier_source,supplier_code,article_number,tecdoc_number,tecdoc_supplier_id,brand,name,buy_price,sell_price,barcode,custom_code';
  const lines = duplicates.map((d) =>
    [
      d.occurrence,
      d.supplier_source,
      d.supplier_code,
      d.article_number || '',
      d.tecdoc_number || '',
      d.tecdoc_supplier_id || '',
      d.brand || '',
      d.name || '',
      d.buy_price ?? '',
      d.sell_price ?? '',
      d.barcode || '',
      d.custom_code || '',
    ]
      .map(escapeCsvField)
      .join(',')
  );
  fs.writeFileSync(filePath, [header, ...lines].join('\n'), 'utf-8');

  const distinctDupKeys = new Set(duplicates.map(d => `${d.supplier_source}||${d.supplier_code}`));
  console.log(`  Wrote ${duplicates.length} duplicate rows (${distinctDupKeys.size} products) to ${filePath}`);
}

/**
 * Batch upsert supplier entries into supplier_product_catalog.
 * Deduplicates entries within each batch (keeps last occurrence).
 * Commits after each batch to reduce transaction size and WAL pressure.
 */
async function upsertCatalog(client, entries) {
  if (entries.length === 0) return 0;

  // Write duplicates report before deduplicating
  const supplierSource = entries[0]?.supplier_source || 'UNKNOWN';
  writeDuplicatesCsv(entries, supplierSource);

  // Deduplicate entire dataset first (keep last occurrence)
  const deduplicated = new Map();
  for (const e of entries) {
    const key = `${e.supplier_source}||${e.supplier_code}`;
    deduplicated.set(key, e);
  }
  const uniqueEntries = Array.from(deduplicated.values());
  console.log(`  Deduplicated: ${entries.length} -> ${uniqueEntries.length} unique entries`);

  let totalUpserted = 0;
  let lastSuccessfulBatch = 0;

  for (let i = 0; i < uniqueEntries.length; i += BATCH_SIZE) {
    const batch = uniqueEntries.slice(i, i + BATCH_SIZE);

    // Commit after each batch to reduce transaction size and WAL pressure
    try {
      await client.query('BEGIN');

      // Build a multi-row INSERT with ON CONFLICT
      const values = [];
      const params = [];
      let paramIdx = 1;

      for (const e of batch) {
        // Ensure all fields are properly truncated and sanitized
        const supplierCode = truncateField(e.supplier_code || '', 100);
        const articleNumber = truncateField(e.article_number || '', 100);
        const brand = truncateField(e.brand || '', 100);
        const tecdocNumber = truncateField(e.tecdoc_number || '', 50);
        const tecdocSupplierId = truncateField(e.tecdoc_supplier_id || '', 50);
        const name = truncateField(e.name || '', 500);
        const barcode = truncateField(e.barcode || '', 50);
        const customCode = truncateField(e.custom_code || '', 20);
        const description = e.description || null; // TEXT field, no truncation needed

        values.push(`($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, NOW())`);
        params.push(
          e.supplier_source,
          supplierCode,
          emptyToNull(tecdocNumber),
          emptyToNull(tecdocSupplierId),
          emptyToNull(articleNumber),
          emptyToNull(brand),
          emptyToNull(name),
          description, // TEXT field, can be long
          emptyToNull(barcode),
          e.buy_price,
          e.sell_price,
          emptyToNull(customCode),
        );
      }

      const sql = `
        INSERT INTO supplier_product_catalog 
          (supplier_source, supplier_code, tecdoc_number, tecdoc_supplier_id, article_number,
           brand, name, description, barcode, buy_price, sell_price, custom_code, last_synced_at)
        VALUES ${values.join(',\n')}
        ON CONFLICT (supplier_source, supplier_code) DO UPDATE SET
          tecdoc_number = EXCLUDED.tecdoc_number,
          tecdoc_supplier_id = EXCLUDED.tecdoc_supplier_id,
          article_number = EXCLUDED.article_number,
          brand = EXCLUDED.brand,
          name = EXCLUDED.name,
          description = EXCLUDED.description,
          barcode = EXCLUDED.barcode,
          buy_price = EXCLUDED.buy_price,
          sell_price = EXCLUDED.sell_price,
          custom_code = EXCLUDED.custom_code,
          last_synced_at = EXCLUDED.last_synced_at
      `;

      await client.query(sql, params);
      await client.query('COMMIT');
      
      totalUpserted += batch.length;
      lastSuccessfulBatch = i + batch.length;

      if (i % 50000 === 0 && i > 0) {
        console.log(`    Upserted ${totalUpserted}/${uniqueEntries.length}...`);
      }
    } catch (err) {
      await client.query('ROLLBACK');
      
      // Handle I/O errors and database corruption
      if (err.code === '58030' || err.code === '57P01' || err.code === '57P02' || err.code === '57P03') {
        console.error(`\n❌ Database I/O error at batch ${i}-${i + batch.length}:`);
        console.error(`   ${err.message}`);
        console.error(`\n   Last successful batch: ${lastSuccessfulBatch}/${uniqueEntries.length}`);
        console.error(`   Progress saved: ${totalUpserted} entries loaded`);
        console.error(`\n   Possible causes:`);
        console.error(`   - Disk space full (check: df -h)`);
        console.error(`   - Disk/filesystem corruption`);
        console.error(`   - PostgreSQL crash`);
        console.error(`\n   Actions:`);
        console.error(`   1. Check disk space: df -h`);
        console.error(`   2. Check PostgreSQL logs`);
        console.error(`   3. Restart PostgreSQL if needed`);
        console.error(`   4. Run script again - it will skip already-loaded entries\n`);
        throw err;
      }
      
      // If we still get a duplicate error, fall back to individual inserts for this batch
      if (err.code === '21000') {
        console.warn(`    Batch ${i}-${i + batch.length} has duplicates, using individual inserts...`);
        await client.query('BEGIN');
        let batchUpserted = 0;
        for (const e of batch) {
          try {
            await client.query(
              `INSERT INTO supplier_product_catalog 
                (supplier_source, supplier_code, tecdoc_number, tecdoc_supplier_id, article_number,
                 brand, name, description, barcode, buy_price, sell_price, custom_code, last_synced_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
               ON CONFLICT (supplier_source, supplier_code) DO UPDATE SET
                 tecdoc_number = EXCLUDED.tecdoc_number,
                 tecdoc_supplier_id = EXCLUDED.tecdoc_supplier_id,
                 article_number = EXCLUDED.article_number,
                 brand = EXCLUDED.brand,
                 name = EXCLUDED.name,
                 description = EXCLUDED.description,
                 barcode = EXCLUDED.barcode,
                 buy_price = EXCLUDED.buy_price,
                 sell_price = EXCLUDED.sell_price,
                 custom_code = EXCLUDED.custom_code,
                 last_synced_at = EXCLUDED.last_synced_at`,
              [
                e.supplier_source,
                truncateField(e.supplier_code || '', 100),
                emptyToNull(truncateField(e.tecdoc_number || '', 50)),
                emptyToNull(truncateField(e.tecdoc_supplier_id || '', 50)),
                emptyToNull(truncateField(e.article_number || '', 100)),
                emptyToNull(truncateField(e.brand || '', 100)),
                emptyToNull(truncateField(e.name || '', 500)),
                e.description || null,
                emptyToNull(truncateField(e.barcode || '', 50)),
                e.buy_price,
                e.sell_price,
                emptyToNull(truncateField(e.custom_code || '', 20)),
              ]
            );
            batchUpserted++;
          } catch (innerErr) {
            // Skip duplicates/errors, continue
          }
        }
        await client.query('COMMIT');
        totalUpserted += batchUpserted;
        lastSuccessfulBatch = i + batch.length;
      } else {
        throw err; // Re-throw other errors
      }
    }
  }

  return totalUpserted;
}

/**
 * Stream StockPrice CSV and batch UPDATE prices in supplier_product_catalog.
 * Never loads more than BATCH_SIZE rows into memory at once — safe for 2M+ row files.
 *
 * Skips duplicate TOW_KOD rows (keeps first occurrence, matching script logic).
 */
async function streamAndUpdateStockPrices(client, filePath) {
  console.log(`\n── Streaming StockPrice CSV: ${filePath}`);

  const stream = fs.createReadStream(filePath, 'utf-8');
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let isHeader = true;
  let delimiter = ';';
  let lineNumber = 0;
  let errorCount = 0;
  let duplicatesSkipped = 0;
  let totalUpdated = 0;
  let batchNumber = 0;

  const seenTowKods = new Set();
  let batch = [];

  const flushBatch = async () => {
    if (batch.length === 0) return;
    batchNumber++;

    const values = [];
    const params = [];
    let paramIdx = 1;

    for (const row of batch) {
      values.push(`($${paramIdx++}::varchar, $${paramIdx++}::decimal(10,2), $${paramIdx++}::decimal(10,2))`);
      params.push(row.towKod, row.buyPrice, row.sellPrice);
    }

    try {
      await client.query('BEGIN');
      const result = await client.query(`
        UPDATE supplier_product_catalog spc
        SET
          buy_price      = data.buy_price,
          sell_price     = data.sell_price,
          last_synced_at = NOW()
        FROM (VALUES ${values.join(',')}) AS data(supplier_code, buy_price, sell_price)
        WHERE spc.supplier_source = 'INTERCARS'
          AND spc.supplier_code   = data.supplier_code
          AND (data.buy_price IS NOT NULL OR data.sell_price IS NOT NULL)
      `, params);
      await client.query('COMMIT');
      totalUpdated += result.rowCount;
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`  Batch ${batchNumber} failed: ${err.message}`);
    }

    batch = [];

    if (totalUpdated % 100_000 === 0 && totalUpdated > 0) {
      console.log(`  Updated ${totalUpdated.toLocaleString()} rows so far...`);
    }
  };

  for await (const line of rl) {
    lineNumber++;
    if (isHeader) {
      isHeader = false;
      delimiter = line.includes(';') ? ';' : '\t';
      console.log(`  StockPrice header: ${line.substring(0, 200)}...`);
      console.log(`  Detected delimiter: ${delimiter === ';' ? 'SEMICOLON' : 'TAB'}`);
      continue;
    }

    try {
      const fields = splitCsvLine(line, delimiter);
      if (fields.length < 7) continue;

      const towKod = cleanField(fields[0]);
      if (!towKod) continue;

      if (seenTowKods.has(towKod)) {
        duplicatesSkipped++;
        continue;
      }
      seenTowKods.add(towKod);

      const buyPrice  = parseBigDecimal(fields[3]);
      const sellPrice = parseBigDecimal(fields[6]);

      if (buyPrice == null && sellPrice == null) continue;

      batch.push({ towKod, buyPrice, sellPrice });

      if (batch.length >= BATCH_SIZE) {
        await flushBatch();
      }
    } catch (e) {
      errorCount++;
      if (errorCount <= 10) console.warn(`  Warning: line ${lineNumber}: ${e.message}`);
    }
  }

  await flushBatch(); // flush remaining rows

  if (errorCount > 0)      console.warn(`  Total parse errors: ${errorCount}`);
  if (duplicatesSkipped > 0) console.log(`  Skipped ${duplicatesSkipped.toLocaleString()} duplicate TOW_KOD rows`);

  console.log(`\n══════════════════════════════════════════════`);
  console.log(`  STOCK PRICE UPDATE COMPLETE`);
  console.log(`══════════════════════════════════════════════`);
  console.log(`  Lines processed:  ${(lineNumber - 1).toLocaleString()}`);
  console.log(`  Unique TOW_KODs:  ${seenTowKods.size.toLocaleString()}`);
  console.log(`  DB rows updated:  ${totalUpdated.toLocaleString()}`);
  console.log(`══════════════════════════════════════════════\n`);
}

/**
 * Check how many entries are already loaded for a supplier.
 */
async function getExistingCount(client, supplierSource) {
  const result = await client.query(
    'SELECT COUNT(*) as count FROM supplier_product_catalog WHERE supplier_source = $1',
    [supplierSource]
  );
  return parseInt(result.rows[0].count, 10);
}

/**
 * Load all autoparts that need enrichment (tecdoc_number IS NULL).
 */
async function loadUnenrichedAutoparts(client) {
  const result = await client.query(`
    SELECT id, catalog_number, catalog_id
    FROM autoparts
    WHERE tecdoc_number IS NULL OR tecdoc_number = ''
  `);
  return result.rows;
}

/**
 * Load brand names from the catalogs table (catalog_id -> name).
 */
async function loadCatalogBrands(client) {
  const result = await client.query('SELECT id, name FROM catalogs');
  const map = new Map();
  for (const row of result.rows) {
    map.set(row.id, row.name);
  }
  return map;
}

/**
 * Build an index: normalized tecdoc_number -> list of catalog entries.
 */
async function buildCatalogIndex(client) {
  const result = await client.query(`
    SELECT id, supplier_source, supplier_code, tecdoc_number, tecdoc_supplier_id, brand
    FROM supplier_product_catalog
    WHERE tecdoc_number IS NOT NULL AND tecdoc_number != ''
  `);

  const index = new Map();
  for (const row of result.rows) {
    const key = row.tecdoc_number.trim().toUpperCase();
    if (!index.has(key)) {
      index.set(key, []);
    }
    index.get(key).push(row);
  }

  console.log(`  Built catalog index: ${index.size} distinct TecDoc numbers from ${result.rows.length} entries`);
  return index;
}

// ── Matching Engine ──────────────────────────────────────────────────────────

/**
 * Run enrichment analysis.
 * @returns {{ matched: Array, ambiguous: Array, unmatched: Array }}
 */
async function runAnalysis(client) {
  console.log('\n── Building catalog index...');
  const catalogIndex = await buildCatalogIndex(client);

  console.log('── Loading unenriched autoparts...');
  const autoparts = await loadUnenrichedAutoparts(client);
  console.log(`  Found ${autoparts.length} autoparts without TecDoc IDs`);

  console.log('── Loading brand names...');
  const catalogBrands = await loadCatalogBrands(client);

  console.log('── Running matching analysis...\n');

  const matched = [];
  const unmatched = [];

  for (const autopart of autoparts) {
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

    const variants = generateNormalizedVariants(catalogNumber, brandName);
    let found = false;

    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i];
      const candidates = catalogIndex.get(variant) || [];

      if (candidates.length === 0) continue;

      // Deduplicate by (tecdoc_number, tecdoc_supplier_id) pair
      const pairMap = new Map();
      for (const c of candidates) {
        const key = `${c.tecdoc_number.trim()}||${(c.tecdoc_supplier_id || '').trim()}`;
        if (!pairMap.has(key)) {
          pairMap.set(key, {
            tecdoc_number: c.tecdoc_number.trim(),
            tecdoc_supplier_id: (c.tecdoc_supplier_id || '').trim(),
            brand: c.brand,
          });
        }
      }

      const distinctPairs = [...pairMap.values()];

      if (distinctPairs.length === 1) {
        const pair = distinctPairs[0];
        matched.push({
          autopart_id: autopart.id,
          catalog_number: catalogNumber,
          autopart_brand: brandName || '',
          tecdoc_number: pair.tecdoc_number,
          tecdoc_supplier_id: pair.tecdoc_supplier_id,
          matched_brand: pair.brand || '',
          strategy: `variant_${i}:${describeVariant(i)}`,
        });
        found = true;
        break;
      }

      // Multiple distinct TecDoc pairs -- try to disambiguate by brand
      if (brandName) {
        const normalizedBrand = brandName.trim().toUpperCase();
        const brandFiltered = distinctPairs.filter(
          (p) => p.brand && p.brand.trim().toUpperCase().includes(normalizedBrand)
        );

        if (brandFiltered.length === 1) {
          const pair = brandFiltered[0];
          matched.push({
            autopart_id: autopart.id,
            catalog_number: catalogNumber,
            autopart_brand: brandName || '',
            tecdoc_number: pair.tecdoc_number,
            tecdoc_supplier_id: pair.tecdoc_supplier_id,
            matched_brand: pair.brand || '',
            strategy: `variant_${i}:${describeVariant(i)}+brand_filter`,
          });
          found = true;
          break;
        }
      }

      // Multiple candidates - treat as unmatched (manual review of 22k+ not feasible)
      unmatched.push({
        autopart_id: autopart.id,
        catalog_number: catalogNumber,
        brand: brandName || '',
        reason: 'ambiguous_multiple_candidates',
      });
      found = true;
      break;
    }

    if (!found) {
      unmatched.push({
        autopart_id: autopart.id,
        catalog_number: catalogNumber,
        brand: brandName || '',
        reason: 'no_match_found',
      });
    }
  }

  return { matched, unmatched, total: autoparts.length };
}

// ── Report Output ────────────────────────────────────────────────────────────

function escapeCsvField(value) {
  if (!value) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function writeMatchedCsv(matched, filePath) {
  const header = 'autopart_id,catalog_number,autopart_brand,tecdoc_number,tecdoc_supplier_id,matched_brand,strategy';
  const lines = matched.map((m) =>
    [m.autopart_id, m.catalog_number, m.autopart_brand, m.tecdoc_number, m.tecdoc_supplier_id, m.matched_brand, m.strategy]
      .map(escapeCsvField)
      .join(',')
  );
  fs.writeFileSync(filePath, [header, ...lines].join('\n'), 'utf-8');
}

function writeUnmatchedCsv(unmatched, filePath) {
  const header = 'autopart_id,catalog_number,brand,reason';
  const lines = unmatched.map((u) =>
    [u.autopart_id, u.catalog_number, u.brand || '', u.reason || 'no_match_found']
      .map(escapeCsvField)
      .join(',')
  );
  fs.writeFileSync(filePath, [header, ...lines].join('\n'), 'utf-8');
}

// ── Apply Logic ──────────────────────────────────────────────────────────────

/**
 * Apply matched results to the autoparts table.
 * Reads from matched.csv or a custom file.
 */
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
    // Simple CSV parse (handles quoted fields)
    const fields = parseCsvLine(line);
    if (fields.length < 5) continue;

    matches.push({
      autopart_id: parseInt(fields[0], 10),
      tecdoc_number: fields[3],
      tecdoc_supplier_id: fields[4],
      matched_brand: fields[5] || '',
    });
  }

  console.log(`  Loaded ${matches.length} matches from ${filePath}`);

  let totalUpdated = 0;

  for (let i = 0; i < matches.length; i += BATCH_SIZE) {
    const batch = matches.slice(i, i + BATCH_SIZE);

    // Build a single UPDATE using CASE expressions for efficiency
    const values = [];
    const ids = [];
    let paramIdx = 1;

    for (const m of batch) {
      values.push(m.tecdoc_number, m.tecdoc_supplier_id, m.matched_brand, m.autopart_id);
      ids.push(m.autopart_id);
    }

    // Use individual updates in a transaction for safety
    for (const m of batch) {
      const result = await client.query(
        `UPDATE autoparts 
         SET tecdoc_number = $1, tecdoc_supplier_id = $2, brand = $3
         WHERE id = $4 AND (tecdoc_number IS NULL OR tecdoc_number = '')`,
        [m.tecdoc_number, m.tecdoc_supplier_id, m.matched_brand, m.autopart_id]
      );
      totalUpdated += result.rowCount;
    }

    if (i % 10000 === 0 && i > 0) {
      console.log(`    Applied ${totalUpdated} updates so far...`);
    }
  }

  return totalUpdated;
}

/**
 * Parse a single CSV line, handling quoted fields with commas inside.
 */
function parseCsvLine(line) {
  const fields = [];
  let inQuotes = false;
  let current = '';

  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
        current += '"';
        i++; // skip escaped quote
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
  return fields;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function printHelp() {
  console.log(`
Autoparts Enrichment Tool
=========================

Enriches existing autoparts with TecDoc IDs by matching against supplier nomenclature.

Usage:
  node enrich.js [options]

Options:
  --intercars <path>          Path to Intercars ProductInformation CSV
  --intercars-prices <path>   Path to Intercars StockPrice CSV (adds wholesale/retail prices)
  --autoplus <path>           Path to Autoplus nomenclature CSV
  --analyze-only              Skip CSV loading, run analysis on existing catalog data
  --apply                     Apply matched.csv results to autoparts table
  --apply-file <path>         Apply a specific CSV file (for resolved ambiguous matches)
  --help                      Show this help

Workflow:
  1. Load CSVs + analyze:
     node enrich.js --intercars IC.csv --intercars-prices StockPrice.csv --autoplus AP.csv

  2. Review reports in output/ directory:
     - matched.csv      Confident matches (apply directly)
     - unmatched.csv    No match or ambiguous

  3. Apply matches:
     node enrich.js --apply

  4. (Optional) Apply from custom CSV:
     node enrich.js --apply-file output/manual-resolved.csv

Environment:
  Copy .env.example to .env and set your database credentials.
`);
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.length === 0) {
    printHelp();
    process.exit(0);
  }

  const intercarsIdx = args.indexOf('--intercars');
  const intercarsPricesIdx = args.indexOf('--intercars-prices');
  const autoplusIdx = args.indexOf('--autoplus');
  const analyzeOnly = args.includes('--analyze-only');
  const applyMode = args.includes('--apply');
  const applyFileIdx = args.indexOf('--apply-file');

  const intercarsFile = intercarsIdx >= 0 ? args[intercarsIdx + 1] : null;
  const intercarsPricesFile = intercarsPricesIdx >= 0 ? args[intercarsPricesIdx + 1] : null;
  const autoplusFile = autoplusIdx >= 0 ? args[autoplusIdx + 1] : null;
  const applyFile = applyFileIdx >= 0 ? args[applyFileIdx + 1] : null;

  // ── Apply mode ──
  if (applyMode || applyFile) {
    const filePath = applyFile || path.join(OUTPUT_DIR, 'matched.csv');
    console.log(`\n── Applying matches from: ${filePath}`);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await applyMatchesFromFile(client, filePath);
      await client.query('COMMIT');
      console.log(`\n  Done! Updated ${updated} autoparts with TecDoc IDs.`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Error applying matches:', err.message);
      process.exit(1);
    } finally {
      client.release();
    }

    await pool.end();
    return;
  }

  // ── Prices-only mode ──
  if (intercarsPricesFile && !intercarsFile) {
    if (!intercarsPricesFile.toLowerCase().endsWith('.csv')) {
      console.error(`Error: Intercars StockPrice file must be a CSV file. Found: ${intercarsPricesFile}`);
      process.exit(1);
    }
    const client = await pool.connect();
    try {
      await streamAndUpdateStockPrices(client, intercarsPricesFile);
    } finally {
      client.release();
    }
    await pool.end();
    return;
  }

  // ── Load + Analyze mode ──
  if (!intercarsFile && !autoplusFile && !analyzeOnly) {
    console.error('Error: Provide at least one CSV file (--intercars, --autoplus) or use --analyze-only');
    process.exit(1);
  }

  // Check file extensions
  if (intercarsFile && !intercarsFile.toLowerCase().endsWith('.csv')) {
    console.error(`Error: Intercars file must be a CSV file. Found: ${intercarsFile}`);
    console.error('   Please convert Excel files (.xlsx) to CSV format first.');
    process.exit(1);
  }
  if (intercarsPricesFile && !intercarsPricesFile.toLowerCase().endsWith('.csv')) {
    console.error(`Error: Intercars StockPrice file must be a CSV file. Found: ${intercarsPricesFile}`);
    console.error('   Please convert Excel files (.xlsx) to CSV format first.');
    process.exit(1);
  }
  if (autoplusFile && !autoplusFile.toLowerCase().endsWith('.csv')) {
    console.error(`Error: Autoplus file must be a CSV file. Found: ${autoplusFile}`);
    console.error('   Please convert Excel files (.xlsx) to CSV format first.');
    process.exit(1);
  }

  const client = await pool.connect();
  const startTime = Date.now();

  try {
    // Check if the supplier_product_catalog table exists
    const tableCheck = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' 
        AND table_name = 'supplier_product_catalog'
      )
    `);
    
    if (!tableCheck.rows[0].exists) {
      console.error('\n❌ Error: Table "supplier_product_catalog" does not exist.');
      console.error('\n   Please run the Liquibase migrations first:');
      console.error('   cd autoparts.backoffice');
      console.error('   ./gradlew liquibaseUpdate');
      console.error('\n   Or start your Spring Boot app once to apply migrations.\n');
      process.exit(1);
    }

    // Check existing data (resume capability)
    if (!analyzeOnly) {
      const existingIntercars = intercarsFile ? await getExistingCount(client, 'INTERCARS') : 0;
      const existingAutoplus = autoplusFile ? await getExistingCount(client, 'AUTOPLUS') : 0;
      
      if (existingIntercars > 0 || existingAutoplus > 0) {
        console.log('\n── Existing data in supplier_product_catalog:');
        if (existingIntercars > 0) {
          console.log(`   INTERCARS: ${existingIntercars.toLocaleString()} entries`);
        }
        if (existingAutoplus > 0) {
          console.log(`   AUTOPLUS: ${existingAutoplus.toLocaleString()} entries`);
        }
        console.log('   (Script will upsert/update existing entries)\n');
      }
    }

    // Step 1: Load CSVs into supplier_product_catalog
    if (!analyzeOnly) {
      if (intercarsFile) {
        console.log(`\n── Parsing Intercars CSV: ${intercarsFile}`);
        const entries = await parseIntercarsCsv(intercarsFile);

        if (intercarsPricesFile) {
          console.log(`\n── Parsing Intercars StockPrice CSV: ${intercarsPricesFile}`);
          const priceMap = await parseIntercarsStockPriceCsv(intercarsPricesFile);

          let pricesApplied = 0;
          for (const entry of entries) {
            const prices = priceMap.get(entry.supplier_code);
            if (prices) {
              entry.buy_price = prices.buy_price;
              entry.sell_price = prices.sell_price;
              pricesApplied++;
            }
          }
          console.log(`  Merged prices for ${pricesApplied}/${entries.length} Intercars entries`);
          const noPrice = entries.length - pricesApplied;
          if (noPrice > 0) {
            console.log(`  ${noPrice} entries have no matching price (TOW_KOD not found in StockPrice file)`);
          }
        }

        console.log(`── Loading ${entries.length} Intercars entries into supplier_product_catalog...`);
        const upserted = await upsertCatalog(client, entries);
        console.log(`  Upserted ${upserted} Intercars entries`);
      }

      if (autoplusFile) {
        console.log(`\n── Parsing Autoplus CSV: ${autoplusFile}`);
        try {
          const entries = await parseAutoplusCsv(autoplusFile);
          if (entries.length === 0) {
            console.error(`  ❌ No entries parsed from Autoplus CSV. Check file format.`);
          } else {
            console.log(`── Loading ${entries.length} Autoplus entries into supplier_product_catalog...`);
            const upserted = await upsertCatalog(client, entries);
            console.log(`  ✅ Upserted ${upserted} Autoplus entries`);
          }
        } catch (err) {
          console.error(`  ❌ Error loading Autoplus CSV: ${err.message}`);
          console.error(`     Stack: ${err.stack}`);
          throw err;
        }
      }
    }

    // Step 2: Run analysis
    console.log('\n══════════════════════════════════════════════');
    console.log('  ENRICHMENT ANALYSIS');
    console.log('══════════════════════════════════════════════');

    const { matched, unmatched, total } = await runAnalysis(client);

    const elapsed = Date.now() - startTime;
    const matchRate = total > 0 ? ((matched.length / total) * 100).toFixed(1) : '0.0';

    console.log('\n══════════════════════════════════════════════');
    console.log('  RESULTS');
    console.log('══════════════════════════════════════════════');
    console.log(`  Total autoparts without TecDoc:  ${total}`);
    console.log(`  Matched:                         ${matched.length}`);
    console.log(`  Unmatched:                       ${unmatched.length}`);
    console.log(`  Match rate:                      ${matchRate}%`);
    console.log(`  Elapsed:                         ${(elapsed / 1000).toFixed(1)}s`);
    console.log('══════════════════════════════════════════════\n');

    // Step 3: Write reports
    if (!fs.existsSync(OUTPUT_DIR)) {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    }

    const matchedPath = path.join(OUTPUT_DIR, 'matched.csv');
    const unmatchedPath = path.join(OUTPUT_DIR, 'unmatched.csv');

    writeMatchedCsv(matched, matchedPath);
    writeUnmatchedCsv(unmatched, unmatchedPath);

    console.log(`  Reports written to:`);
    console.log(`    ${matchedPath}`);
    console.log(`    ${unmatchedPath}`);
    console.log(`\n  Next steps:`);
    console.log(`    1. Review matched.csv -- these will be applied directly`);
    console.log(`    2. Run: node enrich.js --apply`);
    console.log(`    3. (Optional) Run: node enrich.js --apply-file output/manual-resolved.csv\n`);

  } finally {
    client.release();
  }

  await pool.end();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
