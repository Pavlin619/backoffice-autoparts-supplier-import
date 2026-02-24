# Autoparts Enrichment Tools

Conservative matching approach for enriching autoparts with TecDoc IDs from supplier catalogs.

**✅ Production-ready** - Safe for production databases with high precision matching.

## Philosophy

- **Precision over Recall** - Better to miss matches than create incorrect ones
- **Supplier codes first** - Most reliable matching source
- **No fuzzy matching** - Avoids false positives
- **Ambiguous → Unmatched** - Multiple candidates treated as unmatched (manual review not feasible; delivery may create duplicates)

## Scripts

### 1. `enrich.js` - Full Pipeline (CSV Loading + Matching)
Loads supplier CSVs and runs initial matching analysis.

**Usage:**
```bash
# Load CSVs and analyze (with Intercars prices from StockPrice file)
node enrich.js --intercars ProductInformation.csv --intercars-prices StockPrice.csv --autoplus AutoPlusBG.csv

# Load CSVs without Intercars prices
node enrich.js --intercars ProductInformation.csv --autoplus AutoPlusBG.csv

# Run analysis only (if CSVs already loaded)
node enrich.js --analyze-only

# Apply matches
node enrich.js --apply
```

**Intercars StockPrice CSV:**

The `--intercars-prices` option reads a separate Intercars stock/price file that provides wholesale and retail prices. The file contains one row per product per warehouse. When multiple warehouse rows exist for the same `TOW_KOD`, only the first occurrence is used.

| Field | Type | Used |
|-------|------|------|
| TOW_KOD | TEXT | Key to match against ProductInformation entries |
| WAREHOUSE | TEXT | Ignored (first warehouse row wins) |
| AVAILABILITY | NUMBER | Ignored |
| WHOLESALE_PRICE | NUMBER | Mapped to `buy_price` |
| CORE_PRICE | NUMBER | Ignored (regeneration price) |
| SUM_PRICE | NUMBER | Ignored |
| RETAIL_PRICE | NUMBER | Mapped to `sell_price` |

### 2. `match.js` - Matching Only (Recommended for Iteration)
Focuses on improving match rates. Use this when supplier data is already loaded.

**Usage:**
```bash
# Run matching analysis
node match.js

# Show database statistics
node match.js --stats

# Apply matched results
node match.js --apply

# Debug a specific autopart
node match.js --debug <autopart_id>
```

## Improving Match Rates

The `match.js` script uses enhanced matching strategies:

### Matching Strategy (Priority Order)

**Priority 1: Exact Supplier Code Match** (Highest Confidence)
- Direct lookup in `supplier_product_catalog.supplier_code`
- Most reliable - suppliers use same catalog numbers as manufacturers

**Priority 2: Normalized Supplier Code** (High Confidence)
- Strip WIX suffix: "WL 7501 WIX" → "WL 7501"
- Strip brand suffix: "WL 7501 FEBI" → "WL 7501"
- Strip trailing 'A': "WL 7501A" → "WL 7501"
- Remove spaces: "WL 7501" → "WL7501"

**Priority 3: TecDoc Number Match** (Medium Confidence)
- Same normalizations applied to `tecdoc_number`
- Fallback if no supplier_code match

**Priority 4: Brand Prefix Stripping** (Medium-Low Confidence)
- Only if brand in `BRAND_PREFIXES`: "FE051230" → "051230" (FEBI)

**REMOVED Strategies** (Caused False Positives)
- ❌ Fuzzy matching (Levenshtein distance)
- ❌ Extract numbers only
- ❌ Partial prefix/suffix matching
- ❌ Over-aggressive normalizations

### Customizing Matching

Edit `match.js` to adjust:

1. **Similarity Threshold** (line ~280):
   ```javascript
   .filter(c => c.similarity >= 0.7) // Change 0.7 to 0.6 for more matches
   ```

2. **Add More Brand Prefixes** (edit `normalizer.js`):
   ```javascript
   const BRAND_PREFIXES = {
     'FEBI': 'FE',
     'YOUR_BRAND': 'YB', // Add here
   };
   ```

3. **Add More Normalization Strategies** (in `generateExtendedVariants`):
   ```javascript
   // Example: Remove specific patterns
   const withoutPattern = base.replace(/PATTERN/g, '');
   ```

## Workflow

1. **Initial Load** (one-time):
   ```bash
   node enrich.js --intercars IC.csv --intercars-prices StockPrice.csv --autoplus AP.csv
   ```

2. **Iterate on Matching** (repeat as needed):
   ```bash
   # Run analysis
   node match.js
   
   # Review output/matched.csv, output/unmatched.csv
   
   # Debug specific unmatched parts
   node match.js --debug <id>
   
   # Adjust matching algorithm in match.js
   
   # Re-run analysis
   node match.js
   ```

3. **Apply Matches**:
   ```bash
   node match.js --apply
   ```

4. **Check Progress**:
   ```bash
   node match.js --stats
   ```

## Output Files

All reports are written to `output/` directory:

- **matched.csv** - Confident 1:1 matches (apply directly)
- **unmatched.csv** - No match or ambiguous (multiple candidates); includes reason
- **unmatched.csv** - No match found (may need algorithm improvements)

## Tips for Better Matching

1. **Check unmatched.csv** - Look for patterns:
   - Common prefixes/suffixes to strip
   - Brand name variations
   - Catalog number formats

2. **Use debug mode** - For specific unmatched parts:
   ```bash
   node match.js --debug 12345
   ```
   This shows all variants generated and potential matches found.

3. **Ambiguous parts** - Multiple candidates are treated as unmatched (no manual review)
   - Often multiple suppliers have the same TecDoc number
   - Brand filtering helps but may need manual review

4. **Iterate incrementally**:
   - Start with high-confidence matches (`confidence: high`)
   - Apply those first
   - Then work on improving fuzzy matching for remaining parts

## Performance

The match script uses batched SQL queries. For ~118k autoparts against 6M+ catalog entries:

- **Without indexes:** ~10 minutes (full table scans)
- **With indexes:** ~1-2 minutes (index lookups)

Create the indexes if not already applied via Spring Boot migrations:

```bash
psql -h localhost -U postgres_admin -d autoparts -f add-matching-indexes.sql
```

Or run Liquibase migrations: `./gradlew liquibaseUpdate`

## Configuration

Edit `.env` file for database connection:
```env
DB_HOST=localhost
DB_PORT=5432
DB_NAME=autoparts
DB_USER=postgres_admin
DB_PASSWORD=postgres_password
```
