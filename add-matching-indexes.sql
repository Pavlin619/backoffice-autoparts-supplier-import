-- Run this script to speed up match.js (reduces runtime from ~10 min to ~1-2 min)
-- Creates functional indexes for UPPER(TRIM(column)) lookups used during matching.
-- Safe to run multiple times (IF NOT EXISTS).

CREATE INDEX IF NOT EXISTS idx_spc_supplier_code_upper
ON supplier_product_catalog (UPPER(TRIM(supplier_code)))
WHERE supplier_code IS NOT NULL AND supplier_code != '';

CREATE INDEX IF NOT EXISTS idx_spc_article_number_upper
ON supplier_product_catalog (UPPER(TRIM(article_number)))
WHERE article_number IS NOT NULL AND article_number != '';

-- idx_spc_tecdoc_number_upper already exists from migration 040
