# Autoparts Enrichment Algorithm Documentation

## Overview

This tool enriches your existing autoparts database with TecDoc identifiers by matching against supplier catalog data (Intercars & Autoplus).

---

## Part 1: Supplier Data Loading (`enrich.js`)

### Step 1.1: CSV Parsing

**Intercars CSV (ProductInformation):**
- Delimiter: Semicolon (`;`)
- Key columns:
  - `TOW_KOD` → `supplier_code` (Intercars internal ID)
  - `TEC_DOC` → `tecdoc_number` (Universal part ID)
  - `TEC_DOC_PROD` → `tecdoc_supplier_id` (Brand ID in TecDoc)
  - `MANUFACTURER` → `brand`
  - `SHORT_DESCRIPTION` → `name`

**Autoplus CSV:**
- Delimiter: Tab/Comma/Semicolon (auto-detected)
- Key columns:
  - `catalogue_number` → `supplier_code` (Autoplus internal ID)
  - `tecdoc_number` → `tecdoc_number`
  - `tecdoc_supplier_id` → `tecdoc_supplier_id`
  - `brand` → `brand`
  - `name` → `name`

### Step 1.2: Why Records Are Skipped

Records are skipped during CSV loading for these reasons:

1. **Empty catalog number** - No `supplier_code` value
   ```
   Line: ,FEBI,Description,...
   Skipped: catalogueNumber is empty
   ```

2. **Insufficient fields** - Line has fewer columns than expected
   ```
   Expected: 8+ fields for Autoplus
   Found: 3 fields
   Skipped: Invalid CSV format
   ```

3. **Field too long** - Value exceeds database column limits
   ```
   supplier_code: max 100 chars → truncated
   brand: max 100 chars → truncated
   tecdoc_number: max 50 chars → truncated
   ```

4. **Duplicates within CSV** - Same `supplier_source` + `supplier_code` appears multiple times
   ```
   INTERCARS|ABC123 appears 5 times
   → Deduplication keeps last occurrence
   → Only 1 row inserted
   ```

5. **Parse errors** - Malformed lines, encoding issues
   ```
   Error: Could not parse line
   → Logged (first 10 errors shown)
   → Entry skipped
   ```

### Step 1.3: Database Insertion

- Uses `INSERT ... ON CONFLICT DO UPDATE` (upsert)
- Unique key: `(supplier_source, supplier_code)`
- If entry exists: updates TecDoc info
- If entry new: inserts
- Result: `supplier_product_catalog` table populated

**Logging shows:**
```
Parsed 7044129 entries from Intercars CSV
Deduplicated: 7044129 -> 6259689 unique entries
Upserted 6259689 Intercars entries
```

The difference (784,440 records) = duplicates removed

---

## Part 2: Matching Algorithm (`match.js`)

### Current Algorithm (Before Refinement)

The algorithm tries multiple strategies in order:

#### Strategy 1: TecDoc Number Matching (Exact)

For each autopart's `catalog_number`, generate variants:

**Basic variants (from `normalizer.js`):**
1. Exact (uppercase, normalized whitespace): `"WL 7501"` → `"WL 7501"`
2. Strip brand suffix: `"WL 7501 WIX"` → `"WL 7501"`
3. Strip WIX suffix: `"WL 7501 WIX"` → `"WL 7501"` (always)
4. Strip brand prefix: `"FE051230"` → `"051230"` (if brand=FEBI)
5. Strip trailing 'A': `"WL 7501A"` → `"WL 7501"`
6. No spaces: `"WL 7501"` → `"WL7501"`

**Extended variants (from `match.js`):**
7. Remove non-alphanumeric: `"WL-7501"` → `"WL7501"`
8. Remove leading zeros: `"0001234"` → `"1234"`
9. Extract numbers only: `"WL7501"` → `"7501"`
10. Remove common prefixes: `"OE 1234"` → `"1234"`

Each variant is looked up in `supplier_product_catalog.tecdoc_number`.

#### Strategy 2: Supplier Code Matching

If no TecDoc match found, try matching against `supplier_code` using same variants.

#### Strategy 3: Fuzzy Matching (Levenshtein Distance)

**This is the problem causing incorrect matches.**

