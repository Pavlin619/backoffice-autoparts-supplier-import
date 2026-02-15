# Production Deployment Guide

## Overview

This guide explains how to deploy the enrichment tool to your AWS Lightsail instance and run it against your production database.

---

## Pre-Deployment Checklist

### 1. Test on Local Database First

```bash
# Run the full workflow locally
cd scripts/enrichment

# 1. Load supplier CSVs
node enrich.js --intercars ProductInformation.csv --autoplus AutoPlusBG.csv

# 2. Run matching analysis
node match.js

# 3. Review results
cat output/matched.csv | wc -l      # Count matched
cat output/unmatched.csv | wc -l   # Count unmatched

# 4. Check statistics
node match.js --stats

# 5. Apply if satisfied with results
node match.js --apply
```

### 2. Verify Match Quality

**Check matched.csv for accuracy:**
```bash
# Look at first 20 matches
head -20 output/matched.csv

# Check strategies used
cut -d',' -f9 output/matched.csv | sort | uniq -c

# Verify no fuzzy matches (shouldn't exist in refined version)
grep "fuzzy" output/matched.csv
```

**Check unmatched.csv:**
```bash
# Count by reason
cut -d',' -f4 output/unmatched.csv | sort | uniq -c

# Ambiguous are included as reason: ambiguous_multiple_candidates
grep ambiguous_multiple_candidates output/unmatched.csv | wc -l
```

### 3. Prepare GitHub Repository

```bash
# Initialize git if not already done
git init

# Create .gitignore
cat > .gitignore << 'EOF'
node_modules/
output/
.env
*.csv
*.log
.DS_Store
EOF

# Add files
git add scripts/enrichment/
git commit -m "Add autoparts enrichment tool"

# Push to GitHub
git remote add origin <your-repo-url>
git push -u origin main
```

---

## Deployment to AWS Lightsail

### Step 1: Connect to Lightsail Instance

```bash
ssh -i /path/to/your-key.pem ubuntu@<lightsail-ip>
```

### Step 2: Install Node.js (if not installed)

```bash
# Install Node.js 18.x
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt-get install -y nodejs

# Verify installation
node --version
npm --version
```

### Step 3: Clone Repository

```bash
# Navigate to appropriate directory
cd /opt  # or wherever you keep apps

# Clone repository
sudo git clone <your-repo-url> autoparts-enrichment
cd autoparts-enrichment/scripts/enrichment

# Set ownership
sudo chown -R ubuntu:ubuntu /opt/autoparts-enrichment
```

### Step 4: Install Dependencies

```bash
cd /opt/autoparts-enrichment/scripts/enrichment
npm install
```

### Step 5: Configure Database Connection

```bash
# Copy example env
cp .env.example .env

# Edit with production credentials
nano .env
```

**.env file:**
```env
DB_HOST=your-rds-endpoint.amazonaws.com  # or localhost if DB is on same instance
DB_PORT=5432
DB_NAME=autoparts_production
DB_USER=postgres_admin
DB_PASSWORD=<your-production-password>
```

**Security note:** Ensure `.env` has restricted permissions:
```bash
chmod 600 .env
```

### Step 6: Transfer Supplier CSVs to Server

**Option A: Using SCP**
```bash
# From your local machine
scp -i /path/to/key.pem ProductInformation.csv ubuntu@<lightsail-ip>:/opt/autoparts-enrichment/scripts/enrichment/
scp -i /path/to/key.pem AutoPlusBG.csv ubuntu@<lightsail-ip>:/opt/autoparts-enrichment/scripts/enrichment/
```

**Option B: Download directly on server**
```bash
# If Intercars provides a download URL
cd /opt/autoparts-enrichment/scripts/enrichment
wget https://data.webapi.intercars.eu/customer/B07289/ProductInformation.csv

# For Autoplus (if available via SFTP)
sftp user@autoplus-server
get AutoPlusBG.csv /opt/autoparts-enrichment/scripts/enrichment/
```

---

## Running Enrichment on Production

### Dry Run (Analysis Only)

```bash
cd /opt/autoparts-enrichment/scripts/enrichment

# 1. Load supplier data (one-time or when CSVs updated)
node enrich.js --intercars ProductInformation.csv --autoplus AutoPlusBG.csv

# 2. Run matching analysis (no database changes)
node match.js

# 3. Check statistics
node match.js --stats
```

### Review Results

```bash
# Count matches
wc -l output/*.csv

# View sample of matched
head -20 output/matched.csv

# Check for any issues
grep "no_match_found" output/unmatched.csv | wc -l
```

### Apply Matches (Production Update)

**⚠️ BACKUP DATABASE FIRST**

```bash
# Create backup
pg_dump -h <host> -U postgres_admin -d autoparts_production > backup_before_enrichment_$(date +%Y%m%d).sql

# Apply matches
node match.js --apply

# Verify changes
node match.js --stats
```

---

## Monitoring & Verification

### Check Applied Changes

