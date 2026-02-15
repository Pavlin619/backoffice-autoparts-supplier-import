'use strict';

/**
 * Brand-aware normalization of catalog numbers for matching against supplier TecDoc numbers.
 *
 * Produces multiple normalized variants of a catalog number, ordered from most specific
 * to least specific. The matching service tries each variant until a match is found.
 *
 * Known patterns:
 * - Brand suffix: "WL 7501 WIX" -> "WL 7501" (WIX brand appended)
 * - Brand prefix: "FE051230" -> "051230" (FEBI uses FE prefix)
 * - Trailing 'A' for duplicate handling: "WL 7501A" -> "WL 7501"
 * - Whitespace/case variations
 */

/** Known brand -> prefix mappings. Extend as new patterns are discovered. */
const BRAND_PREFIXES = {
  'FEBI': 'FE',
  'FEBI BILSTEIN': 'FE',
  'CORTECO': 'CO',
  'SWAG': 'SW',
  'MEYLE': 'ME',
  'TOPRAN': 'TP',
  'TRUCKTEC': 'TT',
  'BORSEHUNG': 'BH',
};

function collapseWhitespace(s) {
  return s.replace(/\s+/g, ' ').trim();
}

function stripBrandSuffix(catalogNumber, brand) {
  if (catalogNumber.endsWith(' ' + brand)) {
    return catalogNumber.slice(0, catalogNumber.length - brand.length - 1).trim();
  }
  if (catalogNumber.endsWith(brand) && catalogNumber.length > brand.length) {
    return catalogNumber.slice(0, catalogNumber.length - brand.length).trim();
  }
  return catalogNumber;
}

function stripBrandPrefix(catalogNumber, prefix) {
  const upper = prefix.toUpperCase();
  if (catalogNumber.startsWith(upper) && catalogNumber.length > upper.length) {
    return catalogNumber.slice(upper.length).trim();
  }
  return catalogNumber;
}

/**
 * Generate all normalized variants of a catalog number for a given brand.
 * @param {string} catalogNumber - the autopart's catalog_number from the DB
 * @param {string|null} brandName - the brand name from catalogs table (may be null)
 * @returns {string[]} list of normalized variants to try matching
 */
function generateNormalizedVariants(catalogNumber, brandName) {
  if (!catalogNumber || !catalogNumber.trim()) return [];

  const variants = [];
  const base = catalogNumber.trim().toUpperCase();
  const normalizedBrand = brandName ? brandName.trim().toUpperCase() : '';

  // 1. Exact (normalized whitespace + uppercase)
  const collapsed = collapseWhitespace(base);
  variants.push(collapsed);

  // 2. Strip brand suffix: "WL 7501 WIX" -> "WL 7501"
  if (normalizedBrand) {
    const withoutSuffix = stripBrandSuffix(collapsed, normalizedBrand);
    if (withoutSuffix !== collapsed) {
      variants.push(withoutSuffix);
    }
  }

  // 2b. Always try stripping "WIX" suffix (commonly used for filters, even when brand is not WIX)
  const withoutWix = stripBrandSuffix(collapsed, 'WIX');
  if (withoutWix !== collapsed && !variants.includes(withoutWix)) {
    variants.push(withoutWix);
  }

  // 3. Strip brand prefix: "FE051230" -> "051230"
  if (normalizedBrand) {
    const prefix = BRAND_PREFIXES[normalizedBrand];
    if (prefix) {
      const withoutPrefix = stripBrandPrefix(collapsed, prefix);
      if (withoutPrefix !== collapsed) {
        variants.push(withoutPrefix);
      }
      // Also try: strip prefix from the suffix-stripped version
      const withoutSuffix = stripBrandSuffix(collapsed, normalizedBrand);
      if (withoutSuffix !== collapsed) {
        const withoutBoth = stripBrandPrefix(withoutSuffix, prefix);
        if (withoutBoth !== withoutSuffix && !variants.includes(withoutBoth)) {
          variants.push(withoutBoth);
        }
      }
    }
  }

  // 4. Strip trailing 'A' (duplicate indicator): "WL 7501A" -> "WL 7501"
  if (collapsed.endsWith('A') && collapsed.length > 1) {
    const withoutA = collapsed.slice(0, -1).trim();
    if (!variants.includes(withoutA)) {
      variants.push(withoutA);
    }
  }

  // 5. Strip trailing 'A' from suffix-stripped version too
  if (normalizedBrand) {
    const withoutSuffix = stripBrandSuffix(collapsed, normalizedBrand);
    if (withoutSuffix.endsWith('A') && withoutSuffix.length > 1) {
      const withoutSuffixAndA = withoutSuffix.slice(0, -1).trim();
      if (!variants.includes(withoutSuffixAndA)) {
        variants.push(withoutSuffixAndA);
      }
    }
  }

  // 5b. Strip trailing 'A' from WIX-stripped version
  if (withoutWix !== collapsed && withoutWix.endsWith('A') && withoutWix.length > 1) {
    const withoutWixAndA = withoutWix.slice(0, -1).trim();
    if (!variants.includes(withoutWixAndA)) {
      variants.push(withoutWixAndA);
    }
  }

  // 6. Remove all spaces: "WL 7501" -> "WL7501"
  const noSpaces = collapsed.replace(/ /g, '');
  if (!variants.includes(noSpaces)) {
    variants.push(noSpaces);
  }

  return variants;
}

const VARIANT_DESCRIPTIONS = [
  'exact',
  'strip_brand_suffix',
  'strip_wix_suffix',
  'strip_brand_prefix',
  'strip_both',
  'strip_trailing_A',
  'strip_suffix+trailing_A',
  'strip_wix+trailing_A',
  'no_spaces',
];

function describeVariant(index) {
  return VARIANT_DESCRIPTIONS[index] || `variant_${index}`;
}

module.exports = { generateNormalizedVariants, describeVariant, BRAND_PREFIXES };