If still no match:
- Calculate similarity between autopart number and all TecDoc numbers
- Accept matches with ≥70% similarity
- Example:
  ```
  Autopart: "WL7501X"
  TecDoc:   "WL7501"  → 85% similar → MATCH (but incorrect!)
  ```

### Issues with Current Algorithm

1. **Too aggressive** - Fuzzy matching accepts incorrect matches
2. **Over-normalization** - "Extract numbers only" loses too much information
3. **No confidence scoring** - All matches treated equally

---

## Part 3: Refined Algorithm (Conservative Approach)

### New Matching Strategy (Priority Order)

#### Priority 1: Exact Supplier Code Match (HIGHEST CONFIDENCE)

Try to match `autopart.catalog_number` directly against `supplier_product_catalog.supplier_code`:

```sql
SELECT * FROM supplier_product_catalog
WHERE UPPER(TRIM(supplier_code)) = UPPER(TRIM('WL 7501 WIX'))
```

**Why this works:**
- Suppliers often use same catalog numbers as manufacturers
- Preserves prefixes/suffixes
- Most reliable match

**Result:** If found → Use that entry's TecDoc IDs

#### Priority 2: Normalized Supplier Code Match (HIGH CONFIDENCE)

Try basic normalizations only:

1. Strip brand suffix: `"WL 7501 FEBI"` → `"WL 7501"`
2. Strip WIX suffix: `"WL 7501 WIX"` → `"WL 7501"`
3. Strip trailing 'A': `"WL 7501A"` → `"WL 7501"`
4. Remove spaces: `"WL 7501"` → `"WL7501"`

For each variant, try:
```sql
SELECT * FROM supplier_product_catalog
WHERE UPPER(TRIM(supplier_code)) = '<variant>'
```

#### Priority 3: TecDoc Number Match (MEDIUM CONFIDENCE)

If no supplier_code match, try matching against `tecdoc_number`:

Use same basic normalizations (1-4 above) against:
```sql
SELECT * FROM supplier_product_catalog
WHERE UPPER(TRIM(tecdoc_number)) = '<variant>'
```

#### Priority 4: Brand Prefix Stripping (MEDIUM-LOW CONFIDENCE)

Only if brand is known and matches BRAND_PREFIXES:

```javascript
BRAND_PREFIXES = {
  'FEBI': 'FE',
  'CORTECO': 'CO',
  'SWAG': 'SW',
  // etc.
}
```

Try: `"FE051230"` → `"051230"` (if brand=FEBI)

#### Priority 5: SKIP (NO MATCH)

**REMOVED strategies:**
- ❌ Fuzzy/Levenshtein matching (too many false positives)
- ❌ Extract numbers only (loses too much info)
- ❌ Extract letters only (not useful)
- ❌ Partial prefix/suffix matching (unreliable)

---

## Part 4: Match Disambiguation

When multiple matches found:

### Step 4.1: Deduplicate by TecDoc Pair

```javascript
// Multiple suppliers may have same part
INTERCARS: TOW123 → TecDoc: ABC123, Supplier: 456
AUTOPLUS:  CAT789 → TecDoc: ABC123, Supplier: 456

// Result: 1 unique TecDoc pair
```

### Step 4.2: Filter by Brand (if available)

```javascript
Autopart brand: "FEBI"
Candidates:
  - TecDoc ABC123, Brand "FEBI BILSTEIN" ✓ (contains "FEBI")
  - TecDoc XYZ789, Brand "BOSCH" ✗ (doesn't match)

Result: Select FEBI match
```

### Step 4.3: Confidence Levels

- **HIGH**: Exact supplier_code match or basic normalization
- **MEDIUM**: TecDoc match with normalization
- **UNMATCHED**: No candidates, or multiple candidates (ambiguous—treated as unmatched, no manual review)

---

## Part 5: Output & Application

### Step 5.1: CSV Reports

**matched.csv** - Ready to apply
```csv
autopart_id,catalog_number,autopart_brand,tecdoc_number,tecdoc_supplier_id,matched_brand,supplier_source,supplier_code,supplier_article_number,supplier_name,supplier_description,supplier_barcode,...
12345,WL 7501 WIX,FEBI,WL7501,789,WIX,INTERCARS,TOW123,WL7501,Intercars,Oil Filter...,5901234567890,...
```