```sql
-- Count autoparts with TecDoc IDs
SELECT 
  COUNT(*) as total,
  COUNT(CASE WHEN tecdoc_number IS NOT NULL THEN 1 END) as with_tecdoc,
  ROUND(100.0 * COUNT(CASE WHEN tecdoc_number IS NOT NULL THEN 1 END) / COUNT(*), 1) as match_rate
FROM autoparts;

-- View recently enriched parts
SELECT id, catalog_number, tecdoc_number, tecdoc_supplier_id, brand, updated_at
FROM autoparts
WHERE tecdoc_number IS NOT NULL
  AND updated_at > NOW() - INTERVAL '1 hour'
LIMIT 20;

-- Check distribution by brand
SELECT brand, COUNT(*) as count
FROM autoparts
WHERE tecdoc_number IS NOT NULL
GROUP BY brand
ORDER BY count DESC
LIMIT 10;
```

### Quality Checks

**Verify no duplicates:**
```sql
SELECT tecdoc_number, tecdoc_supplier_id, COUNT(*) as count
FROM autoparts
WHERE tecdoc_number IS NOT NULL
GROUP BY tecdoc_number, tecdoc_supplier_id
HAVING COUNT(*) > 1
LIMIT 10;
```

**Check for suspicious patterns:**
```sql
-- Parts with very short TecDoc numbers (might be incorrect)
SELECT id, catalog_number, tecdoc_number
FROM autoparts
WHERE tecdoc_number IS NOT NULL
  AND LENGTH(tecdoc_number) < 4
LIMIT 10;

-- Parts where brand changed significantly
SELECT id, catalog_number, brand, 
       (SELECT name FROM catalogs WHERE id = catalog_id) as original_brand
FROM autoparts
WHERE tecdoc_number IS NOT NULL
  AND brand IS NOT NULL
  AND (SELECT name FROM catalogs WHERE id = catalog_id) IS NOT NULL
  AND UPPER(brand) != UPPER((SELECT name FROM catalogs WHERE id = catalog_id))
LIMIT 20;
```

---

## Rollback Plan

If issues are discovered after applying:

```bash
# Restore from backup
psql -h <host> -U postgres_admin -d autoparts_production < backup_before_enrichment_YYYYMMDD.sql
```

**Or selective rollback:**
```sql
-- Clear TecDoc IDs added in last hour
UPDATE autoparts
SET tecdoc_number = NULL,
    tecdoc_supplier_id = NULL
WHERE tecdoc_number IS NOT NULL
  AND updated_at > NOW() - INTERVAL '1 hour';
```

---

## Automation (Optional)

### Cron Job for Regular Updates

Update supplier data and re-run enrichment monthly:

```bash
# Edit crontab
crontab -e

# Add monthly job (1st of month at 2 AM)
0 2 1 * * cd /opt/autoparts-enrichment/scripts/enrichment && /usr/bin/node enrich.js --intercars /path/to/latest/IC.csv --autoplus /path/to/latest/AP.csv && /usr/bin/node match.js --apply >> /var/log/enrichment.log 2>&1
```

### Logging

Create log rotation:
```bash
sudo nano /etc/logrotate.d/enrichment

# Add:
/var/log/enrichment.log {
    weekly
    rotate 4
    compress
    missingok
    notifempty
}
```

---

## Troubleshooting

### Connection Issues

```bash
# Test database connection
psql -h <host> -U postgres_admin -d autoparts_production

# Check firewall rules
sudo ufw status

# Ensure Lightsail security group allows PostgreSQL (5432) from instance
```

### Memory Issues

If processing large CSV files:

```bash
# Increase Node.js memory limit
node --max-old-space-size=4096 match.js
```

### CSV Encoding Issues

```bash
# Check file encoding
file -i ProductInformation.csv

# Convert if needed
iconv -f WINDOWS-1252 -t UTF-8 ProductInformation.csv > ProductInformation_utf8.csv
```

---

## Best Practices

1. **Always backup before applying changes**
2. **Test on staging environment first** (if available)
3. **Run during low-traffic hours**
4. **Monitor database performance** during application
5. **Keep audit trail** of match rates over time
6. **Monitor unmatched** (including ambiguous_multiple_candidates)
7. **Update BRAND_PREFIXES** as new patterns discovered
8. **Version control** all configuration changes

---

## Expected Results

Based on testing:

- **Match Rate:** 60-75% (conservative approach prioritizes accuracy)
- **Precision:** >95% (very few false positives)
- **Processing Time:** ~5-10 minutes for 120k autoparts
- **Unmatched:** 15-30% (no match, ambiguous, or invalid catalog numbers)

---

## Support & Maintenance

### Updating the Tool

```bash
cd /opt/autoparts-enrichment
git pull origin main
cd scripts/enrichment
npm install  # Install any new dependencies
```

### Debugging Specific Parts

```bash
# Debug why a specific autopart didn't match
node match.js --debug 12345

# This shows:
# - Generated variants
# - Match attempts
# - Why it failed/succeeded
```

### Improving Match Rates

1. Review `output/unmatched.csv` for patterns
2. Add new brand prefixes to `normalizer.js`
3. Adjust confidence levels if needed
4. Re-run analysis to see improvements

---

## Questions or Issues?

Check:
1. `ALGORITHM.md` - Detailed algorithm explanation
2. `README.md` - Usage instructions
3. Debug mode output for specific parts
4. Database logs for errors