**unmatched.csv** - No match or ambiguous (multiple candidates)
```csv
autopart_id,catalog_number,brand,reason
99999,INVALID123,,no_match_found
99998,FE051230,FEBI,ambiguous_multiple_candidates
```

### Step 5.2: Database Update

When applying matches, the following fields are updated from the supplier catalog:

| Field | Source | Logic |
|-------|--------|-------|
| `tecdoc_number` | Match | Set when supplier has it, else null |
| `tecdoc_supplier_id` | Match | Set when supplier has it, else null |
| `brand` | Match | From supplier (nullable) |
| `description` | `supplier_description` | From supplier (nullable) |
| `barcode` | `supplier_barcode` | From supplier (nullable) |
| `supplier_sku` | `supplier_code` | From supplier (nullable) |
| `supplier_source` | Match | From supplier (nullable) |

**Note:** All matched parts (with or without TecDoc) get enriched. Unmatched parts are not updated. `catalog_number` is never updated—we keep our nomenclature.

```sql
UPDATE autoparts
SET 
  tecdoc_number = NULLIF(TRIM(supplier_tecdoc), ''),
  tecdoc_supplier_id = NULLIF(TRIM(supplier_tecdoc_id), ''),
  brand = supplier_brand,
  description = NULLIF(TRIM(supplier_description), ''),
  barcode = NULLIF(TRIM(supplier_barcode), ''),
  supplier_sku = NULLIF(TRIM(supplier_code), ''),
  supplier_source = NULLIF(TRIM(supplier_source), '')
WHERE id = 12345
  AND (tecdoc_number IS NULL OR tecdoc_number = '')
```

Only updates autoparts that don't already have TecDoc IDs.

---

## Part 6: Production Deployment Strategy

### Step 6.1: Testing on Local DB

```bash
# 1. Load supplier CSVs (one-time)
node enrich.js --intercars IC.csv --autoplus AP.csv

# 2. Run matching analysis
node match.js

# 3. Review reports
cat output/matched.csv
cat output/unmatched.csv

# 4. Check match rate
node match.js --stats
```

### Step 6.2: Deploy to Production

```bash
# On AWS Lightsail:
git clone <your-repo>
cd scripts/enrichment

# Copy production .env
cp .env.example .env
nano .env  # Set production DB credentials

# Install dependencies
npm install

# Run on production (dry-run first)
node match.js  # Just analysis, no changes

# Review reports
less output/matched.csv

# Apply if satisfied
node match.js --apply
```

### Step 6.3: Monitoring

```bash
# Before
node match.js --stats
# Total: 120,000
# With TecDoc: 0
# Match Rate: 0%

# After
node match.js --stats
# Total: 120,000
# With TecDoc: 85,000
# Match Rate: 70.8%
```

---

## Part 7: Key Decisions

### Conservative Matching Philosophy

✅ **DO:**
- Match exact supplier codes first
- Trust brand information when available
- Use basic normalizations (spaces, suffixes)
- Require high confidence for automatic application

❌ **DON'T:**
- Use fuzzy matching (Levenshtein)
- Over-normalize (extract numbers only)
- Match on partial strings
- Treat ambiguous as unmatched (no manual review)

### Why This Approach

1. **Precision over Recall** - Better to miss some matches than create wrong ones
2. **Ambiguous → Unmatched** - Multiple candidates skipped; delivery may create duplicates (accepted)
3. **Supplier Codes First** - They're more reliable than aggressive normalization
4. **Brand Validation** - Extra confidence when brands align

---

## Summary

**Data Flow:**
```
Supplier CSVs 
  → Parse & Deduplicate 
  → Insert into supplier_product_catalog
  → Build indexes (tecdoc_number, supplier_code)
  → Load autoparts without TecDoc IDs
  → Try exact supplier_code match
  → Try normalized supplier_code match
  → Try TecDoc number match
  → Filter by brand if ambiguous
  → Generate reports (matched/unmatched; ambiguous included in unmatched)
  → Apply matches to autoparts table
```

**Expected Results:**
- 60-75% match rate (conservative)
- High precision (few false positives)
- Clear audit trail (strategy column shows how match was found)
- Safe for production (no fuzzy guessing)
